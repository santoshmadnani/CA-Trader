IRCTC SPLIT FINDER - Edge extension
====================================

Finds part journeys on the SAME train where every ticket is confirmed,
e.g. ADI -> BCT is waitlisted, but ADI -> ST + ST -> BCT are both AVAILABLE.

INSTALL (Microsoft Edge)
1. Unzip this folder somewhere permanent, e.g. D:\IRCTC Split Finder
2. Open edge://extensions
3. Turn on "Developer mode" (left side)
4. Click "Load unpacked" and pick the folder that contains manifest.json
5. Open https://www.irctc.co.in (reload the tab if it was already open)

USE
1. On IRCTC, do ONE normal train search and open availability for any train.
   Split Finder learns your session and IRCTC's request format from this.
2. Click the blue "Split Finder" button (bottom-right).
3. Enter train no., date (boarding date at your From station), From/To codes,
   class and quota, then "Find confirmed split".
4. Results show each ticket to book, its boarding date (it handles trains that
   cross midnight), status and fare. "Copy" copies the plan.
5. Book each leg as a normal ticket on IRCTC (you handle captcha + payment).

HOW IT SEARCHES
- Checks the direct ticket first. If confirmed, it stops there.
- Then 2 tickets: From -> X and X -> To for every stop X.
- If none work and "Max tickets" is 3: From -> X -> Y -> To.
- At most "Max checks" requests (default 40), 1.5 s+ apart, to stay gentle
  on your IRCTC account. Stop button works any time.

IF SOMETHING FAILS
- "Could not load the route": fill Advanced > Route stops, e.g.
  ADI, ND, ANND, BRC, ST+1, BVI+1, BCT+1   (+1 = that stop is reached next day)
- "IRCTC is not answering the checks": do a normal search on IRCTC in the
  same tab again (session refresh), then retry.
- Open "All checks" in the panel to see every status IRCTC returned.

NOTES
- Each leg is a separate PNR; you may need to change coach/berth at the split station.
- This uses IRCTC's own website calls from your logged-in tab. Keep checks low;
  heavy automated use can get an IRCTC account flagged.
