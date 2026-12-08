"""Рыночные данные из журнала наблюдений: разбор, медианы, окно, отзыв, пилотный режим, курс ЦБ, API."""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import date
from http.cookiejar import CookieJar
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from compute_collateral import engine, market, seed  # noqa: E402
from compute_collateral.server import create_server  # noqa: E402
from compute_collateral.store import Store  # noqa: E402

TODAY = date(2026, 12, 8)
HDR = "model;kind;price;currency;observed;source;url;region;note\n"


def csv_bytes(*rows):
    return (HDR + "\n".join(rows) + "\n").encode("utf-8")


class Parsing(unittest.TestCase):
    def test_valid_rows(self):
        rows = market.parse_observations(csv_bytes(
            "H100 SXM 80 ГБ;secondary;2 950 000;RUB;2026-12-01;ООО Дилер;https://d.ru/h100;Москва;",
            "A100;world;9 800,50;USD;01.12.2026;eBay;;США;лот 123",
            "L40S;rent;90;;2026-12-02;Провайдер;https://p.ru/t;;"), TODAY)
        self.assertEqual([r["model"] for r in rows], ["H100", "A100", "L40S"])
        self.assertEqual(rows[0]["price"], 2_950_000)
        self.assertEqual((rows[1]["price"], rows[1]["observed"]), (9800.5, "2026-12-01"))
        self.assertEqual(rows[2]["currency"], "RUB")

    def test_whole_file_rejected_with_line_numbers(self):
        with self.assertRaises(market.ObservationError) as cm:
            market.parse_observations(csv_bytes(
                "H100;secondary;2950000;RUB;2026-12-01;Дилер;https://d.ru;;",
                "B200;secondary;1;RUB;2026-12-01;Дилер;https://d.ru;;",          # модель
                "H100;world;2950000;RUB;2026-12-01;Дилер;https://d.ru;;",        # валюта
                "H100;new;3000000;RUB;2027-01-01;Дилер;https://d.ru;;",          # будущее
                "H100;new;3000000;RUB;2026-12-01;;https://d.ru;;",               # источник
                "H100;new;3000000;RUB;2026-12-01;Дилер;;;",                      # нет ни ссылки, ни реквизитов
                "H100;new;3000000;RUB;2026-12-01;Дилер;javascript:alert(1);;"), TODAY)   # ссылка
        self.assertEqual([e["line"] for e in cm.exception.errors], [3, 4, 5, 6, 7, 8])

    def test_missing_columns(self):
        with self.assertRaises(market.ObservationError):
            market.parse_observations(b"model;price\nH100;1\n", TODAY)


class Compute(unittest.TestCase):
    def setUp(self):
        self.st = dict(observations=[], fx=[])

    def tearDown(self):
        market.apply_state(None)

    def add(self, *rows):
        return market.add_observations(self.st, market.parse_observations(csv_bytes(*rows), TODAY), "a.kim@bank.ru")

    def test_median_sources_and_reference_fallback(self):
        self.add(*[f"H100;secondary;{p};RUB;2026-12-0{i + 1};Дилер {i};https://d{i}.ru;;" for i, p in enumerate((2_000_000, 2_500_000, 3_000_000, 9_000_000))])
        market.apply_state(self.st, TODAY)
        m = market.MODELS["H100"]
        self.assertEqual((m["secondary"], m["median"], m["low"], m["high"], m["dealers"]), (2_750_000, 2_750_000, 2_000_000, 9_000_000, 4))
        self.assertEqual(m["new"], market.REFERENCE["H100"]["new"])             # нет наблюдений — справочно
        t = market.market_table(self.st, TODAY)
        h = next(r for r in t["rows"] if r["key"] == "H100")
        self.assertIn("new", h["reference_fields"])
        self.assertEqual(h["latest"], "2026-12-04")
        self.assertTrue(t["reference"])
        # у модели без наблюдений вторичного рынка — «мало данных», оценка по мировой цене
        self.assertTrue(next(r for r in t["rows"] if r["key"] == "A100")["low_data"])

    def test_duplicates_skipped_and_retract(self):
        r1 = self.add("A100;secondary;1000000;RUB;2026-12-01;Дилер;https://d.ru;;", "A100;secondary;1200000;RUB;2026-12-01;Дилер 2;https://d2.ru;;")
        r2 = self.add("A100;secondary;1000000;RUB;2026-12-01;дилер;https://d.ru;;")
        self.assertEqual((r1["added"], r2["added"], r2["duplicates"]), (2, 0, 1))
        market.apply_state(self.st, TODAY)
        self.assertEqual(market.MODELS["A100"]["secondary"], 1_100_000)
        oid = self.st["observations"][1]["id"]
        with self.assertRaises(ValueError):
            market.retract_observation(self.st, oid, " ", "a.kim@bank.ru")
        market.retract_observation(self.st, oid, "опечатка в цене", "a.kim@bank.ru")
        market.apply_state(self.st, TODAY)
        self.assertEqual(market.MODELS["A100"]["secondary"], 1_000_000)
        self.assertEqual(len(self.st["observations"]), 2)                        # журнал не теряет записи
        self.assertIn("опечатка в цене", market.observations_csv(self.st).decode("utf-8"))

    def test_window_and_staleness(self):
        self.add("L40S;secondary;700000;RUB;2026-08-01;Дилер;https://d.ru;;", "L40S;secondary;800000;RUB;2026-12-01;Дилер 2;https://d2.ru;;")
        market.apply_state(self.st, TODAY)
        self.assertEqual(market.MODELS["L40S"]["secondary"], 800_000)          # наблюдение старше 90 дней не участвует
        row = next(r for r in market.market_table(self.st, TODAY)["rows"] if r["key"] == "L40S")
        self.assertTrue(row["stale"])                                            # последнее наблюдение старше 3 дней

    def test_world_price_uses_cbr_rate_and_markup(self):
        self.add("H200;world;30000;USD;2026-12-07;eBay;https://e.com/1;;")
        market.add_fx(self.st, dict(date="2026-12-07", rate=100.0, source="ЦБ РФ", url=market.CBR_URL), "a.kim@bank.ru")
        market.apply_state(self.st, TODAY)
        self.assertEqual(market.MODELS["H200"]["world"], round(30000 * 100 * 1.18))
        fx = market.market_table(self.st, TODAY)["fx"]
        self.assertEqual((fx["rate"], fx["date"], fx["reference"]), (100.0, "2026-12-07", False))

    def test_real_cbr_rate_beats_demo_on_same_day(self):
        st = market.seed_state(TODAY)
        market.add_fx(st, dict(date=TODAY.isoformat(), rate=83.25, source="ЦБ РФ, официальный курс", url=market.CBR_URL), "a.kim@bank.ru")
        fx = market.current_fx(st, TODAY)
        self.assertEqual((fx["rate"], fx["demo"]), (83.25, False))

    def test_pilot_mode_ignores_demo(self):
        st = market.seed_state(TODAY)
        with mock.patch.dict(os.environ, {"CC_MARKET_PILOT": "1"}):
            t = market.market_table(st, TODAY)
            self.assertEqual(t["used_observations"], 0)
            self.assertFalse(t["demo"])
            self.assertTrue(t["reference"])
        self.assertTrue(market.market_table(st, TODAY)["demo"])

    def test_seed_keeps_spec_control_figures(self):
        st = market.seed_state(TODAY)
        market.apply_state(st, TODAY)
        for k in market.MODELS:
            for f in ("new", "secondary", "rent"):
                self.assertEqual(market.MODELS[k][f], market.REFERENCE[k][f], (k, f))
            self.assertLess(abs(market.MODELS[k]["world"] / market.REFERENCE[k]["world"] - 1), 1e-4)


class Cbr(unittest.TestCase):
    XML = ('<?xml version="1.0" encoding="windows-1251"?><ValCurs Date="06.12.2026" name="Foreign Currency Market">'
           '<Valute ID="R01235"><NumCode>840</NumCode><CharCode>USD</CharCode><Nominal>1</Nominal><Name>Доллар США</Name>'
           '<Value>81,2345</Value></Valute></ValCurs>').encode("cp1251")

    def test_parse(self):
        self.assertEqual(market.parse_cbr_xml(self.XML), dict(date="2026-12-06", rate=81.2345))

    def test_onprem_blocks_external_cbr(self):
        with mock.patch.dict(os.environ, {"CC_ONPREM": "1"}):
            with self.assertRaises(PermissionError):
                market.fetch_cbr_usd()


class MarketApi(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        import compute_collateral.server as srvmod
        import compute_collateral.store as stmod
        stmod.DATA_DIR = srvmod.DATA_DIR = Path(cls.tmp.name)
        cls.store = Store(Path(cls.tmp.name) / "db.json")
        seed.seed(cls.store)
        cls.srv = create_server(cls.store, "127.0.0.1", 0)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.ops = {}
        for who, email in (("risk", "a.kim@bank.ru"), ("analyst", "e.sokolova@bank.ru")):
            cls.call(who, "/login", dict(email=email, password=seed.DEMO_PASSWORD))

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        market.apply_state(None)
        engine.TH.update(covenant=1.25, near=1.40, offline_warn_h=1.0, offline_notify_h=24.0)
        cls.tmp.cleanup()

    @classmethod
    def call(cls, who, path, body=None, headers=None, raw=False):
        if who not in cls.ops:
            cls.ops[who] = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
        data = body if isinstance(body, bytes) else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(f"http://127.0.0.1:{cls.srv.server_address[1]}/api{path}", data=data,
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with cls.ops[who].open(req) as r:
                out = r.read()
                return out if raw else json.loads(out)
        except urllib.error.HTTPError as e:
            return dict(json.loads(e.read()), code=e.code)

    def test_import_retract_export_and_permissions(self):
        today = date.today().isoformat()
        body = csv_bytes(f"H100;secondary;1000000;RUB;{today};Банк-тест дилер;https://dealer.test/h100;Москва;")
        self.assertEqual(self.call("analyst", "/market/observations", body)["code"], 403)       # меняет только «Управление рисков»
        m0 = self.call("risk", "/market")
        self.assertTrue(m0["can_edit"])
        res = self.call("risk", "/market/observations", body, headers={"X-Filename": "obs.csv"})
        self.assertEqual(res["added"], 1)
        h = next(r for r in res["market"]["rows"] if r["key"] == "H100")
        mine = next(o for o in h["sources"] if o["source"] == "Банк-тест дилер")
        self.assertEqual((mine["url"], mine["observed"], mine["demo"]), ("https://dealer.test/h100", today, False))
        bad = self.call("risk", "/market/observations", csv_bytes("H100;secondary;abc;RUB;2026-12-01;Д;https://d.ru;;"))
        self.assertEqual((bad["code"], bad["errors"][0]["line"]), (422, 2))
        r = self.call("risk", f"/market/observations/{mine['id']}/retract", dict(reason="ошибка ввода"))
        h = next(x for x in r["market"]["rows"] if x["key"] == "H100")
        self.assertNotIn(mine["id"], [o["id"] for o in h["sources"]])
        csv_text = self.call("analyst", "/market/observations.csv", raw=True).decode("utf-8-sig")
        self.assertIn("Банк-тест дилер", csv_text)
        self.assertIn("ошибка ввода", csv_text)
        acts = [a["action"] for a in self.store.journal.audit_list(50)]
        self.assertIn("market_import", acts)
        self.assertIn("market_retract", acts)

    def test_reassess_is_deterministic(self):
        r1 = self.call("analyst", "/deals/neurocluster/reassess", {})
        r2 = self.call("analyst", "/deals/neurocluster/reassess", {})
        self.assertAlmostEqual(r1["deal"]["detail"]["valuation"]["market"], r2["deal"]["detail"]["valuation"]["market"], delta=1.0)
        self.assertIn("market_date", self.store.db["deals"]["neurocluster"]["assessments"][-1])


if __name__ == "__main__":
    unittest.main()
