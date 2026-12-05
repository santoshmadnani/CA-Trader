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
 all_rows={}
 for option_type in ("CE","PE"):
  params={
   "from":"24-11-2026","to":"01-12-2026","instrumentType":"OPTIDX",
   "symbol":"NIFTY","year":"2026","expiryDate":"01-Dec-2026",
   "optionType":option_type,"strikePrice":"25600"
  }
  r=s.get(BASE,params=params,headers=HEADERS,timeout=30)
  print("NSE_API_STATUS",option_type,r.status_code,"URL",r.url,flush=True)
  print("CONTENT_TYPE",r.headers.get("content-type"),"BYTES",len(r.content),flush=True)
  r.raise_for_status()
  data=r.json()
  rows=data.get("data") or []
  all_rows[option_type]=rows
  print("ROW_COUNT",option_type,len(rows),flush=True)
  if rows:
   print("FIELDS",option_type,json.dumps(sorted(rows[0].keys())),flush=True)
   print("FIRST_ROW",option_type,json.dumps(rows[0],default=str),flush=True)
   print("LAST_ROW",option_type,json.dumps(rows[-1],default=str),flush=True)
  else:
   print("EMPTY_PAYLOAD",option_type,json.dumps(data)[:1200],flush=True)
  time.sleep(1)
 total=sum(len(v) for v in all_rows.values())
 if total:
  report="/tmp/mids_nse_option_probe.json"
  with open(report,"w",encoding="utf-8") as f: json.dump(all_rows,f,indent=2,default=str)
  print("REPORT_WRITTEN",report,flush=True)

if __name__=="__main__":
 main()
