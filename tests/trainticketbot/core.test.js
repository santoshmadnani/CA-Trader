'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../../trainticketbot/extension/src/core.js');

const STOPS = [
  { code: 'ADI', name: 'Ahmedabad', day: 1 },
  { code: 'ND', name: 'Nadiad', day: 1 },
  { code: 'ANND', name: 'Anand', day: 1 },
  { code: 'BRC', name: 'Vadodara', day: 1 },
  { code: 'ST', name: 'Surat', day: 2 },
  { code: 'BVI', name: 'Borivali', day: 2 },
  { code: 'BCT', name: 'Mumbai Central', day: 2 }
];

// Fake IRCTC: rules keyed "FROM>TO" -> status. Everything else is waitlisted.
function fakeCheck(rules, startDate, log) {
  return async (from, to, iso) => {
    log && log.push(from + '>' + to + '@' + iso);
    const s = STOPS.find(x => x.code === from);
    const expected = C.addDays(startDate, s.day - 1);
    if (iso !== expected) return { status: 'ERROR', raw: 'wrong date ' + iso, fare: null };
    const st = rules[from + '>' + to] || 'GNWL20/WL9';
    return { status: C.classifyStatus(st), raw: st, fare: 500 };
  };
}

test('classifyStatus', () => {
  assert.equal(C.classifyStatus('AVAILABLE-0023'), 'CNF');
  assert.equal(C.classifyStatus('CURR_AVBL-0004'), 'CNF');
  assert.equal(C.classifyStatus('AVL 12'), 'CNF');
  assert.equal(C.classifyStatus('RAC 14/RAC 9'), 'RAC');
  assert.equal(C.classifyStatus('GNWL25/WL12'), 'NO');
  assert.equal(C.classifyStatus('RLWL5'), 'NO');
  assert.equal(C.classifyStatus('REGRET/WL'), 'NO');
  assert.equal(C.classifyStatus('NOT AVAILABLE'), 'NO');
  assert.equal(C.classifyStatus('TRAIN DEPARTED'), 'NO');
  assert.equal(C.classifyStatus(''), 'UNKNOWN');
});

test('parseAvailability picks the right date and fare', () => {
  const json = {
    totalFare: '1205',
    avlDayList: [
      { availablityDate: '20-11-2026', availablityStatus: 'GNWL4/WL2' },
      { availablityDate: '21-11-2026', availablityStatus: 'AVAILABLE-0010' }
    ]
  };
  assert.deepEqual(C.parseAvailability(json, '2026-11-21'), { status: 'CNF', raw: 'AVAILABLE-0010', fare: 1205 });
  assert.equal(C.parseAvailability(json, '2026-11-20').status, 'NO');
  assert.equal(C.parseAvailability(json, '2026-11-25').status, 'UNKNOWN');
  assert.equal(C.parseAvailability({ errorMessage: 'Session expired' }, '2026-11-20').status, 'ERROR');
  // generic (different field names) shape
  const alt = { data: { days: [{ date: '2026-11-20', avlStatus: 'RAC 3' }] }, fare: { totalAmount: 800 } };
  assert.deepEqual(C.parseAvailability(alt, '2026-11-20'), { status: 'RAC', raw: 'RAC 3', fare: 800 });
});

test('parseSchedule and manual stops', () => {
  const s = C.parseSchedule({ trainName: 'X', stationList: [
    { stationCode: 'ADI', stationName: 'A', dayCount: '1' },
    { stationCode: 'ST', stationName: 'S', dayCount: '2' }
  ] });
  assert.deepEqual(s.stops.map(x => [x.code, x.day]), [['ADI', 1], ['ST', 2]]);
  const m = C.parseManualStops('adi, brc, st+1 > bct+1');
  assert.deepEqual(m.map(x => [x.code, x.day]), [['ADI', 1], ['BRC', 1], ['ST', 2], ['BCT', 2]]);
  assert.throws(() => C.parseManualStops('ADI'));
});

test('templates: learns from a captured request and rewrites it', () => {
  const url = 'https://www.irctc.co.in/eticketing/protected/mapps1/avlFarenquiry/12901/20261120/ADI/BCT/3A/GN/N';
  const body = JSON.stringify({ trainNumber: '12901', fromStnCode: 'ADI', toStnCode: 'BCT', journeyDate: '20261120', classCode: '3A', quotaCode: 'GN', other: 1 });
  const vals = C.extractTemplateVals(url, body);
  assert.deepEqual(vals, { train: '12901', from: 'ADI', to: 'BCT', date: '20261120', cls: '3A', quota: 'GN' });
  const req = C.buildAvlRequest({ url, method: 'POST', body, vals },
    { train: '12901', from: 'ST', to: 'BCT', iso: '2026-11-21', cls: '3A', quota: 'GN' }, 'https://www.irctc.co.in');
  assert.equal(req.url, 'https://www.irctc.co.in/eticketing/protected/mapps1/avlFarenquiry/12901/20261121/ST/BCT/3A/GN/N');
  const o = JSON.parse(req.body);
  assert.equal(o.fromStnCode, 'ST');
  assert.equal(o.journeyDate, '20261121');
  assert.equal(o.other, 1);
  // a train-list search (no train number) must not be learned as availability
  assert.equal(C.extractTemplateVals('https://x/altAvlEnq/TC', JSON.stringify({ srcStn: 'ADI', destStn: 'BCT' })), null);
  // default request when nothing was learned
  const d = C.buildAvlRequest(null, { train: '12901', from: 'ADI', to: 'BRC', iso: '2026-11-20', cls: 'SL', quota: 'TQ' }, 'https://www.irctc.co.in');
  assert.match(d.url, /avlFarenquiry\/12901\/20261120\/ADI\/BRC\/SL\/TQ\/N$/);
});

test('direct confirmed: no extra checks', async () => {
  const log = [];
  const out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20',
    check: fakeCheck({ 'ADI>BCT': 'AVAILABLE-0001' }, '2026-11-20', log) });
  assert.equal(out.options.length, 1);
  assert.equal(out.options[0].legs.length, 1);
  assert.equal(out.calls, 1);
});

test('two-ticket split with next-day boarding date', async () => {
  const log = [];
  const out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20',
    check: fakeCheck({ 'ADI>ST': 'AVAILABLE-0004', 'ST>BCT': 'AVAILABLE-0010', 'ADI>BRC': 'AVAILABLE-0002' }, '2026-11-20', log) });
  assert.equal(out.options.length, 1);
  const legs = out.options[0].legs;
  assert.deepEqual(legs.map(l => l.from + '>' + l.to + '@' + l.date), ['ADI>ST@2026-11-20', 'ST>BCT@2026-11-21']);
  assert.equal(out.options[0].totalFare, 1000);
  assert.ok(!log.some(x => x.indexOf('ERROR') >= 0));
});

test('three-ticket split when no two-ticket works', async () => {
  const out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20',
    check: fakeCheck({ 'ADI>BRC': 'AVAILABLE-0002', 'BRC>BVI': 'AVAILABLE-0001', 'BVI>BCT': 'CURR_AVBL-0030' }, '2026-11-20') });
  assert.equal(out.options.length, 1);
  assert.deepEqual(out.options[0].legs.map(l => l.from + '>' + l.to), ['ADI>BRC', 'BRC>BVI', 'BVI>BCT']);
  assert.equal(out.options[0].legs[1].date, '2026-11-20');
  assert.equal(out.options[0].legs[2].date, '2026-11-21');
});

test('RAC only counts when allowed; maxLegs 2 skips 3-ticket search', async () => {
  const rules = { 'ADI>BRC': 'AVAILABLE-0002', 'BRC>BCT': 'RAC 4' };
  let out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20', check: fakeCheck(rules, '2026-11-20') });
  assert.equal(out.options.length, 0);
  out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20', allowRAC: true, check: fakeCheck(rules, '2026-11-20') });
  assert.equal(out.options.length, 1);
  assert.equal(out.options[0].hasRAC, true);
  const log = [];
  out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20', maxLegs: 2,
    check: fakeCheck({ 'ADI>BRC': 'AVAILABLE-0002', 'BRC>BVI': 'AVAILABLE-0001', 'BVI>BCT': 'AVAILABLE-0001' }, '2026-11-20', log) });
  assert.equal(out.options.length, 0);
  assert.ok(log.length <= 1 + 5 + 5);
});

test('budget and stop are respected', async () => {
  let out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20', maxCalls: 3,
    check: fakeCheck({}, '2026-11-20') });
  assert.equal(out.calls, 3);
  assert.equal(out.budgetHit, true);
  let n = 0;
  out = await C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20',
    shouldStop: () => n >= 2, check: async (...a) => { n++; return fakeCheck({}, '2026-11-20')(...a); } });
  assert.equal(out.stopped, true);
  assert.equal(out.calls, 2);
});

test('sub-journey in the middle of the route uses correct dates', async () => {
  // board at BRC (day 1) on 2026-11-20, go to BCT
  const out = await C.findSplits({ stops: STOPS, fromIdx: 3, toIdx: 6, baseDate: '2026-11-20',
    check: fakeCheck({ 'BRC>ST': 'AVAILABLE-0003', 'ST>BCT': 'AVAILABLE-0003' }, '2026-11-20') });
  assert.equal(out.options.length, 1);
  assert.equal(out.options[0].legs[1].date, '2026-11-21');
});

test('fails fast when IRCTC rejects everything', async () => {
  await assert.rejects(C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 6, baseDate: '2026-11-20',
    check: async () => ({ status: 'ERROR', raw: 'Session expired' }) }), /Session expired/);
});

test('bad input', async () => {
  await assert.rejects(C.findSplits({ stops: STOPS, fromIdx: 5, toIdx: 2, baseDate: '2026-11-20', check: async () => ({}) }));
  await assert.rejects(C.findSplits({ stops: STOPS, fromIdx: 0, toIdx: 2, baseDate: '20-11-2026', check: async () => ({}) }));
});
