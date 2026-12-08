"""Isolated browser-only jury sandbox with optional bounded, server-side AI.

Run: python jury_demo.py. Never serves the main application's state or API.
"""
from __future__ import annotations

import hmac
import json
import math
import os
import threading
import urllib.request
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import median
from urllib.parse import urlparse

from compute_collateral import ai, security

ROOT = Path(__file__).resolve().parent
MODELS = {"H100", "H200", "A100", "L40S"}
FIELDS = {"new", "secondary", "world", "rent"}
MAX_BODY = 8192
MAX_ANSWER = 4000


def load_market(raw: str) -> dict:
    """Validate an operator-reviewed snapshot. Empty/missing fields stay demo inputs."""
    if not raw:
        return {}
    data = json.loads(raw)
    if not isinstance(data, dict) or set(data) - MODELS:
        raise ValueError("Invalid market models")
    for model, fields in data.items():
        if not isinstance(fields, dict) or set(fields) - FIELDS:
            raise ValueError("Invalid market fields")
        for field, rows in fields.items():
            if not isinstance(rows, list) or not 1 <= len(rows) <= 30:
                raise ValueError("Invalid number of observations")
            for row in rows:
                if not isinstance(row, dict) or set(row) != {"value", "date", "url", "label"}:
                    raise ValueError("Each observation requires value, date, url, label")
                value = row["value"]
                ceiling = 100000 if field == "rent" else 100000000
                if type(value) not in (int, float) or not math.isfinite(value) or not 0 < value <= ceiling:
                    raise ValueError("Invalid observation value")
                if not isinstance(row["date"], str) or date.fromisoformat(row["date"]) > date.today():
                    raise ValueError("Invalid observation date")
                if not isinstance(row["url"], str) or len(row["url"]) > 1200:
                    raise ValueError("Invalid observation URL")
                u = urlparse(row["url"])
                if u.scheme != "https" or not u.hostname or u.username or u.password:
                    raise ValueError("Observation URL must be HTTPS")
                if not isinstance(row["label"], str) or not 1 <= len(row["label"]) <= 180:
                    raise ValueError("Invalid observation label")
    return data


def build_page(market: dict, live: bool) -> bytes:
    cfg = json.dumps({"market": market, "live": live}, ensure_ascii=False).replace("<", "\\u003c")
    css = (ROOT / "web/style.css").read_text("utf-8")
    files = [ROOT / "demo/jury.js", ROOT / "demo/demo.js"]
    files += [ROOT / "web/js" / n for n in ("core.js", "auth.js", "portfolio.js", "wizard.js", "deal.js", "notif.js")]
    scripts = []
    for path in files:
        src = path.read_text("utf-8")
        if "</script" in src.lower():
            raise ValueError("Unsafe inline script: " + path.name)
        scripts.append("<script>" + src + "</script>")
    return ("<!doctype html><html lang='ru'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            "<title>ComputeCollateral — стенд для жюри</title><style>" + css +
            "</style></head><body><div id='jury-banner'></div><div id='app'></div>"
            "<div id='toast' role='status'></div><script>window.CC_JURY=" + cfg +
            ";</script>" + "".join(scripts) + "<script>route();</script></body></html>").encode("utf-8")


BOUNDS = {"cards": (0, 100000), "market": (0, 1e12), "liquidation": (0, 1e12),
          "coverage": (0, 1000000), "covenant": (0, 3), "max_temp": (-50, 200),
          "hot": (0, 100000), "mismatch": (0, 100000), "offline": (0, 100000), "gap": (0, 1e12)}


IMPACT_BOUNDS = {"debt":(0,1e12),"exposed":(0,1e12),"haircut":(0,1e12),"affected":(0,100000),
    "stressed_market":(0,1e12),"stressed_liquidation":(0,1e12),"stressed_coverage":(0,1e6),
    "debt_gap":(0,1e12),"covenant_gap":(0,1e12),"recommended_loan":(0,1e12),"requested_ltv":(0,1e6),
    "horizon":(0,12),"base_coverage":(0,1e6),"pessimistic_coverage":(0,1e6),"server_count":(0,100000)}
SERVER_BOUNDS = {"id":(1,100000),"cards":(0,100000),"monitored":(0,100000),"hot":(0,100000),
    "mismatch":(0,100000),"max_temp":(-50,200),"market":(0,1e12),"haircut":(0,1e12),"affected":(0,100000)}


def check_numbers(obj, bounds, nullable=()):
    for key, (lo, hi) in bounds.items():
        val = obj[key]
        if val is None and key in nullable:
            continue
        if type(val) not in (int,float) or not math.isfinite(val) or not lo <= val <= hi:
            raise ValueError("Invalid numeric context")


def check_impact(impact):
    if not isinstance(impact,dict) or set(impact) != set(IMPACT_BOUNDS) | {"servers"}:
        raise ValueError("Invalid impact")
    check_numbers(impact,IMPACT_BOUNDS,("stressed_coverage","base_coverage","pessimistic_coverage"))
    rows = impact["servers"]
    if not isinstance(rows,list) or len(rows) > 8 or len(rows) > impact["server_count"]:
        raise ValueError("Invalid servers")
    for row in rows:
        if not isinstance(row,dict) or set(row) != set(SERVER_BOUNDS) | {"model","online"}:
            raise ValueError("Invalid server")
        if row["model"] not in MODELS or (row["online"] is not None and type(row["online"]) is not bool):
            raise ValueError("Invalid server type")
        check_numbers(row,SERVER_BOUNDS,("max_temp",))


def validate_payload(payload: dict) -> tuple[dict, str]:
    if not isinstance(payload, dict) or set(payload) != {"snapshot", "question"}:
        raise ValueError("Invalid request")
    snapshot, question = payload["snapshot"], payload["question"]
    if not isinstance(snapshot, dict) or set(snapshot) not in (set(BOUNDS), set(BOUNDS) | {"impact"}):
        raise ValueError("Invalid snapshot")
    if "impact" in snapshot:
        check_impact(snapshot["impact"])
    for key, (lo, hi) in BOUNDS.items():
        value = snapshot[key]
        if value is None and key in ("coverage", "max_temp"):
            continue
        if type(value) not in (int, float) or not math.isfinite(value) or not lo <= value <= hi:
            raise ValueError("Invalid snapshot value")
    if not isinstance(question, str) or not 1 <= len(question.strip()) <= 240:
        raise ValueError("Question must be 1–240 characters")
    # Only numerical context is accepted; common personal identifiers in free text are masked.
    masked, _ = security.mask_text(question.strip())
    return snapshot, masked


class Budget:
    """Process-local hard request budget; external provider spend limits also recommended."""
    def __init__(self, total: int):
        self.remaining = total
        self.lock = threading.Lock()
        self.slot = threading.BoundedSemaphore(1)

    def reserve(self) -> bool:
        if not self.slot.acquire(blocking=False):
            return False
        with self.lock:
            if self.remaining <= 0:
                self.slot.release()
                return False
            self.remaining -= 1
        return True

    def release(self):
        self.slot.release()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def provider_config() -> tuple[dict, str] | None:
    code = os.environ.get("CC_JURY_AI_CODE", "")
    url = os.environ.get("CC_AI_BASE_URL", "")
    key = os.environ.get("CC_AI_API_KEY", "")
    model = os.environ.get("CC_AI_MODEL", "")
    u = urlparse(url)
    if not (len(code) >= 16 and key and model and u.scheme == "https" and u.hostname
            and not (u.username or u.password or u.query or u.fragment)
            and os.environ.get("CC_AI_INSECURE") != "1"):
        return None
    return {"base_url": url.rstrip("/"), "api_key": key, "model": model}, code


def call_model(cfg: dict, snapshot: dict, question: str) -> str:
    prompt = "Ты помощник кредитного аналитика на синтетическом демо. Объясни риски по переданному числовому снимку. Все денежные поля в рублях. impact содержит расчёт движка, не результат модели: haircut — дополнительное стресс-снижение уже оценённой стоимости, exposed — стоимость затронутых GPU, debt_gap — непокрытая ликвидационной стоимостью часть долга при стрессе, covenant_gap — дополнительное рыночное обеспечение до ковенанта. Допущения стресса: несовпадение серийного номера 100%, нет связи 20%, перегрев 10%, берётся максимальная поправка на карту; это не подтверждённая потеря или LGD. servers — до восьми наиболее затронутых обезличенных серверов, id — номер в перечне, null — данных нет. При наличии impact используй готовые суммы, не выдумывай новые. Укажи конкретный сервер, если он есть в данных, затем денежный эффект и действия сотрудника банка. Не меняй расчёты и уровень риска; не утверждай, что данные реальные; не принимай решение за банк. На вопросы вне залога не отвечай."
    body = {"model": cfg["model"], "temperature": 0.2, "max_tokens": 550,
            "messages": [{"role": "system", "content": prompt},
                         {"role": "user", "content": json.dumps({"snapshot": snapshot, "question": question}, ensure_ascii=False)}]}
    bearer = ai._bearer(cfg)  # Existing GigaChat OAuth or OpenAI-compatible authentication.
    req = urllib.request.Request(cfg["base_url"] + "/chat/completions",
                                 data=json.dumps(body).encode("utf-8"),
                                 headers={"Authorization": "Bearer " + bearer, "Content-Type": "application/json"},
                                 method="POST")
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=ai._ssl_ctx()))
    with opener.open(req, timeout=20) as res:
        data = json.loads(res.read(100000))
    answer = data["choices"][0]["message"]["content"]
    if not isinstance(answer, str) or not answer.strip():
        raise ValueError("Empty provider response")
    return answer.strip()[:MAX_ANSWER]


def create_jury_server(host: str, port: int, market: dict, provider=None, limit: int = 30):
    page = build_page(market, provider is not None)
    budget = Budget(limit)

    class Handler(BaseHTTPRequestHandler):
        # HTTP/1.0 closes connections; no request payload or secrets are logged.
        server_version = "CCJury"
        sys_version = ""

        def setup(self):
            super().setup()
            self.connection.settimeout(8)

        def log_message(self, fmt, *args):
            pass

        def send_data(self, status, data, kind="application/json; charset=utf-8", head=False):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' blob:; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            self.end_headers()
            if not head:
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError, TimeoutError):
                    pass

        def reply(self, status, payload):
            self.send_data(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

        def do_GET(self):
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self.send_data(200, page, "text/html; charset=utf-8")
            elif path == "/health":
                self.reply(200, {"ok": True})
            else:
                self.reply(404, {"error": "Маршрут недоступен"})

        def do_HEAD(self):
            path = urlparse(self.path).path
            if path in ("/", "/index.html"):
                self.send_data(200, page, "text/html; charset=utf-8", head=True)
            elif path == "/health":
                self.send_data(200, b'{"ok":true}', head=True)
            else:
                self.send_data(404, b"{}", head=True)

        def do_POST(self):
            if self.path != "/jury-ai":
                return self.reply(404, {"error": "Маршрут недоступен"})
            if provider is None:
                return self.reply(503, {"error": "Реальный ИИ не настроен"})
            cfg, code = provider
            from urllib.parse import unquote
            provided = self.headers.get("X-Jury-Code", "")
            encoded = self.headers.get("X-Jury-Code-Encoded")
            if encoded is not None:
                try:
                    provided = unquote(encoded, errors="strict")
                except UnicodeError:
                    return self.reply(403, {"error": "Некорректный код доступа"})
            if not hmac.compare_digest(provided.encode("utf-8"), code.encode("utf-8")):
                return self.reply(403, {"error": "Неверный код доступа к ИИ"})
            try:
                n = int(self.headers.get("Content-Length", "0"))
                if not 0 < n <= MAX_BODY:
                    return self.reply(413, {"error": "Слишком большой запрос"})
                if self.headers.get_content_type() != "application/json":
                    return self.reply(415, {"error": "Ожидается JSON"})
                snapshot, question = validate_payload(json.loads(self.rfile.read(n)))
            except (ValueError, TypeError, UnicodeError, TimeoutError):
                return self.reply(400, {"error": "Некорректный запрос; вопрос до 240 символов"})
            if not budget.reserve():
                return self.reply(429, {"error": "ИИ занят или лимит запросов исчерпан"})
            try:
                answer = call_model(cfg, snapshot, question)
            except Exception:
                return self.reply(502, {"error": "Модель временно недоступна"})
            finally:
                budget.release()
            self.reply(200, {"answer": answer, "model": cfg["model"]})

    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    return httpd


def main():
    from run import load_dotenv
    load_dotenv()
    raw = os.environ.get("CC_JURY_MARKET_JSON", "")
    if not raw and os.environ.get("CC_JURY_MARKET_FILE"):
        raw = Path(os.environ["CC_JURY_MARKET_FILE"]).read_text("utf-8")
    market = load_market(raw)
    provider = provider_config()
    limit = min(100, max(1, int(os.environ.get("CC_JURY_AI_LIMIT", "30"))))
    server = create_jury_server("0.0.0.0" if os.environ.get("PORT") else "127.0.0.1",
                                int(os.environ.get("PORT", "8765")), market, provider, limit)
    print("ComputeCollateral jury sandbox: ready; real AI " + ("enabled (access code required)" if provider else "disabled"))
    server.serve_forever()


if __name__ == "__main__":
    main()
