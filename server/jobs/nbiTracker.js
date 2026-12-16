// jobs/nbiTracker.js — Tracks a hypothetical $100 invested in the NoBull Index (NBI) allocations.
//
// How it works:
//  - Week 1: $100 is split across the NBI allocations (core + tactical + hedge) at current prices.
//  - Each time NoBull Economics publishes a new week (new effective_date), the portfolio's
//    current value is rebalanced into the new allocations at current prices.
//  - Value at any time = sum(shares x current price) + cash.
const https = require('https');
const db = require('../database');

var FINNHUB_KEY = require('../config').FINNHUB_KEY;
var ALLOCATIONS_URL = process.env.NBI_ALLOCATIONS_URL || 'https://nobulleconomics.com/wp-json/nobull/v1/nbi-allocations';
var STARTING_VALUE = 100;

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
// Checks NoBull for a new week; rebalances if there is one. Safe to call often.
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

    var symbols = targets.map(function(t) { return t.symbol; });
    if (last) symbols = symbols.concat(last.holdings.map(function(h) { return h.symbol; }));
    var prices = await getPrices(symbols);

    var startValue = STARTING_VALUE;
    if (last) {
      var v = valueHoldings(last, prices);
      // Never rebalance on bad data — try again on the next run
      if (v.missing.length) throw new Error('Missing prices for current holdings: ' + v.missing.join(', '));
      startValue = v.value;
      var closed = last.holdings.map(function(h) {
        return { symbol: h.symbol, company: h.company, bucket: h.bucket, pnl: h.shares * (prices[h.symbol] - h.entry_price) };
      });
      db.prepare('UPDATE nbi_weeks SET closed_json = ? WHERE id = ?').run(JSON.stringify(closed), last.id);
    }
    var missingNew = targets.filter(function(t) { return !(prices[t.symbol] > 0); }).map(function(t) { return t.symbol; });
    if (missingNew.length) throw new Error('Missing prices for new allocations: ' + missingNew.join(', '));

    // Any weight not allocated (portfolio_total < 100) stays as cash
    var investedFraction = Math.min(totalWeight, 100) / 100;
    var scale = totalWeight > 100 ? 100 / totalWeight : 1;
    var holdings = targets.map(function(t) {
      var w = t.weight * scale;
      var dollars = startValue * w / 100;
      return {
        symbol: t.symbol, ticker: t.ticker, company: t.company, bucket: t.bucket,
        weight: Math.round(w * 100) / 100,
        entry_price: prices[t.symbol],
        shares: dollars / prices[t.symbol],
        dollars_at_entry: dollars
      };
    });
    var cash = startValue * (1 - investedFraction);

    db.prepare('INSERT INTO nbi_weeks (effective_date, start_value, cash, holdings_json) VALUES (?, ?, ?, ?)')
      .run(effective, startValue, cash, JSON.stringify(holdings));
    console.log('NBI tracker: rebalanced into week of ' + effective + ' at $' + startValue.toFixed(2));
    return { status: 'rebalanced', effective_date: effective, start_value: startValue };
  } catch (err) {
    console.error('NBI tracker sync error:', err.message);
    return { status: 'error', error: err.message };
  }
}

// Current portfolio snapshot for the API
async function getNbiStatus() {
  var weeks = getWeeks();
  if (!weeks.length) return { started: false, starting_value: STARTING_VALUE, last_sync: lastSync };
  var cur = weeks[weeks.length - 1];
  var prices = await getPrices(cur.holdings.map(function(h) { return h.symbol; }));

  var value = cur.cash || 0;
  var holdings = cur.holdings.map(function(h) {
    var p = prices[h.symbol] > 0 ? prices[h.symbol] : h.entry_price; // fall back to entry if quote fails
    var v = h.shares * p;
    value += v;
    return {
      symbol: h.symbol, company: h.company, bucket: h.bucket, weight: h.weight,
      shares: h.shares, entry_price: h.entry_price, current_price: p, price_live: prices[h.symbol] > 0,
      value: v, return_pct: (p / h.entry_price - 1) * 100
    };
  });
  holdings.sort(function(a, b) { return b.value - a.value; });

  var history = weeks.map(function(w, i) {
    var end = i < weeks.length - 1 ? weeks[i + 1].start_value : value;
    return {
      effective_date: w.effective_date, start_value: w.start_value, end_value: end,
      week_return_pct: (end / w.start_value - 1) * 100, current: i === weeks.length - 1
    };
  });

  return {
    started: true,
    starting_value: STARTING_VALUE,
    inception_date: weeks[0].effective_date,
    week_of: cur.effective_date,
    rebalanced_at: cur.rebalanced_at,
    value: value,
    cash: cur.cash || 0,
    total_return_pct: (value / STARTING_VALUE - 1) * 100,
    week_return_pct: (value / cur.start_value - 1) * 100,
    holdings: holdings,
    history: history,
    last_sync: lastSync
  };
}

module.exports = { syncNbi: syncNbi, getNbiStatus: getNbiStatus, parseAllocations: parseAllocations, getPrices: getPrices, getWeeks: getWeeks, getJson: getJson };
