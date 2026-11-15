"""End-to-end test: load the real extension in Chrome and run searches on the mock IRCTC site."""
import json
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PORT = 8765
BASE = "http://localhost:%d" % PORT


def build_test_extension():
    out = Path(tempfile.mkdtemp()) / "ext"
    shutil.copytree(ROOT / "trainticketbot" / "extension", out)
    m = json.loads((out / "manifest.json").read_text())
    for cs in m["content_scripts"]:
        cs["matches"].append(BASE + "/*")
    (out / "manifest.json").write_text(json.dumps(m, indent=2))
    return out


def stats():
    return json.loads(urllib.request.urlopen(BASE + "/__stats").read())


def run_search(page, train, frm, to, date, max_legs="3"):
    page.goto(BASE + "/")
    page.wait_for_selector("text=site search done: 200", timeout=10000)
    page.wait_for_selector("#split-finder-root", state="attached", timeout=10000)
    page.locator("#split-finder-root .fab").click()
    page.fill("#split-finder-root [name=train]", train)
    page.fill("#split-finder-root [name=from]", frm)
    page.fill("#split-finder-root [name=to]", to)
    page.fill("#split-finder-root [name=date]", date)
    page.select_option("#split-finder-root [name=maxLegs]", max_legs)
    page.locator("#split-finder-root summary", has_text="Advanced").click()
    page.fill("#split-finder-root [name=delay]", "30")
    page.locator("#split-finder-root .go").click()
    page.wait_for_function(
        "() => { const s = document.querySelector('#split-finder-root').shadowRoot.querySelector('.go');"
        " return s && !s.disabled && document.querySelector('#split-finder-root').shadowRoot.querySelector('.st').textContent.length > 0 }",
        timeout=30000)
    page.wait_for_timeout(300)
    st = page.locator("#split-finder-root .st").inner_text()
    results = page.locator("#split-finder-root .results").inner_text()
    return st, results


def main():
    server = subprocess.Popen([sys.executable, str(ROOT / "tests" / "trainticketbot" / "mock_irctc.py"), str(PORT)])
    time.sleep(0.8)
    ext = build_test_extension()
    failures = []
    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                tempfile.mkdtemp(), executable_path="/usr/bin/google-chrome", headless=True,
                args=["--headless=new", "--disable-extensions-except=%s" % ext, "--load-extension=%s" % ext,
                      "--no-sandbox"])
            page = ctx.new_page()
            logs = []
            page.on("console", lambda m: logs.append(m.text))

            # 1) two-ticket split, second leg boards next day
            st, res = run_search(page, "12901", "ADI", "BCT", "2026-11-20")
            print("CASE 1 status:", st)
            print(res)
            if "1 confirmed option" not in st:
                failures.append("case1 status: " + st)
            for want in ["2 tickets - change seat at ST", "ADI (AHMEDABAD JN) > ST (SURAT) | Fri 20 Nov",
                         "ST (SURAT) > BCT (MUMBAI CENTRAL) | Sat 21 Nov", "AVAILABLE-0011", "Total fare: Rs 1145"]:
                if want not in res:
                    failures.append("case1 missing: " + want)

            # 2) three-ticket split
            st, res = run_search(page, "22222", "ADI", "BCT", "2026-11-20")
            print("CASE 2 status:", st)
            print(res)
            for want in ["3 tickets - change seat at BRC, BVI", "BVI (BORIVALI) > BCT (MUMBAI CENTRAL) | Sat 21 Nov",
                         "Total fare: Rs 1290"]:
                if want not in res:
                    failures.append("case2 missing: " + want)

            # 3) same train limited to 2 tickets -> honest "not found"
            st, res = run_search(page, "22222", "ADI", "BCT", "2026-11-20", max_legs="2")
            print("CASE 3 status:", st)
            if "No fully confirmed combination" not in st:
                failures.append("case3 status: " + st)

            # 4) wrong station gives a clear message
            st, res = run_search(page, "12901", "ADI", "PUNE", "2026-11-20")
            print("CASE 4 status:", st)
            if "PUNE is not a stop of train 12901" not in st:
                failures.append("case4 status: " + st)

            s = stats()
            print("server stats:", s)
            if s["errors"]:
                failures.append("server saw errors: %s" % s["errors"])
            errs = [l for l in logs if "error" in l.lower()]
            if errs:
                print("console:", errs)
            ctx.close()
    finally:
        server.terminate()
    if failures:
        print("\nFAILED:")
        for f in failures:
            print(" -", f)
        sys.exit(1)
    print("\nALL E2E CASES PASSED")


if __name__ == "__main__":
    main()
