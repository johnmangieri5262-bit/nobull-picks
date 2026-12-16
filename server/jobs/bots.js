// jobs/bots.js — House bot players that fill out each quarterly competition.
// Bots are clearly labeled (🤖 in their name), can't log in, and are never counted as a quarter's winner.
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../database');

// Add is_bot column if this database doesn't have it yet
const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
if (cols.indexOf('is_bot') === -1) db.exec('ALTER TABLE users ADD COLUMN is_bot INTEGER DEFAULT 0');

const RANDOM_POOL = ['AAPL','MSFT','AMZN','GOOGL','META','TSLA','NVDA','JPM','V','WMT','COST','KO','PEP','DIS','NFLX','ADBE','CRM',
  'AMD','INTC','ORCL','UBER','PLTR','SHOP','HD','MCD','NKE','SBUX','BA','CAT','XOM','CVX','PFE','LLY','UNH','T','VZ'];

function s(symbol, name, type) { return { symbol: symbol, name: name, type: type || 'stock' }; }

// Each bot: a fun name that matches its strategy, and how it picks
const BOTS = [
  { key: 'mag7', name: '🤖 Magnificent Seven-Up', picks: () => [
    s('AAPL','Apple'), s('MSFT','Microsoft'), s('NVDA','NVIDIA'), s('AMZN','Amazon'), s('GOOGL','Alphabet'), s('META','Meta'), s('TSLA','Tesla')] },
  { key: 'index', name: '🤖 Index Hugger', picks: () => [
    s('SPY','SPDR S&P 500','etf'), s('QQQ','Invesco QQQ','etf'), s('VTI','Vanguard Total Market','etf'), s('DIA','SPDR Dow Jones','etf')] },
  { key: 'crypto', name: '🤖 Diamond Hands Dave', picks: () => [
    s('BTC','Bitcoin','crypto'), s('ETH','Ethereum','crypto'), s('SOL','Solana','crypto'), s('DOGE','Dogecoin','crypto'), s('PEPE','Pepe','crypto')] },
  { key: 'monkey', name: '🤖 Dart-Throwing Monkey', picks: (comp) => randomPicks(comp, 6) },
  { key: 'dividend', name: '🤖 Dividend Grandpa', picks: () => [
    s('KO','Coca-Cola'), s('PG','Procter & Gamble'), s('JNJ','Johnson & Johnson'), s('PEP','PepsiCo'), s('VZ','Verizon'), s('MCD',"McDonald's")] },
  { key: 'copycat', name: '🤖 NoBull Copycat', picks: () => nbiTopHoldings(6) },
  { key: 'chips', name: '🤖 Chip Stacker', picks: () => [
    s('NVDA','NVIDIA'), s('AMD','AMD'), s('TSM','Taiwan Semiconductor'), s('MU','Micron'), s('INTC','Intel'), s('AVGO','Broadcom')] },
  { key: 'meme', name: '🤖 Meme Lord', picks: () => [
    s('GME','GameStop'), s('AMC','AMC Entertainment'), s('PLTR','Palantir'), s('HOOD','Robinhood'), s('COIN','Coinbase')] },
  { key: 'gold', name: '🤖 Gold Bug Gary', picks: () => [
    s('GLD','SPDR Gold Shares','etf'), s('SLV','iShares Silver','etf'), s('GDX','VanEck Gold Miners','etf'), s('NEM','Newmont')] },
  { key: 'banks', name: '🤖 Big Bank Brenda', picks: () => [
    s('JPM','JPMorgan Chase'), s('BAC','Bank of America'), s('GS','Goldman Sachs'), s('MS','Morgan Stanley'), s('WFC','Wells Fargo')] }
];

// Same random picks every time for a given quarter (seeded by competition id)
function randomPicks(comp, n) {
  var pool = RANDOM_POOL.slice(), out = [], seed = comp.id * 9301 + 49297;
  while (out.length < n && pool.length) {
    seed = (seed * 9301 + 49297) % 233280;
    var i = Math.floor(seed / 233280 * pool.length);
    out.push(s(pool.splice(i, 1)[0], ''));
  }
  out.forEach(p => { p.name = p.symbol; });
  return out;
}

// Top holdings of the latest NoBull Index week (falls back to a fixed list)
function nbiTopHoldings(n) {
  try {
    var w = db.prepare('SELECT holdings_json FROM nbi_weeks ORDER BY effective_date DESC LIMIT 1').get();
    if (w) {
      return JSON.parse(w.holdings_json).sort((a, b) => b.weight - a.weight).slice(0, n)
        .map(h => s(h.symbol, h.company || h.symbol, /^(SIVR|GLD|SLV)$/.test(h.symbol) ? 'etf' : 'stock'));
    }
  } catch (e) { /* table may not exist yet */ }
  return [s('MU','Micron'), s('CEG','Constellation Energy'), s('NVDA','NVIDIA'), s('V','Visa'), s('TSM','Taiwan Semiconductor'), s('TT','Trane')];
}

function ensureBotUsers() {
  return BOTS.map(function(b) {
    var username = 'bot_' + b.key + '@nobull.bot';
    var u = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (!u) {
      var hash = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10); // nobody can log in as a bot
      var r = db.prepare('INSERT INTO users (username, password_hash, display_name, is_bot) VALUES (?, ?, ?, 1)').run(username, hash, b.name);
      u = { id: r.lastInsertRowid };
    } else {
      db.prepare('UPDATE users SET display_name = ?, is_bot = 1 WHERE id = ?').run(b.name, u.id);
    }
    return { bot: b, userId: u.id };
  });
}

// Give every bot its picks in each drafting competition (once per quarter).
// Entry price starts pending (0); the price job fills it, and lock day resets it like everyone else's.
function draftBots() {
  var comps = db.prepare("SELECT * FROM competitions WHERE status = 'drafting'").all();
  if (!comps.length) return;
  var bots = ensureBotUsers();
  comps.forEach(function(comp) {
    bots.forEach(function(entry) {
      var has = db.prepare('SELECT COUNT(*) n FROM picks WHERE user_id = ? AND competition_id = ?').get(entry.userId, comp.id).n;
      if (has > 0) return;
      var picks = entry.bot.picks(comp).slice(0, 10);
      var ins = db.prepare('INSERT OR IGNORE INTO picks (user_id, competition_id, symbol, name, type, entry_price, current_price, locked) VALUES (?, ?, ?, ?, ?, 0, 0, 1)');
      picks.forEach(p => ins.run(entry.userId, comp.id, p.symbol, p.name, p.type));
      console.log('Bots: ' + entry.bot.name + ' drafted ' + picks.length + ' picks for ' + comp.name);
    });
  });
}

module.exports = { draftBots, BOTS };
