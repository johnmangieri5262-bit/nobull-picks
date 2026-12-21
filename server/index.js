// index.js — NoBull Picks Server
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const http = require('http');
const rateLimit = require('express-rate-limit');
const path = require('path');
const cron = require('node-cron');

const db = require('./database');
const authRoutes = require('./routes/auth');
const competitionsRoutes = require('./routes/competitions');
const picksRoutes = require('./routes/picks');
const leaguesRoutes = require('./routes/leagues');
const adminRoutes = require('./routes/admin');
const { initWebSocket, broadcastLeaderboard, broadcastPriceUpdate, broadcastStatusChange, getStats } = require('./websocket');
const { fetchPrices, getPrice } = require('./jobs/fetchPrices');
const { runQuarterCalendar } = require('./jobs/quarters');
const nbiPerf = require('./jobs/nbiPerformance');
const boxSync = require('./jobs/boxSync');

// Competitions, picks and leagues are retired (data is kept in the database).
// Set COMPETITIONS_ENABLED=true in Railway to switch them back on.
const COMPETITIONS_ENABLED = process.env.COMPETITIONS_ENABLED === 'true';
const { syncNbi } = require('./jobs/nbiTracker');

// Auto-seed NoBull Official picks
async function seedOfficialPicks() {
  try {
    var existing = db.prepare("SELECT id FROM users WHERE username = 'nobull_official'").get();
    if (existing) return; // Already seeded

    var bcrypt = require('bcrypt');
    var hash = bcrypt.hashSync(process.env.NOBULL_OFFICIAL_PW || require('crypto').randomBytes(24).toString('base64url'), 10);
    var result = db.prepare("INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)").run('nobull_official', 'NoBull Official', hash);
    var userId = result.lastInsertRowid;
    console.log('Created NoBull Official user, id=' + userId);

    var comp = db.prepare("SELECT * FROM competitions WHERE status IN ('drafting', 'active') ORDER BY id DESC LIMIT 1").get();
    if (!comp) { console.log('No competition for official picks'); return; }

    var https = require('https');
    var FINNHUB_KEY = require('./config').FINNHUB_KEY;

    function fetchPrice(symbol) {
      return new Promise(function(resolve) {
        var parts = ['https://finnhub.io/api/v1/quote?symbol=', encodeURIComponent(symbol), String.fromCharCode(38), 'tok', 'en=', FINNHUB_KEY];
        var url = parts.join('');
        https.get(url, function(res) {
          var data = '';
          res.on('data', function(chunk) { data += chunk; });
          res.on('end', function() {
            try { var j = JSON.parse(data); resolve(j.c > 0 ? j.c : (j.pc > 0 ? j.pc : 0)); }
            catch(e) { resolve(0); }
          });
        }).on('error', function() { resolve(0); });
      });
    }

    var picks = [
      { symbol: 'AMZN', name: 'Amazon.com Inc.', type: 'stock' },
      { symbol: 'CEG', name: 'Constellation Energy', type: 'stock' },
      { symbol: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
      { symbol: 'NVDA', name: 'NVIDIA Corp.', type: 'stock' },
      { symbol: 'TSM', name: 'Taiwan Semiconductor', type: 'stock' },
      { symbol: 'TJX', name: 'TJX Companies', type: 'stock' }
    ];

    for (var i = 0; i < picks.length; i++) {
      var p = picks[i];
      var price = await fetchPrice(p.symbol);
      if (price > 0) {
        db.prepare('INSERT INTO picks (user_id, competition_id, symbol, name, type, entry_price, current_price, locked) VALUES (?, ?, ?, ?, ?, ?, ?, 1)').run(userId, comp.id, p.symbol, p.name, p.type, price, price);
        console.log('  Official pick: ' + p.symbol + ' @ $' + price.toFixed(2));
      }
      await new Promise(function(r) { setTimeout(r, 1200); });
    }
    console.log('NoBull Official picks seeded!');
  } catch(err) {
    console.error('seedOfficialPicks error:', err.message);
  }
}

if (COMPETITIONS_ENABLED) seedOfficialPicks();
require('./secureDefaults').secureDefaultAccounts();

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

// ==================== MIDDLEWARE ====================
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true
}));
app.use(express.json());

// Rate limiting, per visitor. Behind Railway's proxy every request shares one socket address,
// so use the visitor address Railway passes along.
const visitorKey = req => req.headers['x-real-ip'] || req.ip;
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  keyGenerator: visitorKey,
  max: 100,
  message: { error: 'Too many requests, try again later' }
});
app.use('/api/', apiLimiter);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  keyGenerator: visitorKey,
  max: 20,
  message: { error: 'Too many auth attempts, try again later' }
});
app.use('/api/auth/', authLimiter);

// ==================== API ROUTES ====================
// The site is open to everyone; only the admin page logs in, so new accounts are closed.
if (!COMPETITIONS_ENABLED) app.post('/api/auth/register', (req, res) => res.status(403).json({ error: 'The site is open to everyone. No account needed.' }));
app.use('/api/auth', authRoutes);
app.use('/api/box', require('./routes/box'));
app.use('/api/competitions', competitionsRoutes);
app.use('/api/nbi', require('./routes/nbi'));
if (COMPETITIONS_ENABLED) {
  app.use('/api/picks', picksRoutes);
  app.use('/api/official', require('./routes/official'));
  app.use('/api/leagues', leaguesRoutes);
}
app.use('/api/admin', adminRoutes);


// Health check
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    websocket: getStats()
  });
});

// ==================== SERVE FRONTEND ====================
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// ==================== SCHEDULED JOBS ====================
// Quarterly calendar: create next quarter, open drafting, lock at quarter start, end + freeze results
function updateCompetitionStatuses() {
  return runQuarterCalendar(getPrice);
}

if (COMPETITIONS_ENABLED) {
  // Run status check every hour
  cron.schedule('0 * * * *', () => {
    console.log('Running competition status check...');
    updateCompetitionStatuses();
  });

  // Fetch prices on a schedule
  const priceCron = process.env.PRICE_CRON || '*/5 13-21 * * 1-5';
  cron.schedule(priceCron, () => {
    fetchPrices().then(() => {
      const activeComps = db.prepare("SELECT id FROM competitions WHERE status = 'active'").all();
      activeComps.forEach(c => broadcastLeaderboard(c.id));
    }).catch(err => console.error('Price fetch failed:', err.message));

  });

  // Crypto prices every 15 min on weekends
  cron.schedule('*/15 * * * 0,6', () => {
    fetchPrices().then(() => {
      const activeComps = db.prepare("SELECT id FROM competitions WHERE status = 'active'").all();
      activeComps.forEach(c => broadcastLeaderboard(c.id));
    }).catch(err => console.error('Weekend price fetch failed:', err.message));

  });
}

// NBI $100 tracker: check for a new weekly allocation every 30 min on weekdays during market hours (UTC)
cron.schedule('*/30 13-21 * * 1-5', () => { syncNbi(); });

// NBI performance: closing snapshot (runs after 4pm New York; extra runs are no-ops)
cron.schedule('*/15 20-23 * * 1-5', () => { nbiPerf.recordDailySnapshot(); });

// Weekly dashboard from Box: Wednesdays 6 am New York time, retried hourly until 10 am if it fails
cron.schedule('0 6-10 * * 3', () => { boxSync.runWeekly(); }, { timezone: 'America/New_York' });

// ==================== STARTUP ====================
initWebSocket(server);
server.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════════╗
  ║   NoBull Picks Server                   ║
  ║   HTTP + WebSocket on :${PORT}             ║
  ╚══════════════════════════════════════════╝
  `);
  
  if (COMPETITIONS_ENABLED) updateCompetitionStatuses();
  syncNbi();
  nbiPerf.recordDailySnapshot();
});

module.exports = app;
