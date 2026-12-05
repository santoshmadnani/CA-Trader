#!/usr/bin/env python3
"""Read-only probe of NSE historical contract API filtering capabilities."""
import json, time, requests
BASE="https://www.nseindia.in/api/historicalOR/foCPV"
HEADERS={
 "User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
 "Accept":"application/json, text/javascript, */*; q=0.01",
 "Accept-Language":"en-US,en;q=0.9",
 "Referer":"https://www.nseindia.in/report-detail/fo_eq_security",
 "Connection":"keep-alive"
}
def main():
 s=requests.Session()
 for label,extra in [
  ("ALL",{}),
  ("CE_ALL",{"optionType":"CE"}),
  ("PE_ALL",{"optionType":"PE"})
 ]:
  params={"from":"24-11-2026","to":"01-12-2026","instrumentType":"OPTIDX",
    "symbol":"NIFTY","year":"2026","expiryDate":"01-Dec-2026"}
  params.update(extra)
  r=s.get(BASE,params=params,headers=HEADERS,timeout=45)
  print("REQUEST",label,"STATUS",r.status_code,"BYTES",len(r.content),flush=True)
  r.raise_for_status()
  j=r.json(); rows=j.get("data") or []
  print("ROW_COUNT",label,len(rows),flush=True)
  if rows:
   print("FIRST",label,json.dumps(rows[0],default=str),flush=True)
   print("LAST",label,json.dumps(rows[-1],default=str),flush=True)
  else:
   print("EMPTY",label,json.dumps(j)[:800],flush=True)
  time.sleep(1)
if __name__=="__main__": main()
