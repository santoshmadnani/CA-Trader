/*
 * IRCTC Split Finder - core logic (no DOM, no network).
 * Loaded in the page world, the extension world and in Node tests.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SplitFinderCore = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- dates ---------------- */

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function parseISODate(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
    if (!m) throw new Error('Date must be in YYYY-MM-DD format');
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  }

  function toISO(d) {
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }

  function addDays(iso, n) {
    var d = parseISODate(iso);
    d.setUTCDate(d.getUTCDate() + n);
    return toISO(d);
  }

  function toCompact(iso) {
    return iso.replace(/-/g, '');
  }

  function toDMY(iso) {
    var p = iso.split('-');
    return p[2] + '-' + p[1] + '-' + p[0];
  }

  // Return the ISO date written in the same style as an example value.
  function formatLike(example, iso) {
    var ex = String(example || '');
    if (/^\d{2}-\d{2}-\d{4}$/.test(ex)) return toDMY(iso);
    if (/^\d{4}-\d{2}-\d{2}$/.test(ex)) return iso;
    return toCompact(iso);
  }

  // Any of "20-11-2026", "2026-11-20", "20261120", "20/11/2026" -> "2026-11-20"
  function normaliseDate(v) {
    var s = String(v || '').trim();
    var m;
    if ((m = /^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/.exec(s))) return m[3] + '-' + pad(+m[2]) + '-' + pad(+m[1]);
    if ((m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/.exec(s))) return m[1] + '-' + pad(+m[2]) + '-' + pad(+m[3]);
    if ((m = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) return m[1] + '-' + m[2] + '-' + m[3];
    return '';
  }

  /* ---------------- status ---------------- */

  // CNF = confirmed seat available now, RAC, NO = waitlist/regret/etc.
  function classifyStatus(raw) {
    var s = String(raw || '').toUpperCase().replace(/\s+/g, ' ').trim();
    if (!s) return 'UNKNOWN';
    if (/^(AVAILABLE|AVL|CURR_AVBL|CURR AVBL)/.test(s)) return 'CNF';
    if (/WL|REGRET|NOT AVAILABLE|DEPARTED|CHART PREPARED|CANCELLED|NOT AVL|NOT_AVL/.test(s)) return 'NO';
    if (/RAC/.test(s)) return 'RAC';
    return 'UNKNOWN';
  }

  function isOk(status, allowRAC) {
    return status === 'CNF' || (!!allowRAC && status === 'RAC');
  }

  /* ---------------- response parsing ---------------- */

  function toNumber(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(String(v).replace(/[^0-9.]/g, ''));
    return isFinite(n) && n > 0 ? n : null;
  }

  function findKey(obj, re) {
    if (!obj || typeof obj !== 'object') return null;
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      if (re.test(keys[i])) return keys[i];
    }
    return null;
  }

  // Depth-limited search for the first array whose items satisfy test().
  function findArray(obj, test, depth) {
    if (depth < 0 || !obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj)) {
      if (obj.length && typeof obj[0] === 'object' && test(obj[0])) return obj;
      for (var i = 0; i < Math.min(obj.length, 5); i++) {
        var r = findArray(obj[i], test, depth - 1);
        if (r) return r;
      }
      return null;
    }
    var keys = Object.keys(obj);
    for (var k = 0; k < keys.length; k++) {
      var v = obj[keys[k]];
      if (v && typeof v === 'object') {
        var found = findArray(v, test, depth - 1);
        if (found) return found;
      }
    }
    return null;
  }

  function findValue(obj, re, depth) {
    if (depth < 0 || !obj || typeof obj !== 'object') return undefined;
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (re.test(keys[i]) && (typeof v === 'number' || typeof v === 'string')) return v;
    }
    for (var j = 0; j < keys.length; j++) {
      var c = obj[keys[j]];
      if (c && typeof c === 'object' && !Array.isArray(c)) {
        var r = findValue(c, re, depth - 1);
        if (r !== undefined) return r;
      }
    }
    return undefined;
  }

  var STATUS_KEY = /^(availablityStatus|availabilityStatus|avlStatus|status)$/i;

  function parseAvailability(json, iso) {
    if (!json || typeof json !== 'object') {
      return { status: 'ERROR', raw: 'Empty or non-JSON response', fare: null };
    }
    var list = Array.isArray(json.avlDayList) ? json.avlDayList : findArray(json, function (o) {
      return !!findKey(o, STATUS_KEY);
    }, 4);
    if (!list || !list.length) {
      var msg = json.errorMessage || json.error || json.message || 'No availability in response';
      return { status: 'ERROR', raw: String(msg), fare: null };
    }
    var dateKey = findKey(list[0], /date/i);
    var entry = null;
    var dateMismatch = false;
    if (dateKey) {
      for (var i = 0; i < list.length; i++) {
        if (normaliseDate(list[i][dateKey]) === iso) { entry = list[i]; break; }
      }
    }
    if (!entry) {
      entry = list[0];
      dateMismatch = !!dateKey;
    }
    var raw = String(entry[findKey(entry, STATUS_KEY)] || '');
    var fare = toNumber(json.totalFare !== undefined ? json.totalFare
      : findValue(json, /^(totalFare|totalCollectibleAmount|totalAmount)$/i, 3));
    var status = dateMismatch ? 'UNKNOWN' : classifyStatus(raw);
    return { status: status, raw: dateMismatch ? raw + ' (other date)' : raw, fare: fare };
  }

  function parseSchedule(json) {
    var list = Array.isArray(json && json.stationList) ? json.stationList : findArray(json, function (o) {
      return !!findKey(o, /^(stationCode|stnCode|stationcode)$/i);
    }, 4);
    if (!list || !list.length) throw new Error('Route not found in response');
    var codeKey = findKey(list[0], /^(stationCode|stnCode|stationcode)$/i);
    var nameKey = findKey(list[0], /^(stationName|stnName)$/i);
    var dayKey = findKey(list[0], /^(dayCount|day|dayNo)$/i);
    var depKey = findKey(list[0], /^(departureTime|depTime|departure)$/i);
    var arrKey = findKey(list[0], /^(arrivalTime|arrTime|arrival)$/i);
    var stops = list.map(function (s) {
      return {
        code: String(s[codeKey] || '').toUpperCase().trim(),
        name: nameKey ? String(s[nameKey] || '') : '',
        day: dayKey && +s[dayKey] > 0 ? +s[dayKey] : 1,
        dep: depKey ? String(s[depKey] || '') : '',
        arr: arrKey ? String(s[arrKey] || '') : ''
      };
    }).filter(function (s) { return !!s.code; });
    return { trainName: (json && (json.trainName || json.trainname)) || '', stops: stops };
  }

  // "ADI, ANND, BRC, ST+1, BCT+1"  (+n = boarding is n days after the first stop)
  function parseManualStops(text) {
    var parts = String(text || '').toUpperCase().split(/[\s,;>]+/).filter(Boolean);
    var stops = parts.map(function (p) {
      var m = /^([A-Z]{1,6})(?:\+(\d))?$/.exec(p);
      if (!m) throw new Error('Could not read stop "' + p + '". Use codes like ADI, BRC, ST+1');
      return { code: m[1], name: '', day: 1 + (m[2] ? +m[2] : 0), dep: '', arr: '' };
    });
    if (stops.length < 2) throw new Error('Enter at least two stops');
    return stops;
  }

  /* ---------------- request templates ---------------- */

  var AVL_URL_RE = /avlFarenquiry\/(\d{4,5})\/(\d{8})\/([A-Z]{1,6})\/([A-Z]{1,6})\/(\w{1,3})\/(\w{1,3})/i;

  // Pull train/date/from/to/class/quota out of a captured availability request.
  // Returns null unless train, from and to are all present.
  function extractTemplateVals(url, body) {
    var v = {};
    var o = null;
    if (typeof body === 'string' && body.trim().charAt(0) === '{') {
      try { o = JSON.parse(body); } catch (e) { o = null; }
    }
    if (o && typeof o === 'object') {
      v.train = o.trainNumber || o.trainNo || undefined;
      v.from = o.fromStnCode || o.srcStn || o.fromStation || undefined;
      v.to = o.toStnCode || o.destStn || o.toStation || undefined;
      v.date = o.journeyDate || o.jrnyDate || undefined;
      v.cls = o.classCode || o.jrnyClass || undefined;
      v.quota = o.quotaCode || o.quota || undefined;
    }
    var m = AVL_URL_RE.exec(String(url || ''));
    if (m) {
      v.train = v.train || m[1];
      v.date = v.date || m[2];
      v.from = v.from || m[3];
      v.to = v.to || m[4];
      v.cls = v.cls || m[5];
      v.quota = v.quota || m[6];
    }
    if (!v.train || !v.from || !v.to) return null;
    Object.keys(v).forEach(function (k) {
      if (v[k] === undefined || v[k] === null || v[k] === '') delete v[k];
      else v[k] = String(v[k]);
    });
    return v;
  }

  function setIfPresent(o, keys, value) {
    keys.forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(o, k)) o[k] = value;
    });
  }

  // p = { train, from, to, iso, cls, quota, loggedIn }
  function buildAvlRequest(tpl, p, origin) {
    if (tpl && tpl.url && tpl.vals) {
      var vals = tpl.vals;
      var u = new URL(tpl.url, origin);
      u.pathname = u.pathname.split('/').map(function (seg) {
        if (vals.train && seg === vals.train) return p.train;
        if (vals.date && seg === vals.date) return formatLike(vals.date, p.iso);
        if (vals.from && seg === vals.from) return p.from;
        if (vals.to && seg === vals.to) return p.to;
        if (vals.cls && seg === vals.cls) return p.cls;
        if (vals.quota && seg === vals.quota) return p.quota;
        return seg;
      }).join('/');
      var body = tpl.body;
      if (typeof body === 'string' && body.trim().charAt(0) === '{') {
        try {
          var o = JSON.parse(body);
          setIfPresent(o, ['trainNumber', 'trainNo'], p.train);
          setIfPresent(o, ['fromStnCode', 'srcStn', 'fromStation'], p.from);
          setIfPresent(o, ['toStnCode', 'destStn', 'toStation'], p.to);
          setIfPresent(o, ['classCode', 'jrnyClass'], p.cls);
          setIfPresent(o, ['quotaCode', 'quota'], p.quota);
          ['journeyDate', 'jrnyDate'].forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(o, k)) o[k] = formatLike(o[k], p.iso);
          });
          body = JSON.stringify(o);
        } catch (e) { /* keep original body */ }
      }
      return { url: u.toString(), method: tpl.method || 'POST', body: body == null ? null : body };
    }
    var d = toCompact(p.iso);
    return {
      url: origin + '/eticketing/protected/mapps1/avlFarenquiry/' +
        [p.train, d, p.from, p.to, p.cls, p.quota, 'N'].map(encodeURIComponent).join('/'),
      method: 'POST',
      body: JSON.stringify({
        paymentFlag: 'N',
        concessionBooking: false,
        ftBooking: false,
        loyaltyRedemptionBooking: false,
        ticketType: 'E',
        quotaCode: p.quota,
        moreThanOneDay: true,
        trainNumber: p.train,
        fromStnCode: p.from,
        toStnCode: p.to,
        isLogedinReq: !!p.loggedIn,
        journeyDate: d,
        classCode: p.cls
      })
    };
  }

  /* ---------------- split search ---------------- */

  function legKey(i, j) {
    return i + '>' + j;
  }

  function makeOption(legs) {
    var haveAllFares = legs.every(function (l) { return l.fare !== null && l.fare !== undefined; });
    return {
      legs: legs,
      changes: legs.length - 1,
      hasRAC: legs.some(function (l) { return l.status === 'RAC'; }),
      totalFare: haveAllFares ? legs.reduce(function (s, l) { return s + l.fare; }, 0) : null
    };
  }

  function rankOptions(list) {
    return list.slice().sort(function (a, b) {
      if (a.legs.length !== b.legs.length) return a.legs.length - b.legs.length;
      if (a.hasRAC !== b.hasRAC) return a.hasRAC ? 1 : -1;
      var fa = a.totalFare === null ? Infinity : a.totalFare;
      var fb = b.totalFare === null ? Infinity : b.totalFare;
      if (fa !== fb) return fa - fb;
      // prefer the seat change closer to the middle of the journey
      return a.legs[0].j - b.legs[0].j;
    });
  }

  /*
   * opts: {
   *   stops: [{code,name,day}], fromIdx, toIdx, baseDate ('YYYY-MM-DD', boarding date at fromIdx),
   *   check: async (fromCode, toCode, isoDate) => {status, raw, fare},
   *   maxLegs (1-3), allowRAC, maxCalls, maxThreeLegOptions, onProgress, shouldStop
   * }
   */
  async function findSplits(opts) {
    var stops = opts.stops;
    var fromIdx = opts.fromIdx;
    var toIdx = opts.toIdx;
    var maxLegs = Math.max(1, Math.min(3, opts.maxLegs || 3));
    var allowRAC = !!opts.allowRAC;
    var maxCalls = opts.maxCalls || 40;
    var maxThree = opts.maxThreeLegOptions || 5;
    var onProgress = opts.onProgress || function () {};
    var shouldStop = opts.shouldStop || function () { return false; };
    parseISODate(opts.baseDate);
    if (!(fromIdx >= 0 && toIdx > fromIdx && toIdx < stops.length)) {
      throw new Error('The From station must come before the To station on this train');
    }

    var cache = new Map();
    var calls = 0;
    var errors = 0;
    var budgetHit = false;
    var stopped = false;
    var baseDay = stops[fromIdx].day || 1;

    function dateFor(i) {
      return addDays(opts.baseDate, (stops[i].day || 1) - baseDay);
    }

    async function leg(i, j) {
      var key = legKey(i, j);
      if (cache.has(key)) return cache.get(key);
      if (shouldStop()) { stopped = true; return null; }
      if (calls >= maxCalls) { budgetHit = true; return null; }
      calls++;
      var date = dateFor(i);
      var r;
      try {
        r = await opts.check(stops[i].code, stops[j].code, date);
      } catch (e) {
        r = { status: 'ERROR', raw: String((e && e.message) || e), fare: null };
      }
      r = r || { status: 'ERROR', raw: 'No result', fare: null };
      var out = {
        i: i,
        j: j,
        from: stops[i].code,
        to: stops[j].code,
        fromName: stops[i].name || '',
        toName: stops[j].name || '',
        dep: stops[i].dep || '',
        arr: stops[j].arr || '',
        date: date,
        status: r.status,
        raw: r.raw || '',
        fare: r.fare === undefined ? null : r.fare
      };
      out.ok = isOk(out.status, allowRAC);
      cache.set(key, out);
      if (out.status === 'ERROR') errors++;
      onProgress({ calls: calls, maxCalls: maxCalls, leg: out });
      if (errors === calls && calls >= 3) {
        var err = new Error('IRCTC is not answering the checks: ' + out.raw);
        err.code = 'ALL_ERRORS';
        throw err;
      }
      return out;
    }

    var options = [];
    var direct = await leg(fromIdx, toIdx);
    if (direct && direct.ok) options.push(makeOption([direct]));

    var mids = [];
    for (var x = fromIdx + 1; x < toIdx; x++) mids.push(x);

    // Two tickets: A -> X and X -> B. Check X near the middle first so a
    // small budget still finds balanced splits.
    if (maxLegs >= 2 && direct && !direct.ok && !stopped) {
      var middle = (fromIdx + toIdx) / 2;
      var ordered = mids.slice().sort(function (a, b) {
        return Math.abs(a - middle) - Math.abs(b - middle) || a - b;
      });
      for (var k = 0; k < ordered.length; k++) {
        var xi = ordered[k];
        var a = await leg(fromIdx, xi);
        if (!a) break;
        if (!a.ok) continue;
        var b = await leg(xi, toIdx);
        if (!b) break;
        if (b.ok) options.push(makeOption([a, b]));
      }
    }

    // Three tickets, only when nothing shorter was found.
    if (maxLegs >= 3 && options.length === 0 && !stopped && !budgetHit) {
      var fwdOk = mids.filter(function (m) {
        var c = cache.get(legKey(fromIdx, m));
        return c && c.ok;
      });
      if (fwdOk.length) {
        var minX = Math.min.apply(null, fwdOk);
        var backOk = [];
        for (var y = minX + 1; y < toIdx; y++) {
          var bk = await leg(y, toIdx);
          if (!bk) break;
          if (bk.ok) backOk.push(y);
        }
        var pairs = [];
        fwdOk.forEach(function (px) {
          backOk.forEach(function (py) {
            if (py > px) pairs.push([px, py]);
          });
        });
        // shortest middle ticket first (most likely to be free)
        pairs.sort(function (p, q) { return (p[1] - p[0]) - (q[1] - q[0]) || q[0] - p[0]; });
        var found = 0;
        for (var t = 0; t < pairs.length && found < maxThree; t++) {
          var mid = await leg(pairs[t][0], pairs[t][1]);
          if (!mid) break;
          if (mid.ok) {
            options.push(makeOption([cache.get(legKey(fromIdx, pairs[t][0])), mid, cache.get(legKey(pairs[t][1], toIdx))]));
            found++;
          }
        }
      }
    }

    return {
      options: rankOptions(options),
      direct: direct,
      calls: calls,
      budgetHit: budgetHit,
      stopped: stopped,
      checked: Array.from(cache.values())
    };
  }

  return {
    addDays: addDays,
    toCompact: toCompact,
    toDMY: toDMY,
    formatLike: formatLike,
    normaliseDate: normaliseDate,
    classifyStatus: classifyStatus,
    isOk: isOk,
    parseAvailability: parseAvailability,
    parseSchedule: parseSchedule,
    parseManualStops: parseManualStops,
    extractTemplateVals: extractTemplateVals,
    buildAvlRequest: buildAvlRequest,
    findSplits: findSplits,
    rankOptions: rankOptions
  };
});
