import json
import unittest
from unittest.mock import patch
import threading
import urllib.request
import urllib.error
from jury_demo import load_market, validate_payload, Budget, build_page, create_jury_server

S = dict(cards=32, market=93800000, liquidation=67600000, coverage=1.5, covenant=1.25,
         max_temp=91, hot=3, mismatch=1, offline=0, gap=5800000)

class JuryTest(unittest.TestCase):
    def test_market_requires_provenance(self):
        with self.assertRaises(ValueError):
            load_market('{"H100":{"new":[{"value":100}]}}')
        with self.assertRaises(ValueError):
            load_market('{"H100":{"new":[{"value":100,"date":"2025-01-01","url":"javascript:bad","label":"test"}]}}')
        data = {"H100":{"new":[{"value":100,"date":"2025-01-01","url":"https://example.com/quote","label":"test fixture"}]}}
        self.assertEqual(load_market(json.dumps(data)), data)

    def test_payload_and_budget(self):
        self.assertEqual(validate_payload({"snapshot": S, "question": "Что с залогом?"})[0], S)
        with self.assertRaises(ValueError):
            validate_payload({"snapshot": dict(S, cards=True), "question":"x"})
        with self.assertRaises(ValueError):
            validate_payload({"snapshot": S, "question":"x"*241})
        b = Budget(1)
        self.assertTrue(b.reserve())
        self.assertFalse(b.reserve())
        b.release()
        self.assertFalse(b.reserve())

    def test_page(self):
        page = build_page({}, False).decode()
        self.assertIn("Сбросить демо", page)
        self.assertIn("window.CC_JURY=", page)
        self.assertIn("Песочница для жюри", page)

    def test_http_isolation_and_ai_gate(self):
        httpd = create_jury_server("127.0.0.1", 0, {}, ({"model":"test"}, "very-long-test-code"), 1)
        th = threading.Thread(target=httpd.serve_forever, daemon=True)
        th.start()
        base = "http://127.0.0.1:" + str(httpd.server_port)
        def request(path, code="wrong"):
            req = urllib.request.Request(base + path, data=json.dumps({"snapshot":S,"question":"Что с залогом?"}).encode(),
                headers={"Content-Type":"application/json", "X-Jury-Code":code})
            try:
                with urllib.request.urlopen(req, timeout=4) as res:
                    return res.status, json.loads(res.read())
            except urllib.error.HTTPError as ex:
                return ex.code, json.loads(ex.read())
        try:
            self.assertEqual(request("/api/deals")[0],404)
            self.assertEqual(request("/jury-ai")[0],403)
            with patch("jury_demo.call_model", return_value="Test response") as mock:
                self.assertEqual(request("/jury-ai","very-long-test-code"), (200, {"answer":"Test response","model":"test"}))
                self.assertEqual(request("/jury-ai","very-long-test-code")[0],429)
                self.assertEqual(mock.call_count,1)
        finally:
            httpd.shutdown()
            httpd.server_close()
            th.join(timeout=3)
