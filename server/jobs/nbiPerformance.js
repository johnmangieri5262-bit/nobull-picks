// jobs/nbiPerformance.js — Long-term performance and "owner's view" of the NoBull Index $100 portfolio.
//
//  - Daily snapshot after the close: portfolio value + SPY (S&P 500) price. Finnhub's free plan has
//    no price history, so these snapshots ARE the history — a missed day can't be filled in later.
//  - Returns are time-weighted (the weekly rebalances are chained), compared with SPY.
//  - Risk stats are hidden until there is enough history to mean anything.
//  - Owner's view: the share of the companies' yearly revenue, earnings and dividends the $100 owns,
//    plus weighted revenue growth, margins and valuation (from Finnhub basic financials).
const db = require('../database');
const { FINNHUB_KEY } = require('../config');
const tracker = require('./nbiTracker');

const BENCHMARK = 'SPY';
const MIN_DAYS_VOL = 30;   // trading days before showing volatility / Sharpe
const MIN_DAYS_BETA = 60;  // trading days before showing beta
const ETF_LIKE = /^(SIVR|SLV|GLD|SPY|QQQ|VTI|DIA|GDX)$/;

db.exec(`
  CREATE TABLE IF NOT EXISTS nbi_daily (
    date TEXT PRIMARY KEY,
    value REAL NOT NULL,
    spy REAL NOT NULL,
    recorded_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS nbi_fundamentals (
    symbol TEXT PRIMARY KEY,
    data_json TEXT NOT NULL,
    fetched_at TEXT DEFAULT (datetime('now'))
  );
`);

function nyDate(d) { return new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); } // YYYY-MM-DD

// Current live value of the portfolio (+ per-holding detail)
async function liveValue() {
  var weeks = tracker.getWeeks();
  if (!weeks.length) return null;
  var cur = weeks[weeks.length - 1];
  var syms = cur.holdings.map(function(h) { return h.symbol; }).concat([BENCHMARK]);
  var prices = await tracker.getPrices(syms);
  var missing = cur.holdings.filter(function(h) { return !(prices[h.symbol] > 0); }).map(function(h) { return h.symbol; });
  var value = cur.cash || 0;
  cur.holdings.forEach(function(h) { value += h.shares * (prices[h.symbol] > 0 ? prices[h.symbol] : h.entry_price); });
  return { weeks: weeks, cur: cur, prices: prices, value: value, spy: prices[BENCHMARK] || 0, missing: missing };
}

// Save today's closing snapshot (weekdays, after 4pm New York). Safe to call repeatedly.
async function recordDailySnapshot() {
  try {
    var now = new Date();
    var ny = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    var day = ny.getDay();
    if (day === 0 || day === 6 || ny.getHours() < 16) return { status: 'skipped', reason: 'market not closed yet' };
    var date = nyDate(now);
    if (db.prepare('SELECT 1 FROM nbi_daily WHERE date = ?').get(date)) return { status: 'exists', date: date };
    var live = await liveValue();
    if (!live) return { status: 'skipped', reason: 'tracker not started' };
    if (live.missing.length || !(live.spy > 0)) return { status: 'error', error: 'Missing prices: ' + live.missing.concat(live.spy > 0 ? [] : [BENCHMARK]).join(', ') };
    db.prepare('INSERT OR IGNORE INTO nbi_daily (date, value, spy) VALUES (?, ?, ?)').run(date, live.value, live.spy);
    console.log('NBI performance: snapshot ' + date + ' value $' + live.value.toFixed(2) + ', SPY $' + live.spy);
    return { status: 'recorded', date: date };
  } catch (err) {
    console.error('NBI snapshot error:', err.message);
    return { status: 'error', error: err.message };
  }
}

// ---------- Fundamentals (owner's view) ----------
function pick(m, keys) { for (var i = 0; i < keys.length; i++) { var v = m[keys[i]]; if (typeof v === 'number' && isFinite(v)) return v; } return null; }

async function refreshFundamentals(force) {
  var weeks = tracker.getWeeks();
  if (!weeks.length) return;
  var syms = weeks[weeks.length - 1].holdings.map(function(h) { return h.symbol; }).filter(function(s) { return !ETF_LIKE.test(s); });
  for (var i = 0; i < syms.length; i++) {
    var sym = syms[i];
    var row = db.prepare("SELECT fetched_at FROM nbi_fundamentals WHERE symbol = ? AND fetched_at > datetime('now', '-20 hours')").get(sym);
    if (row && !force) continue;
    try {
      var j = await tracker.getJson('https://finnhub.io/api/v1/stock/metric?symbol=' + encodeURIComponent(sym) + '&metric=all&token=' + FINNHUB_KEY);
      var m = (j && j.metric) || {};
      var data = {
        ps: pick(m, ['psTTM', 'psAnnual']),
        pe: pick(m, ['peTTM', 'peBasicExclExtraTTM', 'peExclExtraTTM', 'peNormalizedAnnual']),
        divYield: pick(m, ['currentDividendYieldTTM', 'dividendYieldIndicatedAnnual']),
        revGrowth: pick(m, ['revenueGrowthTTMYoy', 'revenueGrowthQuarterlyYoy']),
        revGrowth5y: pick(m, ['revenueGrowth5Y', 'revenueGrowth3Y']),
        netMargin: pick(m, ['netProfitMarginTTM', 'netProfitMarginAnnual']),
        roe: pick(m, ['roeTTM', 'roeRfy'])
      };
      if (Object.keys(data).some(function(k) { return data[k] !== null; })) {
        db.prepare('INSERT INTO nbi_fundamentals (symbol, data_json, fetched_at) VALUES (?, ?, datetime(\'now\')) ON CONFLICT(symbol) DO UPDATE SET data_json = excluded.data_json, fetched_at = excluded.fetched_at')
          .run(sym, JSON.stringify(data));
      }
    } catch (e) {
      console.error('NBI fundamentals failed for ' + sym + ': ' + e.message);
    }
    await new Promise(function(r) { setTimeout(r, 1100); });
  }
}

function ownersView(live) {
  var rows = {};
  db.prepare('SELECT symbol, data_json, fetched_at FROM nbi_fundamentals').all().forEach(function(r) { rows[r.symbol] = JSON.parse(r.data_json); rows[r.symbol]._at = r.fetched_at; });
  var total = live.value;
  var acc = { revenue: 0, earnings: 0, dividends: 0, covered: 0, w: {}, sum: {} };
  function addW(key, val, weight) { if (val === null || val === undefined) return; acc.w[key] = (acc.w[key] || 0) + weight; acc.sum[key] = (acc.sum[key] || 0) + val * weight; }
  var asOf = null;
  live.cur.holdings.forEach(function(h) {
    var f = rows[h.symbol]; if (!f) return;
    var price = live.prices[h.symbol] > 0 ? live.prices[h.symbol] : h.entry_price;
    var pos = h.shares * price, w = pos / total;
    acc.covered += w;
    if (f.ps > 0) acc.revenue += pos / f.ps;              // revenue this position "owns" per year
    if (f.pe) acc.earnings += pos / f.pe;                  // earnings (negative if the company loses money)
    if (f.divYield > 0) acc.dividends += pos * f.divYield / 100;
    addW('revGrowth', f.revGrowth, w); addW('revGrowth5y', f.revGrowth5y, w);
    addW('netMargin', f.netMargin, w); addW('roe', f.roe, w);
    if (!asOf || f._at > asOf) asOf = f._at;
  });
  function avg(k) { return acc.w[k] ? acc.sum[k] / acc.w[k] : null; }
  return {
    coverage_pct: acc.covered * 100,
    revenue: acc.revenue, earnings: acc.earnings, dividends: acc.dividends,
    pe: acc.earnings > 0 ? (total * acc.covered) / acc.earnings : null,          // portfolio P/E on covered part
    earnings_yield_pct: acc.covered > 0 ? acc.earnings / (total * acc.covered) * 100 : null,
    rev_growth_pct: avg('revGrowth'), rev_growth_5y_pct: avg('revGrowth5y'),
    net_margin_pct: avg('netMargin'), roe_pct: avg('roe'),
    as_of: asOf
  };
}

// ---------- Stats ----------
function stdev(a) { var m = a.reduce(function(s, x) { return s + x; }, 0) / a.length; return Math.sqrt(a.reduce(function(s, x) { return s + (x - m) * (x - m); }, 0) / (a.length - 1)); }

async function getPerformance() {
  var live = await liveValue();
  if (!live) return { started: false };
  var snaps = db.prepare('SELECT date, value, spy FROM nbi_daily ORDER BY date ASC').all();
  var today = nyDate();
  var series = snaps.slice();
  if (live.spy > 0 && (!series.length || series[series.length - 1].date !== today)) series.push({ date: today, value: live.value, spy: live.spy, live: true });
  else if (series.length && series[series.length - 1].date === today) { series[series.length - 1] = { date: today, value: live.value, spy: live.spy || series[series.length - 1].spy, live: true }; }

  var inception = live.weeks[0].effective_date;
  var base = series[0];
  // Benchmark: the same money in SPY from the first recorded day
  series.forEach(function(p) { p.spy_value = base ? base.value * p.spy / base.spy : null; });

  function periodReturn(daysBack) {
    if (!series.length) return null;
    var end = series[series.length - 1];
    var cutoff = new Date(Date.parse(end.date) - daysBack * 86400000).toISOString().slice(0, 10);
    var start = null;
    for (var i = series.length - 1; i >= 0; i--) { if (series[i].date <= cutoff) { start = series[i]; break; } }
    if (!start) return null; // not enough history yet
    return { nbi: (end.value / start.value - 1) * 100, spy: (end.spy / start.spy - 1) * 100, from: start.date };
  }
  var end = series[series.length - 1];
  var ytdStart = null, year = today.slice(0, 4);
  for (var i = series.length - 1; i >= 0; i--) { if (series[i].date < year + '-01-01') { ytdStart = series[i]; break; } }
  var returns = {
    since_inception: { nbi: (live.value / 100 - 1) * 100, spy: base ? (end.spy / base.spy - 1) * 100 : null, from: inception },
    w1: periodReturn(7), m1: periodReturn(30), m3: periodReturn(91), y1: periodReturn(365),
    ytd: ytdStart ? { nbi: (end.value / ytdStart.value - 1) * 100, spy: (end.spy / ytdStart.spy - 1) * 100, from: ytdStart.date } : null
  };
  var daysSince = Math.max(1, (Date.parse(today) - Date.parse(inception)) / 86400000);
  // Only annualize after a full year — annualizing short periods exaggerates wildly
  returns.annualized = daysSince >= 365 ? { nbi: (Math.pow(live.value / 100, 365 / daysSince) - 1) * 100 } : null;

  // Daily returns for risk stats
  var dr = [], sr = [];
  for (var k = 1; k < series.length; k++) { dr.push(series[k].value / series[k - 1].value - 1); sr.push(series[k].spy / series[k - 1].spy - 1); }
  var peak = -Infinity, maxDD = 0, peakB = -Infinity, maxDDB = 0;
  series.forEach(function(p) {
    peak = Math.max(peak, p.value); maxDD = Math.min(maxDD, p.value / peak - 1);
    if (p.spy_value) { peakB = Math.max(peakB, p.spy_value); maxDDB = Math.min(maxDDB, p.spy_value / peakB - 1); }
  });
  var risk = { days: dr.length, min_days_vol: MIN_DAYS_VOL, min_days_beta: MIN_DAYS_BETA,
    max_drawdown_pct: maxDD * 100, spy_max_drawdown_pct: maxDDB * 100,
    volatility_pct: null, spy_volatility_pct: null, sharpe: null, beta: null,
    up_days_pct: dr.length ? dr.filter(function(x) { return x > 0; }).length / dr.length * 100 : null };
  if (dr.length >= MIN_DAYS_VOL) {
    var vol = stdev(dr) * Math.sqrt(252), mean = dr.reduce(function(s, x) { return s + x; }, 0) / dr.length;
    risk.volatility_pct = vol * 100; risk.spy_volatility_pct = stdev(sr) * Math.sqrt(252) * 100;
    risk.sharpe = vol > 0 ? (mean * 252) / vol : null; // return per unit of risk, cash rate not deducted
  }
  if (dr.length >= MIN_DAYS_BETA) {
    var mA = dr.reduce(function(s, x) { return s + x; }, 0) / dr.length, mB = sr.reduce(function(s, x) { return s + x; }, 0) / sr.length;
    var cov = 0, varB = 0;
    for (var t = 0; t < dr.length; t++) { cov += (dr[t] - mA) * (sr[t] - mB); varB += (sr[t] - mB) * (sr[t] - mB); }
    risk.beta = varB > 0 ? cov / varB : null;
  }

  // Weekly consistency
  var weeksUp = 0, weeksTotal = 0;
  live.weeks.forEach(function(w, idx) {
    var endV = idx < live.weeks.length - 1 ? live.weeks[idx + 1].start_value : live.value;
    if (idx < live.weeks.length - 1) { weeksTotal++; if (endV > w.start_value) weeksUp++; }
  });

  // Contribution since inception: $ gained per holding across all weeks (on a $100 start, $ = % points)
  var contrib = {};
  function addC(sym, company, bucket, pnl) {
    if (!contrib[sym]) contrib[sym] = { symbol: sym, company: company, bucket: bucket, pnl: 0, held: false };
    contrib[sym].pnl += pnl;
  }
  live.weeks.forEach(function(w) { if (w.closed_json) JSON.parse(w.closed_json).forEach(function(c) { addC(c.symbol, c.company, c.bucket, c.pnl); }); });
  live.cur.holdings.forEach(function(h) {
    var p = live.prices[h.symbol] > 0 ? live.prices[h.symbol] : h.entry_price;
    addC(h.symbol, h.company, h.bucket, h.shares * (p - h.entry_price));
    contrib[h.symbol].held = true; contrib[h.symbol].bucket = h.bucket; contrib[h.symbol].weight = h.weight;
  });
  var contributions = Object.keys(contrib).map(function(k) { return contrib[k]; }).sort(function(a, b) { return b.pnl - a.pnl; });

  var segMap = {};
  contributions.forEach(function(c) {
    var b = String(c.bucket || 'Other').split(' + ')[0];
    if (!segMap[b]) segMap[b] = { name: b, pnl: 0, weight: 0 };
    segMap[b].pnl += c.pnl; segMap[b].weight += c.held ? (c.weight || 0) : 0;
  });

  return {
    started: true,
    inception_date: inception,
    value: live.value,
    benchmark: BENCHMARK,
    benchmark_from: base ? base.date : null,
    series: series.map(function(p) { return { date: p.date, value: p.value, spy_value: p.spy_value, live: !!p.live }; }),
    returns: returns,
    risk: risk,
    weeks: { up: weeksUp, total: weeksTotal },
    contributions: contributions,
    segments: Object.keys(segMap).map(function(k) { return segMap[k]; }),
    owners_view: ownersView(live)
  };
}

module.exports = { recordDailySnapshot: recordDailySnapshot, refreshFundamentals: refreshFundamentals, getPerformance: getPerformance };
