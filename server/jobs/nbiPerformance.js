// jobs/nbiPerformance.js — Long-term performance of the NBI weekly-$100 owner's account vs the same
// $100 a week in SPY (S&P 500).
//
//  - Daily snapshot after the close: account value + SPY price. Finnhub's free plan has no price
//    history, so these snapshots ARE the history — a missed day can't be filled in later.
//  - Because $100 goes in every week, raw value growth includes deposits. Returns are therefore
//    time-weighted (deposits removed), the way funds report; "gain on money put in" is shown too.
//  - Risk stats are hidden until there is enough history to mean anything.
const db = require('../database');
const tracker = require('./nbiTracker');
const owner = require('./nbiOwner');

const BENCHMARK = tracker.BENCHMARK;
const MIN_DAYS_VOL = 30;
const MIN_DAYS_BETA = 60;

db.exec(`CREATE TABLE IF NOT EXISTS nbi_daily (
  date TEXT PRIMARY KEY,
  value REAL NOT NULL,
  spy REAL NOT NULL,
  recorded_at TEXT DEFAULT (datetime('now'))
)`);

function nyDate(d) { return new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); }
function sqlToNyDate(s) { return nyDate(Date.parse(String(s).replace(' ', 'T') + 'Z')); } // purchase time (UTC) -> NY date

async function liveState() {
  var weeks = tracker.getWeeks();
  if (!weeks.length) return null;
  var syms = [];
  weeks.forEach(function(w) { w.holdings.forEach(function(h) { if (syms.indexOf(h.symbol) === -1) syms.push(h.symbol); }); });
  var prices = await tracker.getPrices(syms.concat([BENCHMARK]));
  var st = tracker.accountState(weeks, prices);
  return { weeks: weeks, prices: prices, st: st, spy: prices[BENCHMARK] || 0 };
}

// Save today's closing snapshot (weekdays, after 4pm New York). Safe to call repeatedly.
async function recordDailySnapshot() {
  try {
    var now = new Date();
    var ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    if (ny.getDay() === 0 || ny.getDay() === 6 || ny.getHours() < 16) return { status: 'skipped', reason: 'market not closed yet' };
    var date = nyDate(now);
    if (db.prepare('SELECT 1 FROM nbi_daily WHERE date = ?').get(date)) return { status: 'exists', date: date };
    var live = await liveState();
    if (!live) return { status: 'skipped', reason: 'tracker not started' };
    if (live.st.missing.length || !(live.spy > 0)) return { status: 'error', error: 'Missing prices: ' + live.st.missing.concat(live.spy > 0 ? [] : [BENCHMARK]).join(', ') };
    db.prepare('INSERT OR IGNORE INTO nbi_daily (date, value, spy) VALUES (?, ?, ?)').run(date, live.st.value, live.spy);
    // Purchases made before the SPY price was recorded (the first week) get today's close
    db.prepare('UPDATE nbi_weeks SET spy_price = ?, spy_shares = start_value / ? WHERE spy_price IS NULL').run(live.spy, live.spy);
    console.log('NBI performance: snapshot ' + date + ' value $' + live.st.value.toFixed(2) + ', SPY $' + live.spy);
    return { status: 'recorded', date: date };
  } catch (err) {
    console.error('NBI snapshot error:', err.message);
    return { status: 'error', error: err.message };
  }
}

function stdev(a) { var m = a.reduce(function(s, x) { return s + x; }, 0) / a.length; return Math.sqrt(a.reduce(function(s, x) { return s + (x - m) * (x - m); }, 0) / (a.length - 1)); }

async function getPerformance() {
  var live = await liveState();
  if (!live) return { started: false };
  var weeks = live.weeks, st = live.st;
  var purchases = weeks.map(function(w) { return { date: sqlToNyDate(w.rebalanced_at), amount: w.start_value, spyShares: w.spy_shares || 0 }; });
  function investedAt(date) { return purchases.filter(function(p) { return p.date <= date; }).reduce(function(s, p) { return s + p.amount; }, 0); }
  function spySharesAt(date) { return purchases.filter(function(p) { return p.date <= date; }).reduce(function(s, p) { return s + p.spyShares; }, 0); }

  var today = nyDate();
  var series = db.prepare('SELECT date, value, spy FROM nbi_daily ORDER BY date ASC').all();
  var livePt = { date: today, value: st.value, spy: live.spy, live: true };
  if (series.length && series[series.length - 1].date === today) series[series.length - 1] = livePt; else if (live.spy > 0) series.push(livePt);
  series.forEach(function(p) {
    p.invested = investedAt(p.date);
    var sh = spySharesAt(p.date);
    p.spy_value = sh > 0 && p.spy > 0 ? sh * p.spy : null;
  });

  // Time-weighted daily returns: deposits removed. r = (V_t - deposit) / V_{t-1} - 1
  var dr = [], sr = [], idx = [{ date: series.length ? series[0].date : today, nbi: 1, spy: 1 }];
  for (var k = 1; k < series.length; k++) {
    var a = series[k - 1], b = series[k], dep = b.invested - a.invested;
    var r1 = a.value > 0 ? (b.value - dep) / a.value - 1 : 0;
    var r2 = a.spy_value > 0 && b.spy_value != null ? (b.spy_value - dep) / a.spy_value - 1 : 0;
    dr.push(r1); sr.push(r2);
    var prev = idx[idx.length - 1];
    idx.push({ date: b.date, nbi: prev.nbi * (1 + r1), spy: prev.spy * (1 + r2) });
  }
  function periodReturn(daysBack) {
    var end = idx[idx.length - 1];
    var cutoff = new Date(Date.parse(end.date) - daysBack * 86400000).toISOString().slice(0, 10);
    var start = null;
    for (var i = idx.length - 1; i >= 0; i--) { if (idx[i].date <= cutoff) { start = idx[i]; break; } }
    if (!start) return null;
    return { nbi: (end.nbi / start.nbi - 1) * 100, spy: (end.spy / start.spy - 1) * 100, from: start.date };
  }
  var endIdx = idx[idx.length - 1];
  var year = today.slice(0, 4), ytdStart = null;
  for (var i = idx.length - 1; i >= 0; i--) { if (idx[i].date < year + '-01-01') { ytdStart = idx[i]; break; } }

  var spyValue = live.spy > 0 ? spySharesAt('9999-12-31') * live.spy : null;
  var spyInvested = purchases.filter(function(p) { return p.spyShares > 0; }).reduce(function(s, p) { return s + p.amount; }, 0);
  var inception = weeks[0].effective_date;
  var daysSince = (Date.parse(today) - Date.parse(series.length ? series[0].date : today)) / 86400000;

  var returns = {
    // Money-weighted view: what the money put in has become
    gain_on_invested: { nbi: (st.value / st.invested - 1) * 100, spy: spyValue && spyInvested ? (spyValue / spyInvested - 1) * 100 : null,
                        nbi_dollars: st.value - st.invested, spy_dollars: spyValue != null && spyInvested ? spyValue - spyInvested : null },
    since_inception: { nbi: (endIdx.nbi - 1) * 100, spy: (endIdx.spy - 1) * 100, from: series.length ? series[0].date : inception },
    w1: periodReturn(7), m1: periodReturn(30), m3: periodReturn(91), y1: periodReturn(365),
    ytd: ytdStart ? { nbi: (endIdx.nbi / ytdStart.nbi - 1) * 100, spy: (endIdx.spy / ytdStart.spy - 1) * 100, from: ytdStart.date } : null,
    annualized: daysSince >= 365 ? { nbi: (Math.pow(endIdx.nbi, 365 / daysSince) - 1) * 100, spy: (Math.pow(endIdx.spy, 365 / daysSince) - 1) * 100 } : null
  };

  // Risk on the deposit-free index
  var peak = 0, maxDD = 0, peakB = 0, maxDDB = 0;
  idx.forEach(function(p) { peak = Math.max(peak, p.nbi); maxDD = Math.min(maxDD, p.nbi / peak - 1); peakB = Math.max(peakB, p.spy); maxDDB = Math.min(maxDDB, p.spy / peakB - 1); });
  var risk = { days: dr.length, min_days_vol: MIN_DAYS_VOL, min_days_beta: MIN_DAYS_BETA,
    max_drawdown_pct: maxDD * 100, spy_max_drawdown_pct: maxDDB * 100,
    volatility_pct: null, spy_volatility_pct: null, sharpe: null, spy_sharpe: null, beta: null,
    up_days_pct: dr.length ? dr.filter(function(x) { return x > 0; }).length / dr.length * 100 : null };
  if (dr.length >= MIN_DAYS_VOL) {
    var vol = stdev(dr) * Math.sqrt(252), vB = stdev(sr) * Math.sqrt(252);
    var mean = dr.reduce(function(s, x) { return s + x; }, 0) / dr.length, meanB = sr.reduce(function(s, x) { return s + x; }, 0) / sr.length;
    risk.volatility_pct = vol * 100; risk.spy_volatility_pct = vB * 100;
    risk.sharpe = vol > 0 ? mean * 252 / vol : null; risk.spy_sharpe = vB > 0 ? meanB * 252 / vB : null;
  }
  if (dr.length >= MIN_DAYS_BETA) {
    var mA = dr.reduce(function(s, x) { return s + x; }, 0) / dr.length, mB = sr.reduce(function(s, x) { return s + x; }, 0) / sr.length, cov = 0, varB = 0;
    for (var t = 0; t < dr.length; t++) { cov += (dr[t] - mA) * (sr[t] - mB); varB += (sr[t] - mB) * (sr[t] - mB); }
    risk.beta = varB > 0 ? cov / varB : null;
  }

  // What drove the gain: $ gained per holding across all buys
  var contributions = Object.keys(st.positions).map(function(k) {
    var p = st.positions[k];
    return { symbol: k, company: p.company, bucket: p.bucket, pnl: p.value - p.cost, cost: p.cost, value: p.value, return_pct: (p.value / p.cost - 1) * 100 };
  }).sort(function(a, b) { return b.pnl - a.pnl; });
  var segMap = {};
  contributions.forEach(function(c) {
    var b = String(c.bucket || 'Other').split(' + ')[0];
    if (!segMap[b]) segMap[b] = { name: b, pnl: 0, cost: 0, value: 0 };
    segMap[b].pnl += c.pnl; segMap[b].cost += c.cost; segMap[b].value += c.value;
  });

  // Owner's scorecard (business results) vs S&P 500
  var positions = {};
  Object.keys(st.positions).forEach(function(k) { positions[k] = { shares: st.positions[k].shares, cost: st.positions[k].cost }; });
  var score = owner.scorecard({
    prices: live.prices, positions: positions, week: weeks[weeks.length - 1].holdings,
    invested: st.invested, spyShares: spySharesAt('9999-12-31'), spyInvested: spyInvested
  });

  return {
    started: true,
    weekly_amount: tracker.WEEKLY_AMOUNT,
    inception_date: inception,
    weeks_count: weeks.length,
    value: st.value, invested: st.invested,
    spy_value: spyValue, spy_invested: spyInvested,
    benchmark: BENCHMARK,
    series: series.map(function(p) { return { date: p.date, value: p.value, spy_value: p.spy_value, invested: p.invested, live: !!p.live }; }),
    returns: returns,
    risk: risk,
    contributions: contributions,
    segments: Object.keys(segMap).map(function(k) { return segMap[k]; }),
    scorecard: score
  };
}

module.exports = { recordDailySnapshot: recordDailySnapshot, getPerformance: getPerformance };
