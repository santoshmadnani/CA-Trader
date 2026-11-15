/*
 * IRCTC Split Finder - panel UI and search orchestration (extension world).
 */
(function () {
  'use strict';
  if (window.__splitFinderUi) return;
  window.__splitFinderUi = true;

  var Core = self.SplitFinderCore;

  /* ---------------- bridge to page world ---------------- */
  var seq = 0;
  var pending = new Map();
  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__sf !== 'res') return;
    var cb = pending.get(d.id);
    if (cb) {
      pending.delete(d.id);
      cb(d.result);
    }
  });

  function rpc(type, p, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'sf' + (++seq) + '_' + Math.random().toString(36).slice(2);
      var timer = setTimeout(function () {
        pending.delete(id);
        resolve({ ok: false, status: 0, error: 'Timed out waiting for IRCTC' });
      }, timeoutMs || 30000);
      pending.set(id, function (r) {
        clearTimeout(timer);
        resolve(r || { ok: false, status: 0, error: 'No reply' });
      });
      window.postMessage({ __sf: 'req', id: id, type: type, p: p || {} }, location.origin);
    });
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  /* ---------------- storage ---------------- */
  function load(cb) {
    try {
      chrome.storage.local.get('sfForm', function (v) { cb((v && v.sfForm) || {}); });
    } catch (e) { cb({}); }
  }
  function save(v) {
    try { chrome.storage.local.set({ sfForm: v }); } catch (e) { /* ignore */ }
  }

  /* ---------------- UI ---------------- */
  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box;font-family:Segoe UI,Arial,sans-serif}',
    '.fab{position:fixed;right:18px;bottom:18px;z-index:2147483646;background:#213d77;color:#fff;border:0;border-radius:22px;padding:10px 16px;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)}',
    '.panel{position:fixed;right:18px;bottom:66px;z-index:2147483647;width:400px;max-height:80vh;overflow:auto;background:#fff;color:#1d2433;border-radius:12px;box-shadow:0 10px 34px rgba(0,0,0,.3);font-size:13px;display:none}',
    '.panel.open{display:block}',
    '.hd{background:#213d77;color:#fff;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;border-radius:12px 12px 0 0;position:sticky;top:0}',
    '.hd b{font-size:14px}.x{background:none;border:0;color:#fff;font-size:18px;cursor:pointer}',
    '.bd{padding:12px 14px}',
    '.row{display:flex;gap:8px;margin-bottom:8px}.row>label{flex:1}',
    'label{display:block;font-size:11px;color:#5b6478;font-weight:600}',
    'input,select,textarea{width:100%;margin-top:3px;padding:6px 7px;border:1px solid #c9cfdb;border-radius:6px;font-size:13px;color:#1d2433;background:#fff}',
    'textarea{height:46px;resize:vertical}',
    '.chk{display:flex;align-items:center;gap:6px;font-size:12px;color:#1d2433;font-weight:400}.chk input{width:auto;margin:0}',
    'details.adv{margin:4px 0 10px}details.adv summary{cursor:pointer;font-size:12px;color:#213d77}',
    '.btns{display:flex;gap:8px}',
    '.go{flex:1;background:#fb792b;color:#fff;border:0;border-radius:6px;padding:9px;font-weight:700;cursor:pointer;font-size:13px}',
    '.go:disabled{opacity:.5;cursor:default}',
    '.stop{background:#eef1f6;color:#1d2433;border:0;border-radius:6px;padding:9px 14px;cursor:pointer}',
    '.st{margin:10px 0 6px;font-size:12px;color:#334}.st.err{color:#b3261e}.st.warn{color:#8a5a00}.st.ok{color:#1b7a3a}',
    '.note{font-size:11px;color:#8a5a00;background:#fff6e5;border-radius:6px;padding:6px 8px;margin-top:6px}',
    '.opt{border:1px solid #d9dee8;border-radius:8px;padding:8px 10px;margin-top:8px}',
    '.opt h4{margin:0 0 6px;font-size:13px;display:flex;justify-content:space-between}',
    '.leg{display:flex;justify-content:space-between;gap:6px;padding:3px 0;border-top:1px dashed #e3e7ef;font-size:12px}',
    '.leg:first-of-type{border-top:0}',
    '.cnf{color:#1b7a3a;font-weight:600}.rac{color:#8a5a00;font-weight:600}.no{color:#b3261e}',
    '.copy{background:none;border:1px solid #c9cfdb;border-radius:5px;font-size:11px;padding:2px 6px;cursor:pointer}',
    'details.log{margin-top:10px;font-size:11px}details.log div{padding:1px 0;color:#445}',
    '.tip{font-size:11px;color:#5b6478;margin-top:8px;line-height:1.4}'
  ].join('\n');

  var HTML = [
    '<button class="fab" part="fab">Split Finder</button>',
    '<div class="panel">',
    ' <div class="hd"><b>Split Finder - confirmed part journeys</b><button class="x" title="Close">&times;</button></div>',
    ' <div class="bd">',
    '  <div class="row"><label>Train no.<input name="train" maxlength="5" placeholder="12901"></label>',
    '   <label>Journey date<input name="date" type="date"></label></div>',
    '  <div class="row"><label>From (code)<input name="from" maxlength="6" placeholder="ADI"></label>',
    '   <label>To (code)<input name="to" maxlength="6" placeholder="BCT"></label></div>',
    '  <div class="row"><label>Class<select name="cls">',
    '    <option>SL</option><option selected>3A</option><option>3E</option><option>2A</option><option>1A</option><option>CC</option><option>EC</option><option>2S</option>',
    '   </select></label>',
    '   <label>Quota<select name="quota"><option value="GN">General</option><option value="TQ">Tatkal</option><option value="PT">Premium Tatkal</option><option value="LD">Ladies</option><option value="SS">Senior citizen</option></select></label>',
    '   <label>Max tickets<select name="maxLegs"><option value="2">2</option><option value="3" selected>3</option></select></label></div>',
    '  <label class="chk"><input type="checkbox" name="allowRAC"> Accept RAC as OK</label>',
    '  <details class="adv"><summary>Advanced</summary>',
    '   <div class="row" style="margin-top:6px"><label>Max checks<input name="maxCalls" type="number" min="5" max="120" value="40"></label>',
    '    <label>Gap between checks (ms)<input name="delay" type="number" min="0" max="10000" value="1500"></label></div>',
    '   <label>Route stops (only if route will not load)<textarea name="stops" placeholder="ADI, ND, ANND, BRC, ST+1, BCT+1"></textarea></label>',
    '  </details>',
    '  <div class="btns"><button class="go">Find confirmed split</button><button class="stop" disabled>Stop</button></div>',
    '  <div class="st"></div>',
    '  <div class="notes"></div>',
    '  <div class="results"></div>',
    '  <details class="log"><summary>All checks (0)</summary><div class="lines"></div></details>',
    '  <div class="tip">Tip: do one normal search on IRCTC in this tab first, so Split Finder can use your session. Each leg is a separate ticket (separate PNR).</div>',
    ' </div>',
    '</div>'
  ].join('');

  var host = document.createElement('div');
  host.id = 'split-finder-root';
  var shadow = host.attachShadow({ mode: 'open' });
  var style = document.createElement('style');
  style.textContent = CSS;
  shadow.appendChild(style);
  var wrap = document.createElement('div');
  wrap.innerHTML = HTML;
  shadow.appendChild(wrap);

  function mount() {
    if (!document.body) return setTimeout(mount, 200);
    if (!host.isConnected) document.body.appendChild(host);
  }
  mount();
  // IRCTC is a single-page app that can replace the body; stay attached.
  setInterval(function () { if (!host.isConnected && document.body) document.body.appendChild(host); }, 2000);

  function $(sel) { return shadow.querySelector(sel); }
  function field(name) { return shadow.querySelector('[name="' + name + '"]'); }

  var panel = $('.panel');
  $('.fab').addEventListener('click', function () { panel.classList.toggle('open'); });
  $('.x').addEventListener('click', function () { panel.classList.remove('open'); });

  var FIELDS = ['train', 'date', 'from', 'to', 'cls', 'quota', 'maxLegs', 'allowRAC', 'maxCalls', 'delay', 'stops'];

  load(function (v) {
    FIELDS.forEach(function (k) {
      if (v[k] === undefined) return;
      var el = field(k);
      if (el.type === 'checkbox') el.checked = !!v[k];
      else el.value = v[k];
    });
    if (!field('date').value) {
      var t = new Date(Date.now() + 86400000);
      field('date').value = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    }
  });

  // stop IRCTC's own keyboard handlers from eating our typing
  ['keydown', 'keyup', 'keypress'].forEach(function (evName) {
    wrap.addEventListener(evName, function (e) { e.stopPropagation(); });
  });

  function readForm() {
    var v = {};
    FIELDS.forEach(function (k) {
      var el = field(k);
      v[k] = el.type === 'checkbox' ? el.checked : String(el.value || '').trim();
    });
    v.train = v.train.replace(/\D/g, '');
    v.from = v.from.toUpperCase();
    v.to = v.to.toUpperCase();
    v.maxLegs = +v.maxLegs || 3;
    v.maxCalls = Math.max(5, Math.min(120, +v.maxCalls || 40));
    v.delay = Math.max(0, Math.min(10000, v.delay === '' ? 1500 : +v.delay));
    return v;
  }

  function validate(v) {
    if (!/^\d{5}$/.test(v.train)) return 'Enter a 5-digit train number';
    if (!/^[A-Z]{1,6}$/.test(v.from)) return 'Enter the From station code (e.g. ADI)';
    if (!/^[A-Z]{1,6}$/.test(v.to)) return 'Enter the To station code (e.g. BCT)';
    if (v.from === v.to) return 'From and To must be different';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v.date)) return 'Pick the journey date';
    return '';
  }

  function setStatus(text, kind) {
    var el = $('.st');
    el.textContent = text;
    el.className = 'st' + (kind ? ' ' + kind : '');
  }

  function addNote(text) {
    var n = document.createElement('div');
    n.className = 'note';
    n.textContent = text;
    $('.notes').appendChild(n);
  }

  var logCount = 0;
  function addLog(leg) {
    logCount++;
    var line = document.createElement('div');
    line.textContent = leg.from + ' > ' + leg.to + '  ' + prettyDate(leg.date) + '  ' + (leg.raw || leg.status) +
      (leg.fare ? '  Rs ' + leg.fare : '');
    $('.lines').appendChild(line);
    $('details.log summary').textContent = 'All checks (' + logCount + ')';
  }

  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function prettyDate(iso) {
    var p = iso.split('-');
    var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
    return DAYS[d.getUTCDay()] + ' ' + (+p[2]) + ' ' + MONTHS[+p[1] - 1];
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function stationLabel(code, name) {
    return name ? code + ' (' + name + ')' : code;
  }

  function optionText(opt, train, cls, quota) {
    var lines = ['Train ' + train + ' | ' + cls + ' | ' + quota];
    opt.legs.forEach(function (l, i) {
      lines.push((i + 1) + '. ' + l.from + ' -> ' + l.to + ' on ' + prettyDate(l.date) + ' : ' + l.raw +
        (l.fare ? ' (Rs ' + l.fare + ')' : ''));
    });
    if (opt.totalFare) lines.push('Total: Rs ' + opt.totalFare);
    return lines.join('\n');
  }

  function renderResults(out, f) {
    var box = $('.results');
    box.innerHTML = '';
    if (!out.options.length) {
      var why = out.stopped ? 'Stopped.' : out.budgetHit ? 'Reached the limit of ' + out.calls + ' checks.' : 'Checked all part journeys.';
      setStatus('No fully confirmed combination found. ' + why, 'warn');
      if (out.budgetHit) addNote('Raise "Max checks" under Advanced to search further, or turn on "Accept RAC".');
      return;
    }
    setStatus(out.options.length + ' confirmed option' + (out.options.length > 1 ? 's' : '') + ' found in ' + out.calls + ' checks.', 'ok');
    out.options.slice(0, 8).forEach(function (opt, idx) {
      var card = el('div', 'opt');
      var h = el('h4');
      var title = opt.legs.length === 1 ? 'Direct ticket' :
        opt.legs.length + ' tickets - change seat at ' + opt.legs.slice(1).map(function (l) { return l.from; }).join(', ');
      h.appendChild(el('span', '', (idx + 1) + '. ' + title));
      var copy = el('button', 'copy', 'Copy');
      copy.addEventListener('click', function () {
        var txt = optionText(opt, f.train, f.cls, f.quota);
        try {
          navigator.clipboard.writeText(txt).then(function () { copy.textContent = 'Copied'; }, function () { copy.textContent = 'Copy failed'; });
        } catch (e) { copy.textContent = 'Copy failed'; }
      });
      h.appendChild(copy);
      card.appendChild(h);
      opt.legs.forEach(function (l) {
        var row = el('div', 'leg');
        row.appendChild(el('span', '', stationLabel(l.from, l.fromName) + ' > ' + stationLabel(l.to, l.toName) + ' | ' + prettyDate(l.date)));
        var cls = l.status === 'CNF' ? 'cnf' : l.status === 'RAC' ? 'rac' : 'no';
        row.appendChild(el('span', cls, l.raw + (l.fare ? ' | Rs ' + l.fare : '')));
        card.appendChild(row);
      });
      if (opt.totalFare) card.appendChild(el('div', 'leg', 'Total fare: Rs ' + opt.totalFare));
      box.appendChild(card);
    });
  }

  /* ---------------- search ---------------- */
  var running = false;
  var stopFlag = false;
  var goBtn = $('.go');
  var stopBtn = $('.stop');
  stopBtn.addEventListener('click', function () { stopFlag = true; setStatus('Stopping after the current check...'); });
  goBtn.addEventListener('click', function () { run(); });

  async function run() {
    if (running) return;
    var f = readForm();
    var problem = validate(f);
    if (problem) { setStatus(problem, 'err'); return; }
    save(f);
    running = true;
    stopFlag = false;
    goBtn.disabled = true;
    stopBtn.disabled = false;
    $('.results').innerHTML = '';
    $('.notes').innerHTML = '';
    $('.lines').innerHTML = '';
    logCount = 0;
    $('details.log summary').textContent = 'All checks (0)';
    try {
      var st = await rpc('status', {}, 5000);
      if (!st.ok) throw new Error('Split Finder could not talk to the IRCTC page. Reload the page and try again.');
      if (!st.hasHeaders) addNote('No IRCTC session seen yet. If checks fail, do one normal train search on IRCTC in this tab and try again.');

      var stops;
      if (f.stops) {
        stops = Core.parseManualStops(f.stops);
      } else {
        setStatus('Loading the route of train ' + f.train + '...');
        var r = await rpc('schedule', { train: f.train });
        if (!r.ok || !r.json) {
          throw new Error('Could not load the route of train ' + f.train + ' (' + (r.error || 'HTTP ' + r.status) +
            '). Enter the stops under Advanced > Route stops.');
        }
        stops = Core.parseSchedule(r.json).stops;
      }
      var fromIdx = stops.findIndex(function (s) { return s.code === f.from; });
      var toIdx = stops.findIndex(function (s) { return s.code === f.to; });
      if (fromIdx < 0) throw new Error(f.from + ' is not a stop of train ' + f.train);
      if (toIdx < 0) throw new Error(f.to + ' is not a stop of train ' + f.train);
      if (toIdx <= fromIdx) throw new Error('Train ' + f.train + ' reaches ' + f.to + ' before ' + f.from + '. Swap From and To.');

      setStatus('Checking ' + f.from + ' > ' + f.to + ' (' + (toIdx - fromIdx - 1) + ' stops in between)...');
      var first = true;
      var check = async function (from, to, iso) {
        if (!first) await sleep(f.delay + Math.random() * Math.min(700, f.delay / 2));
        first = false;
        var res = await rpc('avl', { train: f.train, from: from, to: to, iso: iso, cls: f.cls, quota: f.quota });
        if (!res.ok && !(res.json && res.json.avlDayList)) {
          return { status: 'ERROR', raw: (res.json && res.json.errorMessage) || res.error || 'HTTP ' + res.status, fare: null };
        }
        return Core.parseAvailability(res.json, iso);
      };

      var out = await Core.findSplits({
        stops: stops,
        fromIdx: fromIdx,
        toIdx: toIdx,
        baseDate: f.date,
        check: check,
        maxLegs: f.maxLegs,
        allowRAC: f.allowRAC,
        maxCalls: f.maxCalls,
        shouldStop: function () { return stopFlag; },
        onProgress: function (pr) {
          addLog(pr.leg);
          setStatus('Checked ' + pr.calls + ' (max ' + pr.maxCalls + ')...');
        }
      });
      renderResults(out, f);
    } catch (e) {
      setStatus(String((e && e.message) || e), 'err');
    } finally {
      running = false;
      goBtn.disabled = false;
      stopBtn.disabled = true;
    }
  }
})();
