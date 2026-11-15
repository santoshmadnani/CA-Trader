"""Mock IRCTC server for end-to-end testing of the Split Finder extension.

It imitates the parts the extension relies on:
- the site's own availability call (XHR with greq / bmirak / spa-csrf-token headers),
- a rotating csrf-token response header that must be echoed back,
- schedule (route) and availability endpoints, and
- trains that only start on one date, so a wrong leg boarding date fails.
"""
import json
import sys
import threading
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

GREQ = "GREQ-123"
START = date(2026, 11, 20)  # trains start from origin only on this date

ROUTE = [  # code, name, dayCount
    ("ADI", "AHMEDABAD JN", 1), ("ND", "NADIAD JN", 1), ("ANND", "ANAND JN", 1),
    ("BRC", "VADODARA JN", 1), ("ST", "SURAT", 2), ("BVI", "BORIVALI", 2), ("BCT", "MUMBAI CENTRAL", 2),
]
DAY = {c: d for c, _, d in ROUTE}
RULES = {
    # train 12901: only a 2-ticket split works (ST boarding is next day)
    "12901": {"ADI>ST": "AVAILABLE-0004", "ST>BCT": "AVAILABLE-0011", "ADI>ND": "AVAILABLE-0050"},
    # train 22222: only a 3-ticket split works
    "22222": {"ADI>BRC": "AVAILABLE-0002", "BRC>BVI": "AVAILABLE-0001", "BVI>BCT": "CURR_AVBL-0030"},
}
FARE = {"ADI>ST": 690, "ST>BCT": 455, "ADI>BRC": 435, "BRC>BVI": 610, "BVI>BCT": 245, "ADI>ND": 240}

PAGE = """<!doctype html><html><head><title>Mock IRCTC</title></head><body>
<h1>Mock IRCTC</h1><div id="out">searching...</div>
<script>
// Imitates IRCTC's Angular app doing one normal availability search via XHR.
var x = new XMLHttpRequest();
x.open('POST', '/eticketing/protected/mapps1/avlFarenquiry/12901/20261120/ADI/BCT/3A/GN/N');
x.setRequestHeader('Content-Type', 'application/json');
x.setRequestHeader('greq', 'GREQ-123');
x.setRequestHeader('bmirak', 'webbm');
x.setRequestHeader('spa-csrf-token', '__CSRF__');
x.onload = function () { document.getElementById('out').textContent = 'site search done: ' + x.status; };
x.send(JSON.stringify({paymentFlag:'N',ticketType:'E',quotaCode:'GN',trainNumber:'12901',fromStnCode:'ADI',
  toStnCode:'BCT',journeyDate:'20261120',classCode:'3A',isLogedinReq:false,xtra:'keep'}));
</script></body></html>"""

state = {"csrf": "tok0", "n": 0, "avl": 0, "errors": [], "lock": threading.Lock()}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send_json(self, code, obj, rotate=True):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if rotate:
            with state["lock"]:
                state["n"] += 1
                state["csrf"] = "tok%d" % state["n"]
            self.send_header("csrf-token", state["csrf"])
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def auth_ok(self):
        if self.headers.get("greq") != GREQ:
            state["errors"].append("missing greq on " + self.path)
            self.send_json(401, {"errorMessage": "Session expired (greq)"}, rotate=False)
            return False
        if self.headers.get("spa-csrf-token") != state["csrf"]:
            state["errors"].append("bad csrf %s want %s" % (self.headers.get("spa-csrf-token"), state["csrf"]))
            self.send_json(403, {"errorMessage": "Invalid csrf token"}, rotate=False)
            return False
        return True

    def do_GET(self):
        if self.path == "/" or self.path.startswith("/?"):
            b = PAGE.replace('__CSRF__', state['csrf']).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return
        if self.path == "/__stats":
            self.send_json(200, {"avl": state["avl"], "errors": state["errors"]}, rotate=False)
            return
        if self.path.startswith("/eticketing/protected/mapps1/trnscheduleenquiry/"):
            if not self.auth_ok():
                return
            train = self.path.rsplit("/", 1)[-1]
            if train not in RULES:
                self.send_json(200, {"errorMessage": "Train not found"})
                return
            self.send_json(200, {"trainName": "MOCK EXP " + train, "stationList": [
                {"stationCode": c, "stationName": n, "dayCount": str(d), "stnSerialNumber": str(i + 1)}
                for i, (c, n, d) in enumerate(ROUTE)]})
            return
        self.send_json(404, {"errorMessage": "not found"}, rotate=False)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode() if length else ""
        if not self.path.startswith("/eticketing/protected/mapps1/avlFarenquiry/"):
            self.send_json(404, {"errorMessage": "not found"}, rotate=False)
            return
        if not self.auth_ok():
            return
        parts = self.path.split("/")
        train, d, frm, to, cls, quota = parts[5:11]
        body = json.loads(raw or "{}")
        state["avl"] += 1
        if body.get("fromStnCode") != frm or body.get("toStnCode") != to or body.get("journeyDate") != d:
            state["errors"].append("body/url mismatch " + self.path)
            self.send_json(200, {"errorMessage": "Body and URL disagree"})
            return
        if body.get("xtra") != "keep":
            state["errors"].append("template not reused")
        jd = date(int(d[:4]), int(d[4:6]), int(d[6:]))
        expected = START + timedelta(days=DAY[frm] - 1)
        if jd != expected:
            state["errors"].append("wrong date %s for %s (want %s)" % (d, frm, expected))
            self.send_json(200, {"errorMessage": "Train does not run on this date from " + frm})
            return
        key = frm + ">" + to
        status = RULES.get(train, {}).get(key, "GNWL31/WL17")
        dmy = jd.strftime("%d-%m-%Y")
        nxt = (jd + timedelta(days=1)).strftime("%d-%m-%Y")
        self.send_json(200, {
            "trainName": "MOCK", "totalFare": str(FARE.get(key, 999)),
            "avlDayList": [{"availablityDate": dmy, "availablityStatus": status},
                           {"availablityDate": nxt, "availablityStatus": "GNWL5/WL3"}]})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
