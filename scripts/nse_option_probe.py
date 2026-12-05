#!/usr/bin/env python3
"""Read-only probe of NSE's public historical contract price/volume endpoint."""
import json, sys, time
from datetime import datetime
import requests

BASE="https://www.nseindia.com/api/historicalOR/foCPV"
HEADERS={
 "User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
 "Accept":"application/json, text/javascript, */*; q=0.01",
 "Accept-Language":"en-US,en;q=0.9",
 "Referer":"https://www.nseindia.com/report-detail/fo_eq_security",
 "Connection":"keep-alive"
}

def main():
 s=requests.Session()
 r0=s.get("https://www.nseindia.com",headers=HEADERS,timeout=30)
 print("NSE_HOME",r0.status_code,"cookies",len(s.cookies),flush=True)
 params={
  "from":"01-12-2026","to":"04-12-2026","instrumentType":"OPTIDX",
  "symbol":"NIFTY","year":"2026","expiryDate":"03-Dec-2026",
  "optionType":"CE","strikePrice":"25600"
 }
 r=s.get(BASE,params=params,headers=HEADERS,timeout=30)
 print("NSE_API_STATUS",r.status_code,"URL",r.url,flush=True)
 print("CONTENT_TYPE",r.headers.get("content-type"),"BYTES",len(r.content),flush=True)
 r.raise_for_status()
 data=r.json()
 rows=data.get("data") or []
 print("ROW_COUNT",len(rows),flush=True)
 if rows:
  keys=sorted(rows[0].keys())
  print("FIELDS",json.dumps(keys),flush=True)
  print("FIRST_ROW",json.dumps(rows[0],default=str),flush=True)
  print("LAST_ROW",json.dumps(rows[-1],default=str),flush=True)
  Path="/tmp/mids_nse_option_probe.json"
  with open(Path,"w",encoding="utf-8") as f: json.dump(rows,f,indent=2,default=str)
  print("REPORT_WRITTEN",Path,flush=True)
 else:
  print("EMPTY_PAYLOAD",json.dumps(data)[:2000],flush=True)

if __name__=="__main__":
 main()
