// jobs/nbiData.js — Reads the two NoBull workbooks uploaded on the admin page, plus the S&P 500 form.
//
//  1. NBI Owner Financial Model (.xlsx), "Inputs" tab: each company's revenue, net income and free
//     cash flow for FY-2, FY-1, FY0 and LTM, market cap and forward P/E and P/S (for NTM estimates).
//  2. NB Index BM Dashboard (.xlsx), weekly: S&P 500 company screen ("SPX Medians"), NBI valuation
//     ("BM"), growth ("Finance Model"), prices and market caps ("NBS Data"), "3yr averages", "Cash Flow".
//  3. S&P 500 per-share figures (EPS, sales per share) typed in on the admin page — optional.
const ExcelJS = require('exceljs');
const db = require('../database');

db.exec(`CREATE TABLE IF NOT EXISTS nbi_inputs (
  kind TEXT PRIMARY KEY,           -- 'owner_model' | 'bm_dashboard' | 'sp500'
  data_json TEXT NOT NULL,
  filename TEXT,
  uploaded_at TEXT DEFAULT (datetime('now'))
)`);

function save(kind, data, filename) {
  db.prepare(`INSERT INTO nbi_inputs (kind, data_json, filename, uploaded_at) VALUES (?, ?, ?, datetime('now'))
              ON CONFLICT(kind) DO UPDATE SET data_json = excluded.data_json, filename = excluded.filename, uploaded_at = excluded.uploaded_at`)
    .run(kind, JSON.stringify(data), filename || null);
}
function load(kind) {
  var r = db.prepare('SELECT data_json, filename, uploaded_at FROM nbi_inputs WHERE kind = ?').get(kind);
  if (!r) return null;
  var d = JSON.parse(r.data_json); d._filename = r.filename; d._uploaded_at = r.uploaded_at;
  return d;
}

// ---------- cell helpers ----------
function raw(cell) {
  var v = cell && cell.value;
  if (v && typeof v === 'object') {
    if ('result' in v) v = v.result;                 // formula: use the value Excel saved
    else if (v.richText) v = v.richText.map(function(t) { return t.text; }).join('');
    else if (v instanceof Date) return v;
    else if ('text' in v) v = v.text;
  }
  return v;
}
function num(cell) {
  var v = raw(cell);
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') { var n = parseFloat(v.replace(/[,$%]/g, '')); if (isFinite(n) && /^-?[\d,.$%]+$/.test(v.trim())) return n; }
  return null;
}
function str(cell) { var v = raw(cell); return v == null ? '' : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v)).trim(); }
function dateStr(cell) {
  var v = raw(cell);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return v == null ? null : String(v);
}
function norm(t) { return String(t || '').toUpperCase().replace(/[.\-\s]/g, ''); } // BRK.B / BRKB / BRK-B -> BRKB
function finnhubSymbol(t) { var n = norm(t); return n === 'BRKB' ? 'BRK.B' : n; }

// Read a table: header row (found by a header cell's text), then rows until the key column is empty.
function readTable(ws, headerRow, keyCol, stopAt) {
  var headers = {};
  ws.getRow(headerRow).eachCell({ includeEmpty: false }, function(cell, col) { headers[col] = str(cell); });
  var rows = [];
  for (var r = headerRow + 1; r <= ws.rowCount; r++) {
    var key = str(ws.getRow(r).getCell(keyCol));
    if (!key || (stopAt && stopAt.test(key))) break;
    rows.push({ row: r, get: function(rr) { return function(col) { return ws.getRow(rr).getCell(col); }; }(r) });
  }
  return { headers: headers, rows: rows };
}
function findCol(headers, re) { for (var c in headers) if (re.test(headers[c])) return +c; return null; }
function findHeaderRows(ws, col, text) {
  var out = [];
  for (var r = 1; r <= Math.min(ws.rowCount, 400); r++) if (str(ws.getRow(r).getCell(col)).toLowerCase() === text.toLowerCase()) out.push(r);
  return out;
}

// Accepts the file's bytes, or a workbook that is already open (the Box update reads one file twice)
async function openWorkbook(src) {
  if (src instanceof ExcelJS.Workbook) return src;
  var wb = new ExcelJS.Workbook(); await wb.xlsx.load(src); return wb;
}

// ---------- 1. Owner Financial Model ----------
async function parseOwnerModel(buffer, filename) {
  var wb = await openWorkbook(buffer);
  var ws = wb.getWorksheet('Inputs');
  if (!ws) throw new Error('No "Inputs" tab found. Is this the NBI Owner Financial Model?');
  var hr = findHeaderRows(ws, 1, 'Ticker')[0];
  if (!hr) throw new Error('Could not find the "Ticker" header on the Inputs tab.');
  var t = readTable(ws, hr, 1, /^total/i);
  var H = t.headers;
  var col = {
    company: findCol(H, /^company/i), segment: findCol(H, /^segment/i), alloc: findCol(H, /allocation/i),
    mcap: findCol(H, /market cap/i), fpe: findCol(H, /fwd p\/e/i), fps: findCol(H, /fwd p\/s/i),
    asof: findCol(H, /data as of/i), fy: findCol(H, /fy end/i),
    rev: [findCol(H, /revenue fy-2/i), findCol(H, /revenue fy-1/i), findCol(H, /revenue fy0/i)],
    ni: [findCol(H, /net income fy-2/i), findCol(H, /net income fy-1/i), findCol(H, /net income fy0/i)],
    fcf: [findCol(H, /fcf fy-2/i), findCol(H, /fcf fy-1/i), findCol(H, /fcf fy0/i)],
    ltmRev: findCol(H, /ltm revenue/i), ltmNi: findCol(H, /ltm net income/i), ltmFcf: findCol(H, /ltm fcf/i)
  };
  var missing = Object.keys(col).filter(function(k) { return col[k] == null || (Array.isArray(col[k]) && col[k].some(function(x) { return x == null; })); });
  if (missing.length) throw new Error('Inputs tab is missing columns: ' + missing.join(', '));
  var companies = t.rows.map(function(r) {
    var g = r.get, ticker = str(g(1));
    var mcapB = num(g(col.mcap)), fpe = num(g(col.fpe)), fps = num(g(col.fps));
    var n3 = function(cols) { return cols.map(function(c) { return num(g(c)); }); };
    return {
      ticker: ticker, symbol: finnhubSymbol(ticker), company: str(g(col.company)), segment: str(g(col.segment)),
      model_alloc: num(g(col.alloc)), mcap_mm: mcapB != null ? mcapB * 1000 : null, fwd_pe: fpe, fwd_ps: fps,
      as_of: str(g(col.asof)), fy_end: str(g(col.fy)),
      rev: n3(col.rev), ni: n3(col.ni), fcf: n3(col.fcf),
      ltm: { rev: num(g(col.ltmRev)), ni: num(g(col.ltmNi)), fcf: num(g(col.ltmFcf)) },
      // NTM estimates implied from forward multiples, as in the model: market cap / forward multiple
      ntm: { rev: mcapB && fps ? mcapB * 1000 / fps : null, ni: mcapB && fpe ? mcapB * 1000 / fpe : null }
    };
  }).filter(function(c) { return c.ticker; });
  if (companies.length < 5) throw new Error('Only found ' + companies.length + ' companies on the Inputs tab.');
  var data = { allocation_date: str(ws.getCell('B3')), companies: companies };
  save('owner_model', data, filename);
  return { companies: companies.length, allocation_date: data.allocation_date };
}

// ---------- 2. BM Dashboard ----------
function median(a) { var s = a.filter(function(x) { return x != null && isFinite(x); }).sort(function(x, y) { return x - y; }); if (!s.length) return null; var m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function mean(a) { var s = a.filter(function(x) { return x != null && isFinite(x); }); return s.length ? s.reduce(function(p, x) { return p + x; }, 0) / s.length : null; }

async function parseBmDashboard(buffer, filename) {
  var wb = await openWorkbook(buffer);
  var need = ['SPX Medians', 'BM', 'Finance Model', 'NBS Data'];
  var missingSheets = need.filter(function(n) { return !wb.getWorksheet(n); });
  if (missingSheets.length) throw new Error('Missing tabs: ' + missingSheets.join(', ') + '. Is this the NB Index BM Dashboard?');
  var nbi = {}; function co(t) { var k = norm(t); if (!nbi[k]) nbi[k] = { ticker: String(t || '').trim() }; return nbi[k]; }

  // S&P 500 screen: one row per company
  var spx = wb.getWorksheet('SPX Medians');
  var shr = findHeaderRows(spx, 1, 'Ticker')[0];
  var st = readTable(spx, shr, 1);
  var c = { evL: findCol(st.headers, /ev\/ebitda \(ltm\)/i), ev3: findCol(st.headers, /ev\/ebitda \(3y/i), rg: findCol(st.headers, /revenues.*fq1e/i), eg: findCol(st.headers, /ebitda.*fq1e/i) };
  var spRows = {}, cols = { ev_ltm: [], ev_3y: [], rev_growth_nq: [], ebitda_growth_nq: [] };
  st.rows.forEach(function(r) {
    var x = { ev_ltm: num(r.get(c.evL)), ev_3y: num(r.get(c.ev3)), rev_growth_nq: num(r.get(c.rg)), ebitda_growth_nq: num(r.get(c.eg)) };
    spRows[norm(str(r.get(1)))] = x;
    Object.keys(cols).forEach(function(k) { cols[k].push(x[k]); });
  });
  var sp = { companies: st.rows.length, as_of: dateStr(spx.getCell('I8')), median: {}, mean: {} };
  Object.keys(cols).forEach(function(k) { sp.median[k] = median(cols[k]); sp.mean[k] = mean(cols[k]); });

  // BM: NBI valuation
  var bm = wb.getWorksheet('BM'); var bhr = findHeaderRows(bm, 5, 'Ticker')[0];
  if (bhr) {
    var bt = readTable(bm, bhr, 5), B = bt.headers;
    var bc = { pe: findCol(B, /^p\/e \(ntm\)/i), pe3: findCol(B, /^p\/e \(3y/i), peg: findCol(B, /^peg \(ntm\)/i), evN: findCol(B, /ev\/ebitda \(ntm\)/i), ev3: findCol(B, /ev\/ebitda \(3y/i), hi: findCol(B, /52w/i), eg: findCol(B, /ebitda.*fq1e/i) };
    bt.rows.forEach(function(r) {
      var o = co(str(r.get(5)));
      o.name = str(r.get(6)); o.pe_ntm = num(r.get(bc.pe)); o.pe_3y = num(r.get(bc.pe3)); o.peg_ntm = num(r.get(bc.peg));
      o.ev_ntm = num(r.get(bc.evN)); o.ev_3y = num(r.get(bc.ev3)); o.below_high = num(r.get(bc.hi)); o.ebitda_growth_nq = num(r.get(bc.eg));
    });
  }
  // Finance Model: growth (first table after each "Ticker" header)
  var fm = wb.getWorksheet('Finance Model');
  findHeaderRows(fm, 1, 'Ticker').forEach(function(h) {
    // skip the z-score tables: they sit right under a row of column numbers
    if (str(fm.getRow(h - 1).getCell(3)) === '1') return;
    readTable(fm, h, 1).rows.forEach(function(r) {
      var o = co(str(r.get(1)));
      if (o.rev_growth_nq != null) return;
      o.rev_growth_lastq = num(r.get(3)); o.rev_growth_2y = num(r.get(4)); o.rev_growth_nq = num(r.get(5));
      if (o.ebitda_growth_nq == null) o.ebitda_growth_nq = num(r.get(8));
      o.roic_ltm = num(r.get(9)); o.fcf_margin = num(r.get(12));
    });
  });
  // NBS Data: price and market cap (gives shares outstanding = market cap / price)
  var nd = wb.getWorksheet('NBS Data'); var nhr = findHeaderRows(nd, 1, 'Ticker')[0];
  var nbsDate = dateStr(nd.getCell('C4'));
  if (nhr) {
    var nt = readTable(nd, nhr, 1), N = nt.headers;
    var nc = { price: findCol(N, /^price/i), wk: findCol(N, /1 week/i), ytd: findCol(N, /^ytd/i), cap: findCol(N, /cap/i), hi: findCol(N, /high/i) };
    nt.rows.forEach(function(r) {
      var o = co(str(r.get(1)));
      o.price = num(r.get(nc.price)); o.mcap_mm = num(r.get(nc.cap)); o.week_change = num(r.get(nc.wk)); o.ytd = num(r.get(nc.ytd));
      if (o.below_high == null) o.below_high = num(r.get(nc.hi));
      if (o.price > 0 && o.mcap_mm > 0) o.shares_out_mm = o.mcap_mm / o.price;
    });
  }
  // 3yr averages and Cash Flow (optional)
  var ty = wb.getWorksheet('3yr averages');
  if (ty) {
    var tt = readTable(ty, 1, 1), T = tt.headers;
    var tc = { rc: findCol(T, /revenues.*cagr/i), ec: findCol(T, /ebitda.*cagr/i), em: findCol(T, /ebitda margin/i), roic: findCol(T, /roic/i) };
    tt.rows.forEach(function(r) {
      var t = str(r.get(1)); if (!t || /equity/i.test(t)) return;
      var o = co(t); o.rev_cagr_3y = num(r.get(tc.rc)); o.ebitda_cagr_3y = num(r.get(tc.ec)); o.ebitda_margin_3y = num(r.get(tc.em)); o.roic_3y = num(r.get(tc.roic));
    });
  }
  var cf = wb.getWorksheet('Cash Flow');
  if (cf) {
    var chr = findHeaderRows(cf, 2, 'Ticker')[0];
    if (chr) {
      var ct = readTable(cf, chr, 2), C = ct.headers;
      var cc = { roic: findCol(C, /roic/i), fcf: findCol(C, /^fcf/i), div: findCol(C, /dividends/i), buy: findCol(C, /repurchase/i) };
      ct.rows.forEach(function(r) {
        var o = co(str(r.get(2)));
        if (o.roic_ltm == null) o.roic_ltm = num(r.get(cc.roic));
        o.fcf_ltm_mm = num(r.get(cc.fcf)); o.dividends_mm = num(r.get(cc.div)); o.buybacks_mm = num(r.get(cc.buy));
      });
    }
  }
  // NBI companies' own S&P-basis figures (same source as the S&P median) where they are S&P 500 members
  Object.keys(nbi).forEach(function(k) {
    if (!/^[A-Z]{1,6}$/.test(k)) { delete nbi[k]; return; }   // drop stray rows (numbers, labels)
    if (spRows[k]) nbi[k].spx = spRows[k];
  });

  // Never replace good figures with a half-empty sheet
  if (sp.companies < 400 || sp.median.ev_ltm == null || Object.keys(nbi).length < 5) {
    throw new Error('The dashboard looks incomplete (' + sp.companies + ' S&P 500 companies, ' + Object.keys(nbi).length + ' NBI companies). Nothing was changed.');
  }

  var data = { as_of: sp.as_of || nbsDate, prices_as_of: nbsDate, sp500: sp, nbi: nbi };
  save('bm_dashboard', data, filename);
  return { as_of: data.as_of, sp500_companies: sp.companies, nbi_companies: Object.keys(nbi).length, sp500_median: sp.median };
}

// ---------- 3. S&P 500 per-share form ----------
function saveSp500(body, spyPrice) {
  function n(v) { var x = parseFloat(v); return isFinite(x) ? x : null; }
  var periods = ['fy2', 'fy1', 'fy0', 'ltm', 'ntm'];
  var d = { as_of: String(body.as_of || '').slice(0, 10), level: n(body.level), spy_at_entry: spyPrice || null, eps: {}, sps: {}, labels: {} };
  periods.forEach(function(p) {
    d.eps[p] = n(body.eps && body.eps[p]); d.sps[p] = n(body.sps && body.sps[p]);
    d.labels[p] = String((body.labels && body.labels[p]) || '').slice(0, 20);
  });
  if (!(d.level > 0)) throw new Error('Enter the S&P 500 index level on that date.');
  if (!(d.eps.ltm > 0)) throw new Error('Enter at least the last-12-month EPS.');
  save('sp500', d, null);
  return d;
}

module.exports = { openWorkbook, parseOwnerModel, parseBmDashboard, saveSp500, load, norm, finnhubSymbol };
