// jobs/nbiTracker.js — Owner's account: $100 invested in the NoBull Index (NBI) allocations EVERY WEEK.
//
// How it works:
//  - Each new week (new effective_date), $100 buys that week's allocations (core + tactical + hedge)
//    at current prices. Earlier purchases are kept — nothing is sold. Weekly allocation changes
//    only steer the new money.
//  - The same $100 also buys SPY (S&P 500) each week, for an apples-to-apples comparison.
//  - Value at any time = sum(all shares x current price) + any uninvested cash.
const https = require('https');
const db = require('../database');

var FINNHUB_KEY = require('../config').FINNHUB_KEY;
var ALLOCATIONS_URL = process.env.NBI_ALLOCATIONS_URL || 'https://nobulleconomics.com/wp-json/nobull/v1/nbi-allocations';
var WEEKLY_AMOUNT = 100;
var STARTING_VALUE = WEEKLY_AMOUNT; // kept for older callers
var BENCHMARK = 'SPY';

// NoBull tickers -> Finnhub symbols
var SYMBOL_MAP = { 'BRKB': 'BRK.B', 'BRK-B': 'BRK.B' };

db.exec(`
  CREATE TABLE IF NOT EXISTS nbi_weeks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    effective_date TEXT UNIQUE NOT NULL,
    start_value REAL NOT NULL,
    cash REAL DEFAULT 0,
    holdings_json TEXT NOT NULL,
    rebalanced_at TEXT DEFAULT (datetime('now'))
  );
`);

(function addClosedColumn() {
  var cols = db.prepare('PRAGMA table_info(nbi_weeks)').all().map(function(c) { return c.name; });
  if (cols.indexOf('closed_json') === -1) db.exec('ALTER TABLE nbi_weeks ADD COLUMN closed_json TEXT');
  // Weekly-purchase account: account value just before this purchase, and the matching SPY buy
  if (cols.indexOf('value_before') === -1) db.exec('ALTER TABLE nbi_weeks ADD COLUMN value_before REAL');
  if (cols.indexOf('spy_price') === -1) db.exec('ALTER TABLE nbi_weeks ADD COLUMN spy_price REAL');
  if (cols.indexOf('spy_shares') === -1) db.exec('ALTER TABLE nbi_weeks ADD COLUMN spy_shares REAL');
})();

function toSymbol(ticker) {
  var t = String(ticker || '').toUpperCase().trim();
  return SYMBOL_MAP[t] || t;
}

function getJson(url) {
  return new Promise(function(resolve, reject) {
    var req = https.get(url, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NoBullPicks/1.0)', 'Accept': 'application/json' } }, function(res) {
      var data = '';
      res.on('data', function(c) { data += c; });
      res.on('end', function() {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode + ' from ' + url.split('?')[0]));
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Bad JSON from ' + url.split('?')[0])); }
      });
    });
    req.on('timeout', function() { req.destroy(new Error('Timed out: ' + url.split('?')[0])); });
    req.on('error', reject);
  });
}

function getPrice(symbol) {
  var url = 'https://finnhub.io/api/v1/quote?symbol=' + encodeURIComponent(symbol) + '&token=' + FINNHUB_KEY;
  return getJson(url).then(function(j) {
    if (j.c && j.c > 0) return j.c;
    if (j.pc && j.pc > 0) return j.pc;
    return 0;
  }).catch(function() { return 0; });
}

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// Short in-memory cache so page loads don't hammer Finnhub (free tier: 60 calls/min)
var priceCache = {};
var CACHE_MS = Number(process.env.NBI_PRICE_CACHE_MS || 3 * 60 * 1000);
async function getPrices(symbols) {
  var out = {};
  var now = Date.now();
  var unique = symbols.filter(function(s, i) { return symbols.indexOf(s) === i; });
  for (var i = 0; i < unique.length; i++) {
    var s = unique[i];
    var c = priceCache[s];
    if (c && now - c.at < CACHE_MS && c.price > 0) { out[s] = c.price; continue; }
    var p = await getPrice(s);
    if (p > 0) priceCache[s] = { price: p, at: Date.now() };
    out[s] = p;
    await sleep(250);
  }
  return out;
}

// Flatten the NoBull API response into [{symbol, ticker, company, bucket, weight}]
function parseAllocations(data) {
  var rows = [];
  (data.segments || []).forEach(function(seg) {
    (seg.holdings || []).forEach(function(h) {
      rows.push({ ticker: h.ticker, company: h.company, bucket: seg.name, weight: Number(h.allocation) || 0 });
    });
  });
  if (data.tactical && data.tactical.enabled && Number(data.tactical.allocation) > 0) {
    rows.push({ ticker: data.tactical.ticker, company: data.tactical.company, bucket: 'Tactical (Pick of the Week)', weight: Number(data.tactical.allocation) });
  }
  if (data.hedge && Number(data.hedge.allocation) > 0) {
    rows.push({ ticker: data.hedge.ticker, company: data.hedge.company, bucket: 'Hedge', weight: Number(data.hedge.allocation) });
  }
  // Merge duplicate tickers (e.g. a core holding that is also the tactical pick)
  var merged = {};
  rows.forEach(function(r) {
    if (r.weight <= 0) return;
    var sym = toSymbol(r.ticker);
    if (merged[sym]) { merged[sym].weight += r.weight; merged[sym].bucket += ' + ' + r.bucket; }
    else merged[sym] = { symbol: sym, ticker: r.ticker, company: r.company, bucket: r.bucket, weight: r.weight };
  });
  return Object.keys(merged).map(function(k) { return merged[k]; });
}

function getWeeks() {
  return db.prepare('SELECT * FROM nbi_weeks ORDER BY effective_date ASC').all().map(function(w) {
    w.holdings = JSON.parse(w.holdings_json); delete w.holdings_json; return w;
  });
}

function valueHoldings(week, prices) {
  var total = week.cash || 0;
  var missing = [];
  week.holdings.forEach(function(h) {
    var p = prices[h.symbol];
    if (p > 0) total += h.shares * p;
    else missing.push(h.symbol);
  });
  return { value: total, missing: missing };
}

var syncing = false;
var lastSync = null; // last sync result, shown in /api/nbi for troubleshooting
// Checks for a new week; buys $100 of it if there is one. Safe to call often.
async function syncNbi(manualData) {
  if (syncing) return { status: 'busy' };
  syncing = true;
  var result;
  try {
    result = await doSync(manualData);
  } finally {
    syncing = false;
  }
  lastSync = Object.assign({ at: new Date().toISOString() }, result);
  return result;
}

// Aggregate every purchase into current positions
function accountState(weeks, prices) {
  var pos = {}, cash = 0, invested = 0, spyShares = 0, missing = [];
  weeks.forEach(function(w) {
    cash += w.cash || 0;
    invested += w.start_value;
    spyShares += w.spy_shares || 0;
    w.holdings.forEach(function(h) {
      if (!pos[h.symbol]) pos[h.symbol] = { symbol: h.symbol, company: h.company, bucket: h.bucket, shares: 0, cost: 0 };
      var p = pos[h.symbol];
      p.shares += h.shares; p.cost += h.shares * h.entry_price; p.company = h.company; p.bucket = h.bucket;
    });
  });
  var value = cash;
  Object.keys(pos).forEach(function(k) {
    var p = pos[k], px = prices ? prices[k] : 0;
    p.price_live = px > 0;
    p.price = px > 0 ? px : p.cost / p.shares; // fall back to average cost if the quote fails
    if (!(px > 0)) missing.push(k);
    p.value = p.shares * p.price;
    value += p.value;
  });
  return { positions: pos, cash: cash, invested: invested, spyShares: spyShares, value: value, missing: missing };
}

async function doSync(manualData) {
  try {
    // Allocations pasted in by an admin, or fetched from NoBull (that fetch is often blocked by SiteGround)
    var data = manualData || await getJson(ALLOCATIONS_URL + '?refresh=' + Date.now());
    var effective = data.effective_date;
    if (!effective) throw new Error('No effective_date in allocations');

    var weeks = getWeeks();
    var last = weeks[weeks.length - 1];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effective)) throw new Error('effective_date must look like 2026-12-15');
    if (last && last.effective_date >= effective) return { status: 'up_to_date', effective_date: last.effective_date };

    var targets = parseAllocations(data);
    var totalWeight = targets.reduce(function(s, t) { return s + t.weight; }, 0);
    if (!targets.length || totalWeight <= 0) throw new Error('Allocations are empty');

    var symbols = targets.map(function(t) { return t.symbol; }).concat([BENCHMARK]);
    var before = accountState(weeks, null);
    symbols = symbols.concat(Object.keys(before.positions));
    var prices = await getPrices(symbols);

    var state = accountState(weeks, prices);
    // Never buy on bad data — try again on the next run
    if (state.missing.length) throw new Error('Missing prices for current holdings: ' + state.missing.join(', '));
    var missingNew = targets.filter(function(t) { return !(prices[t.symbol] > 0); }).map(function(t) { return t.symbol; });
    if (!(prices[BENCHMARK] > 0)) missingNew.push(BENCHMARK);
    if (missingNew.length) throw new Error('Missing prices for new allocations: ' + missingNew.join(', '));

    // Any weight not allocated (portfolio_total < 100) stays as cash
    var investedFraction = Math.min(totalWeight, 100) / 100;
    var scale = totalWeight > 100 ? 100 / totalWeight : 1;
    var holdings = targets.map(function(t) {
      var w = t.weight * scale;
      var dollars = WEEKLY_AMOUNT * w / 100;
      return {
        symbol: t.symbol, ticker: t.ticker, company: t.company, bucket: t.bucket,
        weight: Math.round(w * 100) / 100,
        entry_price: prices[t.symbol],
        shares: dollars / prices[t.symbol],
        dollars_at_entry: dollars
      };
    });
    var cash = WEEKLY_AMOUNT * (1 - investedFraction);

    db.prepare('INSERT INTO nbi_weeks (effective_date, start_value, cash, holdings_json, value_before, spy_price, spy_shares) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(effective, WEEKLY_AMOUNT, cash, JSON.stringify(holdings), weeks.length ? state.value : 0, prices[BENCHMARK], WEEKLY_AMOUNT / prices[BENCHMARK]);
    console.log('NBI tracker: bought $' + WEEKLY_AMOUNT + ' of week ' + effective + ' (account was $' + state.value.toFixed(2) + ')');
    return { status: 'bought', effective_date: effective, amount: WEEKLY_AMOUNT, value_before: state.value };
  } catch (err) {
    console.error('NBI tracker sync error:', err.message);
    return { status: 'error', error: err.message };
  }
}

// Current account snapshot for the API
async function getNbiStatus() {
  var weeks = getWeeks();
  if (!weeks.length) return { started: false, weekly_amount: WEEKLY_AMOUNT, last_sync: lastSync };
  var cur = weeks[weeks.length - 1];
  var syms = [];
  weeks.forEach(function(w) { w.holdings.forEach(function(h) { if (syms.indexOf(h.symbol) === -1) syms.push(h.symbol); }); });
  var prices = await getPrices(syms.concat([BENCHMARK]));
  var st = accountState(weeks, prices);

  var holdings = Object.keys(st.positions).map(function(k) {
    var p = st.positions[k], avg = p.cost / p.shares;
    var thisWeek = cur.holdings.filter(function(h) { return h.symbol === k; })[0];
    return {
      symbol: k, company: p.company, bucket: p.bucket,
      weight: st.value > 0 ? p.value / st.value * 100 : 0,          // share of the account today
      this_week_weight: thisWeek ? thisWeek.weight : 0,            // this week's NBI allocation
      shares: p.shares, entry_price: avg, current_price: p.price, price_live: p.price_live,
      cost: p.cost, value: p.value, return_pct: (p.price / avg - 1) * 100
    };
  });
  holdings.sort(function(a, b) { return b.value - a.value; });

  var spyPrice = prices[BENCHMARK] > 0 ? prices[BENCHMARK] : null;
  var spyValue = spyPrice && st.spyShares ? st.spyShares * spyPrice : null;
  var spyInvested = weeks.filter(function(w) { return w.spy_shares; }).reduce(function(s, w) { return s + w.start_value; }, 0);

  var history = weeks.map(function(w, i) {
    var investedToDate = weeks.slice(0, i + 1).reduce(function(s, x) { return s + x.start_value; }, 0);
    var end = i < weeks.length - 1 ? weeks[i + 1].value_before : st.value;
    return {
      effective_date: w.effective_date, amount: w.start_value, invested_to_date: investedToDate,
      end_value: end, gain: end - investedToDate, gain_pct: (end / investedToDate - 1) * 100,
      current: i === weeks.length - 1
    };
  });
  var afterLastBuy = (cur.value_before || 0) + cur.start_value;

  return {
    started: true,
    weekly_amount: WEEKLY_AMOUNT,
    inception_date: weeks[0].effective_date,
    week_of: cur.effective_date,
    bought_at: cur.rebalanced_at,
    weeks_count: weeks.length,
    value: st.value,
    invested: st.invested,
    gain: st.value - st.invested,
    cash: st.cash,
    total_return_pct: (st.value / st.invested - 1) * 100,         // gain on money put in
    week_return_pct: (st.value / afterLastBuy - 1) * 100,          // since this week's buy
    spy: spyValue ? { value: spyValue, invested: spyInvested, total_return_pct: (spyValue / spyInvested - 1) * 100 } : null,
    holdings: holdings,
    history: history,
    last_sync: lastSync
  };
}

module.exports = { syncNbi: syncNbi, getNbiStatus: getNbiStatus, parseAllocations: parseAllocations, getPrices: getPrices, getWeeks: getWeeks, getJson: getJson, accountState: accountState, WEEKLY_AMOUNT: WEEKLY_AMOUNT, BENCHMARK: BENCHMARK };
