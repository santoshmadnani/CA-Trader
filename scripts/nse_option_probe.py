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
  params={"from":"25-11-2026","to":"25-11-2026","instrumentType":"OPTIDX",
    "symbol":"NIFTY","year":"2026","expiryDate":"01-Dec-2026"}
  params.update(extra)
  r=s.get(BASE,params=params,headers=HEADERS,timeout=45)
  print("REQUEST",label,"STATUS",r.status_code,"BYTES",len(r.content),flush=True)
  r.raise_for_status()
  j=r.json(); rows=j.get("data") or []
  print("ROW_COUNT",label,len(rows),flush=True)
  if rows:
   dates={}
   types={}
   strikes={}
   for row in rows:
    dates[row.get("FH_TIMESTAMP","?")]=dates.get(row.get("FH_TIMESTAMP","?"),0)+1
    types[row.get("FH_OPTION_TYPE","?")]=types.get(row.get("FH_OPTION_TYPE","?"),0)+1
    strikes[row.get("FH_STRIKE_PRICE","?")]=1
   print("DATE_COUNTS",label,json.dumps(dates),flush=True)
   print("TYPE_COUNTS",label,json.dumps(types),"UNIQUE_STRIKES",len(strikes),"MIN_STRIKE",min(strikes) if strikes else None,"MAX_STRIKE",max(strikes) if strikes else None,flush=True)
   print("FIELDS",label,json.dumps(sorted(rows[0].keys())),flush=True)
   print("FIRST",label,json.dumps(rows[0],default=str),flush=True)
   print("LAST",label,json.dumps(rows[-1],default=str),flush=True)
  else:
   print("EMPTY",label,json.dumps(j)[:800],flush=True)
  time.sleep(1)
if __name__=="__main__": main()
