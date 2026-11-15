/*
 * IRCTC Split Finder - page bridge (runs in the IRCTC page's own world).
 * Watches IRCTC's own API calls to learn the session headers and the
 * availability request format, then makes the same kind of request for
 * each part journey when the panel asks.
 */
(function () {
  'use strict';
  if (window.__splitFinderPage) return;
  window.__splitFinderPage = true;

  var Core = window.SplitFinderCore;
  var STATIC_RE = /\.(js|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|map|json)$/i;
  var SKIP = {
    'content-length': 1, host: 1, cookie: 1, 'content-type': 1, 'accept-encoding': 1,
    connection: 1, origin: 1, referer: 1, 'user-agent': 1, accept: 1, 'accept-language': 1
  };

  var sess = { headers: {}, csrfName: null, avlTpl: null, schedTpl: null, apiCalls: 0 };
  var origFetch = window.fetch.bind(window);

  function sameOriginApi(url) {
    try {
      var u = new URL(url, location.href);
      return u.origin === location.origin && !STATIC_RE.test(u.pathname);
    } catch (e) {
      return false;
    }
  }

  function headersToObject(src) {
    var h = {};
    if (!src) return h;
    if (Array.isArray(src)) {
      src.forEach(function (pair) { h[pair[0]] = pair[1]; });
    } else if (typeof src.forEach === 'function') {
      src.forEach(function (v, k) { h[k] = v; });
    } else if (typeof src === 'object') {
      Object.keys(src).forEach(function (k) { h[k] = src[k]; });
    }
    return h;
  }

  function noteRequest(method, url, headers, body) {
    if (!sameOriginApi(url)) return;
    var keys = Object.keys(headers);
    var custom = 0;
    keys.forEach(function (k) {
      var lk = k.toLowerCase();
      if (SKIP[lk]) return;
      custom++;
      sess.headers[lk] = String(headers[k]);
      if (lk.indexOf('csrf') !== -1) sess.csrfName = lk;
    });
    if (custom) sess.apiCalls++;
    var abs = new URL(url, location.href).toString();
    if (/trnscheduleenquiry/i.test(abs)) {
      var m = /trnscheduleenquiry\/(\d{4,5})/i.exec(abs);
      if (m) sess.schedTpl = { url: abs, train: m[1] };
      return;
    }
    var textBody = typeof body === 'string' ? body : null;
    var vals = Core.extractTemplateVals(abs, textBody);
    if (vals) {
      sess.avlTpl = { url: abs, method: String(method || 'POST').toUpperCase(), body: textBody, vals: vals };
    }
  }

  function noteResponse(getHeader) {
    try {
      var t = getHeader('csrf-token');
      if (t) sess.headers[sess.csrfName || 'spa-csrf-token'] = t;
    } catch (e) { /* ignore */ }
  }

  /* ---- watch fetch ---- */
  window.fetch = function (input, init) {
    var watch = false;
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      var method = (init && init.method) || (input && input.method) || 'GET';
      var headers = headersToObject((init && init.headers) || (input && input.headers));
      noteRequest(method, url, headers, init && init.body);
      watch = sameOriginApi(url);
    } catch (e) { /* never break the site */ }
    var p = origFetch(input, init);
    if (watch) {
      p.then(function (r) { noteResponse(function (n) { return r.headers.get(n); }); }, function () {});
    }
    return p;
  };

  /* ---- watch XMLHttpRequest (IRCTC's Angular app uses this) ---- */
  var XP = XMLHttpRequest.prototype;
  var xOpen = XP.open;
  var xSend = XP.send;
  var xSet = XP.setRequestHeader;
  XP.open = function (method, url) {
    this.__sf = { m: method, u: String(url), h: {} };
    return xOpen.apply(this, arguments);
  };
  XP.setRequestHeader = function (k, v) {
    if (this.__sf) this.__sf.h[k] = v;
    return xSet.apply(this, arguments);
  };
  XP.send = function (body) {
    var sf = this.__sf;
    var xhr = this;
    if (sf) {
      try {
        noteRequest(sf.m, sf.u, sf.h, body);
        if (sameOriginApi(sf.u)) {
          xhr.addEventListener('load', function () {
            noteResponse(function (n) { return xhr.getResponseHeader(n); });
          });
        }
      } catch (e) { /* never break the site */ }
    }
    return xSend.apply(this, arguments);
  };

  /* ---- requests made for the panel ---- */
  async function doRequest(req) {
    var headers = {};
    Object.keys(sess.headers).forEach(function (k) { headers[k] = sess.headers[k]; });
    headers.accept = 'application/json, text/plain, */*';
    if (req.body !== null && req.body !== undefined) headers['content-type'] = 'application/json; charset=UTF-8';
    var resp = await origFetch(req.url, {
      method: req.method,
      headers: headers,
      body: req.body === null || req.body === undefined ? undefined : req.body,
      credentials: 'include'
    });
    noteResponse(function (n) { return resp.headers.get(n); });
    var text = await resp.text();
    var json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return {
      ok: resp.ok,
      status: resp.status,
      json: json,
      error: resp.ok ? undefined : (json && (json.errorMessage || json.message)) || ('HTTP ' + resp.status)
    };
  }

  function scheduleUrl(train) {
    var t = sess.schedTpl;
    if (t && t.train) {
      return t.url.replace(new RegExp('/' + t.train + '(?=$|[/?#])'), '/' + encodeURIComponent(train));
    }
    return location.origin + '/eticketing/protected/mapps1/trnscheduleenquiry/' + encodeURIComponent(train);
  }

  window.addEventListener('message', async function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__sf !== 'req') return;
    var result;
    try {
      if (d.type === 'status') {
        result = {
          ok: true,
          hasHeaders: Object.keys(sess.headers).length > 0,
          loggedIn: !!sess.headers.authorization,
          learned: !!sess.avlTpl
        };
      } else if (d.type === 'schedule') {
        result = await doRequest({ url: scheduleUrl(d.p.train), method: 'GET', body: null });
      } else if (d.type === 'avl') {
        var p = {
          train: d.p.train, from: d.p.from, to: d.p.to, iso: d.p.iso,
          cls: d.p.cls, quota: d.p.quota, loggedIn: !!sess.headers.authorization
        };
        result = await doRequest(Core.buildAvlRequest(sess.avlTpl, p, location.origin));
      } else {
        result = { ok: false, status: 0, error: 'Unknown request' };
      }
    } catch (e) {
      result = { ok: false, status: 0, error: String((e && e.message) || e) };
    }
    window.postMessage({ __sf: 'res', id: d.id, result: result }, location.origin);
  });
})();
