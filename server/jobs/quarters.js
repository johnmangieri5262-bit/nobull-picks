// jobs/quarters.js — Runs the quarterly competition calendar automatically.
//
//  - Each quarter (Q1 Jan–Mar, Q2 Apr–Jun, Q3 Jul–Sep, Q4 Oct–Dec) is its own competition.
//  - Drafting opens 1 month before the quarter starts; players pick 3–10 investments.
//  - On the first day of the quarter picks lock, players with < 3 picks are removed, and every
//    pick's entry price is reset to the same starting price so everyone starts the quarter even.
//  - After the last day the competition ends and its results are frozen at the closing prices.
const db = require('../database');

db.exec(`CREATE TABLE IF NOT EXISTS competition_finals (
  competition_id INTEGER PRIMARY KEY,
  finalized_at TEXT DEFAULT (datetime('now'))
)`);

function pad(n) { return (n < 10 ? '0' : '') + n; }
function ymd(d) { return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
function today() { return ymd(new Date()); }

// Quarter info for a (year, quarter number 1-4)
function quarterInfo(year, q) {
  var startMonth = (q - 1) * 3; // 0-based
  var lock = new Date(Date.UTC(year, startMonth, 1));
  var end = new Date(Date.UTC(year, startMonth + 3, 0));       // last day of the quarter
  var draft = new Date(Date.UTC(year, startMonth - 1, 1));     // 1 month before
  return { name: 'Q' + q + ' ' + year, quarter: 'Q' + q, year: year, draft_start: ymd(draft), lock_date: ymd(lock), end_date: ymd(end) };
}

function nextQuarters(fromDate, count) {
  var y = fromDate.getUTCFullYear(), q = Math.floor(fromDate.getUTCMonth() / 3) + 1;
  var out = [];
  for (var i = 0; i < count; i++) { out.push(quarterInfo(y, q)); q++; if (q > 4) { q = 1; y++; } }
  return out;
}

// Make sure every quarter whose drafting window is open (and that hasn't started yet) exists.
function ensureQuarterlyCompetitions() {
  var t = today();
  nextQuarters(new Date(), 3).forEach(function(info) {
    if (info.draft_start > t || info.lock_date <= t) return; // not open yet, or already started (too late to join)
    var exists = db.prepare("SELECT id FROM competitions WHERE type = 'quarterly' AND quarter = ? AND year = ?").get(info.quarter, info.year);
    if (exists) return;
    db.prepare(`INSERT INTO competitions (name, type, quarter, year, draft_start, lock_date, end_date, status)
                VALUES (?, 'quarterly', ?, ?, ?, ?, ?, 'drafting')`)
      .run(info.name, info.quarter, info.year, info.draft_start, info.lock_date, info.end_date);
    console.log('Quarters: created ' + info.name + ' (drafting until ' + info.lock_date + ')');
  });
}

// Lock a competition: remove players with < 3 picks, reset everyone's entry to the same starting price.
async function lockCompetition(comp, getPrice) {
  var underMin = db.prepare('SELECT user_id FROM picks WHERE competition_id = ? GROUP BY user_id HAVING COUNT(*) < 3').all(comp.id);
  underMin.forEach(function(u) { db.prepare('DELETE FROM picks WHERE competition_id = ? AND user_id = ?').run(comp.id, u.user_id); });

  var symbols = db.prepare('SELECT DISTINCT symbol, type FROM picks WHERE competition_id = ?').all(comp.id);
  for (var i = 0; i < symbols.length; i++) {
    var s = symbols[i];
    try {
      var price = await getPrice(s.symbol, s.type);
      if (price > 0) {
        db.prepare('UPDATE picks SET entry_price = ?, current_price = ?, return_pct = 0, locked = 1 WHERE competition_id = ? AND symbol = ?')
          .run(price, price, comp.id, s.symbol);
      }
    } catch (e) {
      console.error('Quarters: lock price failed for ' + s.symbol + ': ' + e.message + ' (keeps its draft entry price)');
    }
    await new Promise(function(r) { setTimeout(r, 1200); });
  }
  db.prepare('UPDATE picks SET locked = 1 WHERE competition_id = ?').run(comp.id);
  db.prepare("UPDATE competitions SET status = 'active' WHERE id = ?").run(comp.id);
  console.log('Quarters: ' + comp.name + ' is ACTIVE. Picks locked, entry prices reset. Removed ' + underMin.length + ' player(s) under 3 picks.');
}

// Freeze an ended competition at the last recorded price on or before its end date.
function finalizeCompetition(comp) {
  var cutoff = comp.end_date + ' 23:59:59';
  var picks = db.prepare('SELECT id, symbol, entry_price FROM picks WHERE competition_id = ? AND entry_price > 0').all(comp.id);
  picks.forEach(function(p) {
    var row = db.prepare('SELECT price FROM price_history WHERE symbol = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1').get(p.symbol, cutoff);
    if (row && row.price > 0) {
      var ret = Math.round(((row.price - p.entry_price) / p.entry_price) * 10000) / 100;
      db.prepare('UPDATE picks SET current_price = ?, return_pct = ? WHERE id = ?').run(row.price, ret, p.id);
    }
  });
  db.prepare('INSERT OR IGNORE INTO competition_finals (competition_id) VALUES (?)').run(comp.id);
  console.log('Quarters: ' + comp.name + ' results frozen at prices as of ' + comp.end_date + '.');
}

var running = false;
async function runQuarterCalendar(getPrice) {
  if (running) return;
  running = true;
  try {
    var t = today();
    ensureQuarterlyCompetitions();
    db.prepare("UPDATE competitions SET status = 'drafting' WHERE status = 'upcoming' AND draft_start <= ?").run(t);
    require('./bots').draftBots(); // house bots enter every drafting quarter

    var toLock = db.prepare("SELECT * FROM competitions WHERE status = 'drafting' AND lock_date <= ?").all(t);
    for (var i = 0; i < toLock.length; i++) await lockCompetition(toLock[i], getPrice);

    db.prepare("UPDATE competitions SET status = 'ended' WHERE status = 'active' AND end_date < ?").run(t);
    var toFinalize = db.prepare("SELECT * FROM competitions WHERE status = 'ended' AND id NOT IN (SELECT competition_id FROM competition_finals)").all();
    toFinalize.forEach(finalizeCompetition);
  } catch (err) {
    console.error('Quarters: calendar error:', err.message);
  } finally {
    running = false;
  }
}

module.exports = { runQuarterCalendar, quarterInfo, nextQuarters, ensureQuarterlyCompetitions };
