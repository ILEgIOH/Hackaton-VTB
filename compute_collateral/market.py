"""Рыночные данные по GPU (цены в рублях за одну карту с долей серверной платформы).

Цены считаются из журнала наблюдений: каждое наблюдение — одна цена из проверяемого источника с датой
(прайс дилера, сделка вторичного рынка, мировая цена в долларах, ставка аренды). Медиана наблюдений за окно
(CC_MARKET_WINDOW_DAYS, по умолчанию 90 дней) подставляется в расчёт. Если наблюдений нет, используется
справочное значение из MODELS, и интерфейс помечает его «справочно» — такое значение не проверено источником.

Виды наблюдений (kind):
  new        цена новой карты у дилера, ₽ (затратный подход)
  secondary  цена на вторичном рынке России, ₽ (сравнительный подход; число источников — «Дилеров»)
  world      цена вторичного рынка США/ЕС, $ (пересчёт по курсу ЦБ с наценкой импорта)
  rent       ставка аренды, ₽ за час (доходный подход)

Курс доллара — тоже наблюдение с датой и источником (официальный курс ЦБ РФ, fetch_cbr_usd).
CC_MARKET_PILOT=1 — пилотный режим: демо-наблюдения не участвуют в расчёте.
"""
from __future__ import annotations

import csv
import io
import os
import re
import secrets
import statistics
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta

CBR_RATE = 82.40          # справочный курс: используется, только пока в журнале нет курса ЦБ
CBR_URL = "https://www.cbr.ru/scripts/XML_daily.asp"

# Справочные значения (не наблюдения). new / secondary / world / rent заменяются медианами наблюдений.
# util — типовая загрузка в аренде, scen — параметры сценариев падения цены, markup — наценка импорта:
# это параметры методики, их утверждает банк, из рыночных наблюдений они не считаются.
MODELS = {
    "H100": dict(
        name="H100 SXM", full="H100 SXM 80 ГБ", dealers=9, median=2_650_000, world=2_400_000,
        rent=250, markup=0.18, low=2_050_000, high=3_050_000, accuracy=0.06,
        new=3_190_000, secondary=2_962_500, util=0.84,
        scen=dict(opt=0.22, base=0.316, pess1=0.50, pess2=0.50, newgen_month=8, newgen_drop=0.15),
    ),
    "H200": dict(
        name="H200", full="H200", dealers=2, median=3_400_000, world=3_250_000,
        rent=320, markup=0.18, low=3_100_000, high=3_600_000, accuracy=0.15,
        new=4_100_000, secondary=3_300_000, util=0.75,
        scen=dict(opt=0.15, base=0.25, pess1=0.45, pess2=0.40, newgen_month=10, newgen_drop=0.10),
    ),
    "A100": dict(
        name="A100 80 ГБ", full="A100 80 ГБ", dealers=11, median=1_200_000, world=1_050_000,
        rent=140, markup=0.15, low=950_000, high=1_450_000, accuracy=0.05,
        new=1_450_000, secondary=1_150_000, util=0.60,
        scen=dict(opt=0.15, base=0.22, pess1=0.35, pess2=0.35, newgen_month=None, newgen_drop=0.0),
    ),
    "L40S": dict(
        name="L40S", full="L40S", dealers=7, median=780_000, world=700_000,
        rent=90, markup=0.15, low=620_000, high=920_000, accuracy=0.07,
        new=950_000, secondary=740_000, util=0.60,
        scen=dict(opt=0.15, base=0.20, pess1=0.30, pess2=0.30, newgen_month=None, newgen_drop=0.0),
    ),
}

LOW_DATA_DEALERS = 3
PRICE_FIELDS = ("median", "world", "secondary", "new", "rent", "low", "high", "dealers", "accuracy")
REFERENCE = {k: {f: m[f] for f in PRICE_FIELDS} for k, m in MODELS.items()}
KINDS = {"new": ("Новая карта у дилера", "RUB"), "secondary": ("Вторичный рынок России", "RUB"),
         "world": ("Вторичный рынок США и ЕС", "USD"), "rent": ("Ставка аренды за час", "RUB")}
FIELD_OF_KIND = {"new": "new", "secondary": "secondary", "world": "world", "rent": "rent"}
MAX_ROWS = 5000
MAX_AGE_DAYS = 365
TEMPLATE_CSV = ("model;kind;price;currency;observed;source;url;region;note\n"
                "H100;secondary;2950000;RUB;2026-12-01;ООО «Пример Дилер»;https://example.ru/price/h100;Москва;прайс-лист\n"
                "H100;world;29500;USD;2026-12-01;eBay (sold listing);https://www.ebay.com/itm/000000;США;сделка\n"
                "H100;rent;250;RUB;2026-12-01;Облачный провайдер;https://example.ru/gpu-rent;Москва;публичный тариф\n")


class ObservationError(ValueError):
    def __init__(self, msg, errors=None):
        super().__init__(msg)
        self.errors = errors or []


def normalize_model(text: str):
    """'H100 SXM 80 ГБ' -> 'H100'. None, если модель не распознана."""
    t = (text or "").upper().replace(" ", "")
    for key in ("H200", "H100", "A100", "L40S"):
        if key in t:
            return key
    return None


def window_days() -> int:
    return int(os.environ.get("CC_MARKET_WINDOW_DAYS", "90"))


def stale_days() -> int:
    return int(os.environ.get("CC_MARKET_STALE_DAYS", "3"))   # ТЗ M02: пометка «данные старше 3 дней»


def pilot_mode() -> bool:
    return os.environ.get("CC_MARKET_PILOT") == "1"


# ---------- разбор ----------

def _num(v) -> float:
    s = str(v or "").replace(" ", "").replace(" ", "").replace(",", ".")
    s = re.sub(r"(₽|руб\.?|\$|usd|rub)$", "", s, flags=re.I)
    return float(s)


def _date(v) -> date:
    s = str(v or "").strip()
    for fmt in ("%Y-%m-%d", "%d.%m.%Y"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            pass
    raise ValueError


def validate_row(row: dict, today: date | None = None) -> dict:
    """Одна строка журнала -> наблюдение. ValueError с понятным текстом, если строка не годится."""
    today = today or date.today()
    model = normalize_model(row.get("model", ""))
    if not model:
        raise ValueError(f"неизвестная модель «{row.get('model', '')}» (H100, H200, A100, L40S)")
    kind = str(row.get("kind", "")).strip().lower()
    if kind not in KINDS:
        raise ValueError(f"вид «{kind}»: нужен new, secondary, world или rent")
    try:
        price = _num(row.get("price"))
    except ValueError:
        raise ValueError("цена не число") from None
    if not price > 0:
        raise ValueError("цена должна быть больше нуля")
    cur = (str(row.get("currency", "")).strip().upper() or KINDS[kind][1]).replace("RUR", "RUB")
    if cur != KINDS[kind][1]:
        raise ValueError(f"для вида {kind} валюта {KINDS[kind][1]}, а указана {cur}")
    try:
        observed = _date(row.get("observed"))
    except ValueError:
        raise ValueError("дата наблюдения: ГГГГ-ММ-ДД или ДД.ММ.ГГГГ") from None
    if observed > today:
        raise ValueError("дата наблюдения в будущем")
    if (today - observed).days > MAX_AGE_DAYS:
        raise ValueError(f"наблюдение старше {MAX_AGE_DAYS} дней")
    source = str(row.get("source", "")).strip()
    if not source:
        raise ValueError("не указан источник")
    url = str(row.get("url", "")).strip()
    if url and not re.match(r"^https?://[^\s/]+\.[^\s]+$", url):
        raise ValueError("ссылка должна начинаться с http:// или https://")
    note = str(row.get("note", "")).strip()
    if not url and not note:
        raise ValueError("нужна ссылка на источник или реквизиты документа в note (номер КП, письма)")
    return dict(model=model, kind=kind, price=round(price, 2), currency=cur, observed=observed.isoformat(), source=source[:200],
                url=url[:500], region=str(row.get("region", "")).strip()[:80], note=note[:300])


def parse_observations(data: bytes, today: date | None = None) -> list[dict]:
    """CSV (разделитель ; или ,) -> список наблюдений. Файл принимается целиком или не принимается совсем."""
    text = data.decode("utf-8-sig", errors="strict") if data else ""
    if not text.strip():
        raise ObservationError("Файл пуст")
    delim = ";" if text.split("\n", 1)[0].count(";") >= text.split("\n", 1)[0].count(",") else ","
    reader = csv.DictReader(io.StringIO(text), delimiter=delim)
    need = {"model", "kind", "price", "observed", "source"}
    cols = {c.strip().lower() for c in (reader.fieldnames or [])}
    if not need <= cols:
        raise ObservationError("Нет колонок: " + ", ".join(sorted(need - cols)) + ". Скачайте шаблон")
    out, errors = [], []
    for i, raw in enumerate(reader, start=2):
        row = {(k or "").strip().lower(): (v or "") for k, v in raw.items()}
        if not any(str(v).strip() for v in row.values()):
            continue
        if len(out) + len(errors) >= MAX_ROWS:
            raise ObservationError(f"Больше {MAX_ROWS} строк в одном файле")
        try:
            out.append(validate_row(row, today))
        except ValueError as e:
            errors.append(dict(line=i, error=str(e)))
    if errors:
        raise ObservationError(f"Ошибки в {len(errors)} {'строке' if len(errors) == 1 else 'строках'}, файл не загружен", errors[:50])
    if not out:
        raise ObservationError("В файле нет наблюдений")
    return out


def _fingerprint(o: dict) -> tuple:
    return (o["model"], o["kind"], o["source"].lower(), o["observed"], round(float(o["price"]), 2))


def add_observations(state: dict, rows: list[dict], author: str, now: float | None = None) -> dict:
    """Дописывает наблюдения в журнал (дубли пропускаются). Ничего не удаляется: ошибочное наблюдение отзывают."""
    now = now or time.time()
    obs = state.setdefault("observations", [])
    have = {_fingerprint(o) for o in obs if not o.get("retracted")}
    batch = "b" + secrets.token_hex(4)
    added = dup = 0
    for r in rows:
        fp = _fingerprint(r)
        if fp in have:
            dup += 1
            continue
        have.add(fp)
        obs.append(dict(r, id="o" + secrets.token_hex(5), added_by=author, added_at=now, batch=batch))
        added += 1
    return dict(added=added, duplicates=dup, batch=batch)


def retract_observation(state: dict, oid: str, reason: str, author: str, now: float | None = None) -> dict:
    o = next((x for x in state.get("observations", []) if x["id"] == oid), None)
    if not o:
        raise LookupError("Наблюдение не найдено")
    if o.get("retracted"):
        raise ValueError("Наблюдение уже отозвано")
    if not reason.strip():
        raise ValueError("Укажите причину отзыва")
    o["retracted"] = dict(by=author, at=now or time.time(), reason=reason.strip()[:300])
    return o


# ---------- курс ЦБ ----------

def parse_cbr_xml(data: bytes) -> dict:
    """Ответ ЦБ XML_daily.asp -> {date, rate} для доллара США (R01235)."""
    root = ET.fromstring(data)
    d = datetime.strptime(root.attrib["Date"], "%d.%m.%Y").date()
    for v in root.findall("Valute"):
        if v.attrib.get("ID") == "R01235" or (v.findtext("CharCode") or "") == "USD":
            nominal = _num(v.findtext("Nominal") or "1")
            return dict(date=d.isoformat(), rate=round(_num(v.findtext("Value")) / nominal, 4))
    raise ValueError("В ответе ЦБ нет курса доллара")


def _tls_context():
    """Сертификаты для HTTPS: CC_CA_BUNDLE (корпоративный набор), иначе certifi, иначе системные."""
    import ssl
    ca = os.environ.get("CC_CA_BUNDLE")
    if not ca:
        try:
            import certifi
            ca = certifi.where()
        except ImportError:
            return None
    return ssl.create_default_context(cafile=ca)


def fetch_cbr_usd(on: date | None = None, timeout: int = 10) -> dict:
    """Официальный курс доллара с сайта ЦБ РФ на дату (по умолчанию — сегодня)."""
    import urllib.request
    from . import security
    url = CBR_URL + (f"?date_req={on.strftime('%d/%m/%Y')}" if on else "")
    security.check_egress(url, "Сайт ЦБ")
    req = urllib.request.Request(url, headers={"User-Agent": "ComputeCollateral"})
    with urllib.request.urlopen(req, timeout=timeout, context=_tls_context()) as r:
        return dict(parse_cbr_xml(r.read()), source="ЦБ РФ, официальный курс", url=url)


def add_fx(state: dict, rec: dict, author: str, now: float | None = None) -> dict:
    fx = state.setdefault("fx", [])
    if any(x["date"] == rec["date"] and x.get("source") == rec.get("source") for x in fx):
        return next(x for x in fx if x["date"] == rec["date"] and x.get("source") == rec.get("source"))
    item = dict(date=rec["date"], rate=float(rec["rate"]), source=rec.get("source", ""), url=rec.get("url", ""),
                demo=bool(rec.get("demo")), added_by=author, added_at=now or time.time())
    fx.append(item)
    return item


def current_fx(state: dict | None, today: date | None = None) -> dict:
    today = today or date.today()
    usable = [x for x in (state or {}).get("fx", []) if x["date"] <= today.isoformat() and not (pilot_mode() and x.get("demo"))]
    if not usable:
        return dict(rate=CBR_RATE, date=None, source="справочное значение", url="", reference=True, demo=False)
    x = max(usable, key=lambda r: (r["date"], not r.get("demo"), r.get("added_at", 0)))   # при равной дате — настоящий курс, затем свежий
    return dict(rate=x["rate"], date=x["date"], source=x.get("source", ""), url=x.get("url", ""), reference=False, demo=bool(x.get("demo")))


# ---------- расчёт ----------

def usable_observations(state: dict | None, today: date | None = None) -> list[dict]:
    today = today or date.today()
    start = (today - timedelta(days=window_days())).isoformat()
    return [o for o in (state or {}).get("observations", [])
            if not o.get("retracted") and start <= o["observed"] <= today.isoformat() and not (pilot_mode() and o.get("demo"))]


def _mad_ratio(values: list[float]) -> float:
    if len(values) < 2:
        return 0.0
    med = statistics.median(values)
    return statistics.median(abs(v - med) for v in values) / med if med else 0.0


def compute(state: dict | None, today: date | None = None) -> dict:
    """Значения для расчёта и их происхождение по каждой модели."""
    today = today or date.today()
    obs = usable_observations(state, today)
    fx = current_fx(state, today)
    out = {}
    for key, ref in REFERENCE.items():
        m = MODELS[key]
        by = {k: [o for o in obs if o["model"] == key and o["kind"] == k] for k in KINDS}
        vals, prov = {}, {}
        for kind, field in FIELD_OF_KIND.items():
            items = by[kind]
            if items:
                med = statistics.median(o["price"] for o in items)
                if kind == "world":
                    med_rub = med * fx["rate"] * (1 + m["markup"])
                    vals["world"], vals["world_usd"] = round(med_rub), round(med, 2)
                else:
                    vals[field] = round(med)
                prov[field] = dict(n=len(items), sources=len({o["source"].lower() for o in items}), latest=max(o["observed"] for o in items),
                                   earliest=min(o["observed"] for o in items), reference=False, demo=any(o.get("demo") for o in items))
            else:
                vals[field] = ref[field]
                if kind == "world":
                    vals["world_usd"] = round(ref["world"] / (CBR_RATE * (1 + m["markup"])), 2)
                prov[field] = dict(n=0, sources=0, latest=None, earliest=None, reference=True, demo=False)
        sec = [o["price"] for o in by["secondary"]]
        if sec:
            vals.update(median=round(statistics.median(sec)), low=round(min(sec)), high=round(max(sec)),
                        dealers=len({o["source"].lower() for o in by["secondary"]}))
        else:
            vals.update(median=ref["median"], low=ref["low"], high=ref["high"], dealers=0 if obs or (state or {}).get("observations") else ref["dealers"])
        if vals["dealers"] >= LOW_DATA_DEALERS and sec:
            vals["accuracy"] = round(max(0.02, _mad_ratio(sec)), 3)
        elif by["world"]:
            vals["accuracy"] = round(max(0.15, _mad_ratio([o["price"] for o in by["world"]])), 3)
        else:
            vals["accuracy"] = ref["accuracy"] if not sec else 0.15
        latest = [p["latest"] for p in prov.values() if p["latest"]]
        out[key] = dict(values=vals, provenance=prov, latest=max(latest) if latest else None,
                        reference_fields=[f for f, p in prov.items() if p["reference"]])
    return dict(models=out, fx=fx, as_of=today.isoformat())


def apply_state(state: dict | None, today: date | None = None) -> dict:
    """Пересчитывает MODELS из журнала наблюдений. Без журнала (state=None) — справочные значения."""
    if state is None:
        for k, m in MODELS.items():
            m.update(REFERENCE[k])
        return {}
    prev = {k: MODELS[k]["median"] for k in MODELS}
    res = compute(state, today)
    for k, r in res["models"].items():
        MODELS[k].update({f: r["values"][f] for f in PRICE_FIELDS})
    latest = [r["latest"] for r in res["models"].values() if r["latest"]]
    state["updated"] = max(latest) if latest else None
    state["computed_at"] = time.time()
    change = {k: MODELS[k]["median"] / prev[k] - 1 for k in MODELS if prev[k]}
    if any(abs(v) > 1e-9 for v in change.values()):
        state["last_change"] = change
    return res


def demo_observations(today: date | None = None) -> tuple[list[dict], dict]:
    """Демо-набор для показа без пилотных данных. Каждое наблюдение помечено demo=True и источником «Демо»;
    медианы совпадают со справочными значениями, чтобы контрольные цифры макета сохранялись."""
    today = today or date.today()
    rows = []

    def add(model, kind, price, days, source, region="", note="демо-набор, не для пилота"):
        rows.append(dict(model=model, kind=kind, price=round(price, 2), currency=KINDS[kind][1], observed=(today - timedelta(days=days)).isoformat(),
                         source=source, url="", region=region, note=note, demo=True))

    for k, (sec_pattern, world_n) in DEMO_PATTERN.items():
        ref = REFERENCE[k]
        for f, days in ((0.96, 2), (1.0, 1), (1.05, 3)):
            add(k, "new", ref["new"] * f, days, f"Демо: прайс дилера {days}", "Москва")
        base = statistics.median(p for _, p, _ in sec_pattern)
        for i, (city, p, days) in enumerate(sec_pattern):
            add(k, "secondary", p * ref["secondary"] / base, days, f"Демо: дилер {i + 1}", city)
        usd = ref["world"] / (CBR_RATE * (1 + MODELS[k]["markup"]))
        for j, f in enumerate((0.94, 0.97, 1.0, 1.03, 1.06)[:world_n]):
            add(k, "world", usd * f, j + 1, f"Демо: площадка {j + 1}", "США/ЕС")
        for f, days in ((0.9, 1), (1.0, 2), (1.1, 4)):
            add(k, "rent", ref["rent"] * f, days, f"Демо: тариф {days}", "Москва")
    fx = dict(date=today.isoformat(), rate=CBR_RATE, source="Демо: курс ЦБ (не загружен)", url="", demo=True)
    return rows, fx


# секции вторичного рынка для демо: город, относительная цена, давность в днях
DEMO_PATTERN = {
    "H100": ([("Москва", 2_950_000, 1), ("Москва", 2_800_000, 2), ("Санкт-Петербург", 2_650_000, 1), ("Екатеринбург", 2_550_000, 3),
              ("Москва", 3_050_000, 2), ("Новосибирск", 2_450_000, 4), ("Казань", 2_700_000, 2), ("Москва", 2_050_000, 5), ("Краснодар", 2_600_000, 1)], 5),
    "H200": ([("Москва", 3_600_000, 3), ("Санкт-Петербург", 3_100_000, 8)], 5),
    "A100": ([("Москва", 1_450_000, 1), ("Москва", 1_350_000, 2), ("Санкт-Петербург", 1_250_000, 1), ("Казань", 1_200_000, 3), ("Екатеринбург", 1_150_000, 2),
              ("Новосибирск", 1_100_000, 4), ("Москва", 1_050_000, 2), ("Краснодар", 1_000_000, 5), ("Москва", 980_000, 1), ("Самара", 960_000, 6),
              ("Москва", 950_000, 3)], 5),
    "L40S": ([("Москва", 920_000, 1), ("Санкт-Петербург", 860_000, 2), ("Москва", 800_000, 2), ("Казань", 780_000, 3), ("Екатеринбург", 700_000, 4),
              ("Москва", 650_000, 1), ("Краснодар", 620_000, 5)], 5),
}


def seed_state(today: date | None = None) -> dict:
    rows, fx = demo_observations(today)
    state = dict(observations=[], fx=[])
    for r in rows:
        state["observations"].append(dict(r, id="o" + secrets.token_hex(5), added_by="Демо-набор", added_at=time.time(), batch="demo"))
    add_fx(state, fx, "Демо-набор")
    return state


# ---------- экран «Рыночные данные» ----------

def obs_view(o: dict) -> dict:
    return dict(id=o["id"], model=o["model"], kind=o["kind"], kind_label=KINDS[o["kind"]][0], price=o["price"], currency=o["currency"],
                observed=o["observed"], source=o["source"], url=o.get("url", ""), region=o.get("region", ""), note=o.get("note", ""),
                demo=bool(o.get("demo")), added_by=o.get("added_by", ""), retracted=o.get("retracted"))


def market_table(state: dict | None = None, today: date | None = None):
    today = today or date.today()
    state = state if state is not None else {}
    res = compute(state, today)
    used = usable_observations(state, today)
    rows = []
    for key, r in res["models"].items():
        m, v = MODELS[key], r["values"]
        latest = r["latest"]
        rows.append(dict(
            key=key, model=m["full"] if key != "H100" else "H100 SXM",
            median=v["median"], world=v["world"], world_usd=v["world_usd"], rent=v["rent"], new=v["new"], secondary=v["secondary"],
            markup=m["markup"], dealers=v["dealers"], accuracy=v["accuracy"], low=v["low"], high=v["high"],
            low_data=v["dealers"] < LOW_DATA_DEALERS,
            spread=round((v["high"] / v["low"] - 1) * 100) if v["dealers"] >= LOW_DATA_DEALERS and v["low"] else None,
            observations=sum(p["n"] for p in r["provenance"].values()), latest=latest,
            stale=(latest is None) or (today - date.fromisoformat(latest)).days > stale_days(),
            reference_fields=r["reference_fields"], provenance=r["provenance"],
            sources=[obs_view(o) for o in sorted((o for o in used if o["model"] == key), key=lambda o: (o["kind"], o["observed"]), reverse=True)],
        ))
    latest_all = [x["latest"] for x in rows if x["latest"]]
    updated = max(latest_all) if latest_all else None
    return dict(rows=rows, cbr_rate=res["fx"]["rate"], fx=res["fx"], updated=updated, as_of=res["as_of"],
                stale=any(x["stale"] for x in rows), window_days=window_days(), stale_days=stale_days(), pilot=pilot_mode(),
                demo=any(o.get("demo") for o in used) or res["fx"]["demo"],
                reference=any(x["reference_fields"] for x in rows) or res["fx"]["reference"],
                total_observations=len(state.get("observations", [])), used_observations=len(used))


def observations_csv(state: dict) -> bytes:
    """Полный журнал наблюдений (включая отозванные) — для сверки и аудита."""
    f = io.StringIO()
    w = csv.writer(f, delimiter=";")
    w.writerow(["id", "model", "kind", "price", "currency", "observed", "source", "url", "region", "note", "demo", "added_by", "added_at", "batch",
                "retracted_by", "retracted_reason"])
    for o in state.get("observations", []):
        rt = o.get("retracted") or {}
        w.writerow([o["id"], o["model"], o["kind"], o["price"], o["currency"], o["observed"], o["source"], o.get("url", ""), o.get("region", ""),
                    o.get("note", ""), "1" if o.get("demo") else "", o.get("added_by", ""),
                    datetime.fromtimestamp(o.get("added_at", 0)).strftime("%Y-%m-%d %H:%M"), o.get("batch", ""), rt.get("by", ""), rt.get("reason", "")])
    return ("﻿" + f.getvalue()).encode("utf-8")
