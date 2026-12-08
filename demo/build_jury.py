"""Build the isolated jury browser app; only public price snapshot is embedded."""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from jury_demo import build_page, load_market

def main():
    market = load_market(os.environ.get("CC_JURY_MARKET_JSON", ""))
    out = ROOT / "jury-dist"
    out.mkdir(exist_ok=True)
    (out / "index.html").write_bytes(build_page(market, True))
    print("Built jury-dist/index.html (no secrets embedded)")

if __name__ == "__main__":
    main()
