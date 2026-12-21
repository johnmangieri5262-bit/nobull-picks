// jobs/boxSync.js — Reads the weekly workbook from Box and updates the site's figures.
//
// Railway settings: BOX_CLIENT_ID, BOX_CLIENT_SECRET (from the Box app) and BOX_FILE_ID (the number in
// the file's Box address). The admin then clicks "Connect Box" and signs in on Box's own page; the site
// never sees the Box password. Box returns a refresh token that is replaced on every use and expires
// after 60 days unused, so the weekly run keeps the connection alive.
const crypto = require('crypto');
const db = require('../database');
const nbiData = require('./nbiData');

const API = process.env.BOX_API_URL || 'https://api.box.com';
const AUTHORIZE = process.env.BOX_AUTHORIZE_URL || 'https://account.box.com/api/oauth2/authorize';
const MAX_BYTES = 40 * 1024 * 1024;

db.exec('CREATE TABLE IF NOT EXISTS box_sync (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
const get = key => { const r = db.prepare('SELECT value FROM box_sync WHERE key = ?').get(key); return r ? r.value : null; };
const set = (key, value) => db.prepare('INSERT INTO box_sync (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

function config() {
  const c = { BOX_CLIENT_ID: process.env.BOX_CLIENT_ID, BOX_CLIENT_SECRET: process.env.BOX_CLIENT_SECRET, BOX_FILE_ID: process.env.BOX_FILE_ID };
  Object.keys(c).forEach(k => { c[k] = (c[k] || '').trim(); });
  return { id: c.BOX_CLIENT_ID, secret: c.BOX_CLIENT_SECRET, file: c.BOX_FILE_ID, missing: Object.keys(c).filter(k => !c[k]) };
}
function redirectUri() {
  if (process.env.BOX_REDIRECT_URI) return process.env.BOX_REDIRECT_URI;
  const host = process.env.RAILWAY_PUBLIC_DOMAIN;
  return (host ? 'https://' + host : 'http://localhost:' + (process.env.PORT || 3000)) + '/api/box/callback';
}

// The refresh token is stored encrypted, so a copy of the database alone can't open Box
const cipherKey = () => crypto.createHash('sha256').update('box-token:' + config().secret).digest();
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', cipherKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function unseal(sealed) {
  try {
    const b = Buffer.from(sealed, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', cipherKey(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return null; } // the Box secret changed: connect again
}
function refreshToken() { const t = get('refresh_token'); return t && config().secret ? unseal(t) : null; }

async function tokenRequest(params) {
  const c = config();
  const res = await fetch(API + '/oauth2/token', {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.assign({ client_id: c.id, client_secret: c.secret }, params))
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token || !j.refresh_token) {
    const err = new Error(j.error === 'invalid_grant' ? 'Box needs you to connect again on the admin page.' : 'Box sign-in failed (' + (j.error || 'HTTP ' + res.status) + ').');
    err.expired = j.error === 'invalid_grant';
    throw err;
  }
  set('refresh_token', seal(j.refresh_token)); // the old one stops working now, so save before anything else
  return j.access_token;
}

// ---------- connecting ----------
let pending = null; // one-time value proving the Box redirect was started by an admin
function connectUrl() {
  const c = config();
  if (c.missing.length) throw new Error('Missing in Railway: ' + c.missing.join(', '));
  pending = { state: crypto.randomBytes(24).toString('hex'), expires: Date.now() + 10 * 60 * 1000 };
  return AUTHORIZE + '?' + new URLSearchParams({ response_type: 'code', client_id: c.id, redirect_uri: redirectUri(), state: pending.state });
}
async function finishConnect(code, state) {
  const ok = pending && code && state === pending.state && Date.now() < pending.expires;
  if (!ok) throw new Error('unknown or expired sign-in');
  pending = null;
  await tokenRequest({ grant_type: 'authorization_code', code: code, redirect_uri: redirectUri() });
}

// ---------- updating ----------
async function boxGet(path, token) {
  const res = await fetch(API + '/2.0' + path, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(120000) });
  if (res.status === 404 || res.status === 403) throw new Error('Box could not open the file. Check that it still exists and that the connected account can see it.');
  if (!res.ok) throw new Error('Box returned an error (HTTP ' + res.status + ').');
  return res;
}

async function update() {
  const c = config();
  if (c.missing.length) throw new Error('Not set up yet. Missing in Railway: ' + c.missing.join(', ') + '.');
  const saved = refreshToken();
  if (!saved) throw new Error('Box is not connected. Connect it on the admin page.');
  const token = await tokenRequest({ grant_type: 'refresh_token', refresh_token: saved });

  const id = encodeURIComponent(c.file);
  const info = await (await boxGet('/files/' + id + '?fields=name,size', token)).json();
  if (!/\.xlsx$/i.test(info.name || '')) throw new Error('The Box file is not an .xlsx workbook.');
  if (info.size > MAX_BYTES) throw new Error('The Box file is too large (' + Math.round(info.size / 1048576) + ' MB).');
  const bytes = Buffer.from(await (await boxGet('/files/' + id + '/content', token)).arrayBuffer());

  const wb = await nbiData.openWorkbook(bytes).catch(() => { throw new Error('The Box file could not be read as an Excel workbook.'); });
  const before = nbiData.load('bm_dashboard');
  const dash = await nbiData.parseBmDashboard(wb, info.name);
  let message = 'Dashboard updated, as of ' + dash.as_of + ' (' + dash.sp500_companies + ' S&P 500 companies, ' + dash.nbi_companies + ' NBI companies).';
  if (before && before.as_of === dash.as_of) message += ' The date in the file is the same as last time.';
  if (wb.getWorksheet('Inputs')) {
    try { const m = await nbiData.parseOwnerModel(wb, info.name); message += ' Company financials updated (' + m.companies + ' companies).'; }
    catch (e) { message += ' Company financials were not updated: ' + e.message; }
  } else message += ' No Inputs tab in the file, so company financials stay as they were.';
  return message;
}

let running = null;
function run(trigger) {
  if (running) return running; // two runs at once would use up each other's Box token
  running = update()
    .then(message => ({ ok: true, message }), err => {
      if (err.expired) db.prepare("DELETE FROM box_sync WHERE key = 'refresh_token'").run();
      return { ok: false, message: err.message };
    })
    .then(r => {
      const last = Object.assign({ at: new Date().toISOString(), trigger: trigger }, r);
      set('last', JSON.stringify(last));
      console.log('Box update (' + trigger + '): ' + (r.ok ? 'ok. ' : 'FAILED. ') + r.message);
      return last;
    })
    .finally(() => { running = null; });
  return running;
}

// Called hourly from 6 to 10 am on Wednesdays; does nothing once that morning's run has worked
const nyDay = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
async function runWeekly(now) {
  now = now || new Date();
  if (config().missing.length || !get('refresh_token')) return null; // not set up yet
  const done = get('last_weekly');
  if (done && done === nyDay(now)) return null;
  const r = await run('weekly');
  if (r.ok) set('last_weekly', nyDay(now));
  return r;
}

function status() {
  const c = config(), last = get('last');
  return { configured: !c.missing.length, missing: c.missing, connected: !!refreshToken(), redirect_uri: redirectUri(), last: last ? JSON.parse(last) : null };
}

module.exports = { connectUrl, finishConnect, run, runWeekly, status };
