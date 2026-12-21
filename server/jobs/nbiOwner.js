// jobs/nbiOwner.js — Owner's Scorecard: the business the NBI account owns, compared with the S&P 500.
// Mirrors the NBI Owner Financial Model: "Consolidated", "Profit per $100" and "Owner's Account" tabs,
// plus NBI vs S&P 500 medians from the BM Dashboard.
const data = require('./nbiData');

const PERIODS = ['fy2', 'fy1', 'fy0', 'ltm', 'ntm'];
const PIDX = { fy2: 0, fy1: 1, fy0: 2 };

function val(c, metric, p) {           // company figure in $MM
  if (p in PIDX) return c[metric][PIDX[p]];
  return c[p] ? c[p][metric] : null;
}
function growthRow(row) {             // y/y growth along FY-2 -> FY-1 -> FY0, and LTM -> NTM
  return { fy1: g(row.fy2, row.fy1), fy0: g(row.fy1, row.fy0), ntm: g(row.ltm, row.ntm) };
  function g(a, b) { return a > 0 && b != null ? (b / a - 1) * 100 : null; }
}
function marginRow(t) {               // net margin per period, from sales and profit owned
  var o = {};
  PERIODS.forEach(function(p) { if (t.rev[p] > 0 && t.ni[p] != null) o[p] = t.ni[p] / t.rev[p] * 100; });
  return o;
}
function median(a) { var s = a.filter(function(x) { return x != null && isFinite(x); }).sort(function(x, y) { return x - y; }); if (!s.length) return null; var m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// live = { prices, positions (symbol -> {shares, cost}), week (current holdings with weight), invested, spyShares, spyInvested }
function scorecard(live) {
  var model = data.load('owner_model'), bm = data.load('bm_dashboard'), sp = data.load('sp500');
  var out = { inputs: {
    owner_model: model ? { uploaded_at: model._uploaded_at, filename: model._filename, companies: model.companies.length } : null,
    bm_dashboard: bm ? { uploaded_at: bm._uploaded_at, filename: bm._filename, as_of: bm.as_of } : null,
    sp500: sp ? { as_of: sp.as_of, labels: sp.labels } : null
  } };
  var spy = live.prices.SPY > 0 ? live.prices.SPY : null;
  // S&P 500 level today, moved with SPY since the form was filled in
  var spLevel = sp && sp.level > 0 ? (sp.spy_at_entry && spy ? sp.level * spy / sp.spy_at_entry : sp.level) : null;

  function sharesOut(c) {               // millions of shares
    var b = bm && bm.nbi[data.norm(c.ticker)];
    if (b && b.shares_out_mm > 0) return b.shares_out_mm;
    var px = live.prices[c.symbol];
    return c.mcap_mm > 0 && px > 0 ? c.mcap_mm / px : null;   // fallback: model market cap / today's price
  }
  function mcapNow(c) { var so = sharesOut(c), px = live.prices[c.symbol]; return so && px > 0 ? so * px : c.mcap_mm; }

  if (model) {
    var cos = model.companies;
    // ----- 1. Owner's Account: every weekly $100 buy, still held -----
    var acct = { invested: 0, owned: { rev: {}, ni: {}, fcf: {} }, covered_symbols: 0 };
    cos.forEach(function(c) {
      var p = live.positions[c.symbol]; if (!p || !(p.shares > 0)) return;
      var so = sharesOut(c); if (!so) return;
      var own = p.shares / (so * 1e6);                 // fraction of the company owned
      acct.invested += p.cost; acct.covered_symbols++;
      ['rev', 'ni', 'fcf'].forEach(function(m) {
        PERIODS.forEach(function(per) {
          var v = val(c, m, per); if (v == null) return;
          acct.owned[m][per] = (acct.owned[m][per] || 0) + own * v * 1e6;   // $ per year
        });
      });
    });
    acct.total_invested = live.invested;
    acct.per100 = { ni_ltm: acct.invested ? acct.owned.ni.ltm / acct.invested * 100 : null, ni_ntm: acct.invested ? acct.owned.ni.ntm / acct.invested * 100 : null };
    acct.ni_growth_ntm_pct = acct.owned.ni.ltm > 0 ? (acct.owned.ni.ntm / acct.owned.ni.ltm - 1) * 100 : null;
    if (sp && spLevel && live.spyShares && spy) {
      var spyVal = live.spyShares * spy, frac = spyVal / spLevel;   // "index units" owned
      acct.sp500 = { invested: live.spyInvested, value: spyVal,
        ni_ltm: sp.eps.ltm != null ? frac * sp.eps.ltm : null, ni_ntm: sp.eps.ntm != null ? frac * sp.eps.ntm : null,
        rev_ltm: sp.sps.ltm != null ? frac * sp.sps.ltm : null };
      acct.sp500.per100 = { ni_ltm: acct.sp500.ni_ltm != null ? acct.sp500.ni_ltm / live.spyInvested * 100 : null,
                            ni_ntm: acct.sp500.ni_ntm != null ? acct.sp500.ni_ntm / live.spyInvested * 100 : null };
      acct.sp500.ni_growth_ntm_pct = sp.eps.ltm > 0 && sp.eps.ntm != null ? (sp.eps.ntm / sp.eps.ltm - 1) * 100 : null;
    }
    out.account = acct;

    // ----- 2. Per $100 at this week's allocation (26 companies) -----
    var wsum = 0, per100 = { rev: {}, ni: {}, fcf: {} };
    live.week.forEach(function(h) {
      var c = cos.filter(function(x) { return x.symbol === h.symbol; })[0]; if (!c) return;
      var mc = mcapNow(c); if (!(mc > 0)) return;
      wsum += h.weight;
      ['rev', 'ni', 'fcf'].forEach(function(m) { PERIODS.forEach(function(per) {
        var v = val(c, m, per); if (v == null) return;
        per100[m][per] = (per100[m][per] || 0) + h.weight * v / mc;
      }); });
    });
    ['rev', 'ni', 'fcf'].forEach(function(m) { Object.keys(per100[m]).forEach(function(per) { per100[m][per] = per100[m][per] / wsum * 100; }); });
    out.per100 = { nbi: { rev: per100.rev, ni: per100.ni, fcf: per100.fcf, rev_growth: growthRow(per100.rev), ni_growth: growthRow(per100.ni), fcf_growth: growthRow(per100.fcf) },
                   covered_weight: wsum };
    out.per100.nbi.net_margin = marginRow(out.per100.nbi);

    // Company by company: growth, margin and how much of the NBI's profit each one brings in
    var tot = { ltm: per100.ni.ltm, ntm: per100.ni.ntm };
    out.companies = live.week.map(function(h) {
      var c = cos.filter(function(x) { return x.symbol === h.symbol; })[0]; if (!c) return null;
      var mc = mcapNow(c); if (!(mc > 0)) return null;
      var g = function(m) { return growthRow({ fy2: val(c, m, 'fy2'), fy1: val(c, m, 'fy1'), fy0: val(c, m, 'fy0'), ltm: val(c, m, 'ltm'), ntm: val(c, m, 'ntm') }); };
      var part = function(per) { var v = val(c, 'ni', per); return v == null ? null : h.weight * v / mc / wsum * 100; };  // $ of profit inside $100 of NBI
      return {
        symbol: c.symbol, company: c.company, segment: c.segment, weight: h.weight,
        rev_growth: g('rev'), ni_growth: g('ni'),
        net_margin_ltm: c.ltm.rev > 0 && c.ltm.ni != null ? c.ltm.ni / c.ltm.rev * 100 : null,
        profit_per100_ltm: c.ltm.ni != null ? c.ltm.ni / mc * 100 : null, profit_per100_ntm: c.ntm.ni != null ? c.ntm.ni / mc * 100 : null,
        part_ltm: part('ltm'), part_ntm: part('ntm'),
        share_of_profit_ntm: tot.ntm > 0 && part('ntm') != null ? part('ntm') / tot.ntm * 100 : null
      };
    }).filter(Boolean);
    // How much of the expected growth rests on one company?
    var lead = out.companies.filter(function(x) { return x.part_ltm != null && x.part_ntm != null; })
      .sort(function(a, b) { return (b.part_ntm - b.part_ltm) - (a.part_ntm - a.part_ltm); })[0];
    if (lead && tot.ltm - lead.part_ltm > 0) {
      out.per100.growth_leader = { symbol: lead.symbol, company: lead.company, share_of_profit_ntm: lead.share_of_profit_ntm,
        ni_growth_ntm_without: ((tot.ntm - lead.part_ntm) / (tot.ltm - lead.part_ltm) - 1) * 100 };
    }
    if (sp && spLevel) {
      var s100 = { rev: {}, ni: {} };
      PERIODS.forEach(function(per) {
        if (sp.sps[per] != null) s100.rev[per] = 100 * sp.sps[per] / spLevel;
        if (sp.eps[per] != null) s100.ni[per] = 100 * sp.eps[per] / spLevel;
      });
      out.per100.sp500 = { rev: s100.rev, ni: s100.ni, rev_growth: growthRow(s100.rev), ni_growth: growthRow(s100.ni), net_margin: marginRow(s100), labels: sp.labels };
    }

    // ----- 3. Consolidated: all companies as if owned 100% ($MM), and by segment -----
    function consolidate(list) {
      var t = { rev: {}, ni: {}, fcf: {}, mcap: 0 };
      list.forEach(function(c) {
        ['rev', 'ni', 'fcf'].forEach(function(m) { PERIODS.forEach(function(per) { var v = val(c, m, per); if (v != null) t[m][per] = (t[m][per] || 0) + v; }); });
        t.mcap += mcapNow(c) || 0;
      });
      t.rev_growth = growthRow(t.rev); t.ni_growth = growthRow(t.ni);
      t.net_margin = {}; t.fcf_margin = {};
      PERIODS.forEach(function(per) {
        if (t.rev[per]) { t.net_margin[per] = t.ni[per] / t.rev[per] * 100; if (t.fcf[per] != null) t.fcf_margin[per] = t.fcf[per] / t.rev[per] * 100; }
      });
      t.pe_ltm = t.ni.ltm > 0 ? t.mcap / t.ni.ltm : null; t.pe_ntm = t.ni.ntm > 0 ? t.mcap / t.ni.ntm : null;
      t.fcf_yield_ltm = t.mcap ? t.fcf.ltm / t.mcap * 100 : null;
      t.count = list.length;
      return t;
    }
    var segs = {};
    cos.forEach(function(c) { (segs[c.segment] = segs[c.segment] || []).push(c); });
    out.consolidated = { all: consolidate(cos), segments: Object.keys(segs).map(function(k) { var r = consolidate(segs[k]); r.name = k; return r; }) };
    if (sp && spLevel) {
      out.consolidated.sp500 = {
        pe_ltm: sp.eps.ltm > 0 ? spLevel / sp.eps.ltm : null, pe_ntm: sp.eps.ntm > 0 ? spLevel / sp.eps.ntm : null,
        net_margin_ltm: sp.sps.ltm > 0 && sp.eps.ltm != null ? sp.eps.ltm / sp.sps.ltm * 100 : null,
        rev_growth: growthRow(sp.sps), ni_growth: growthRow(sp.eps)
      };
    }
  }

  // ----- 4. NBI vs S&P 500 medians (BM Dashboard) -----
  if (bm) {
    var rows = live.week.map(function(h) { return { w: h.weight, b: bm.nbi[data.norm(h.symbol)], symbol: h.symbol }; }).filter(function(r) { return r.b; });
    function stat(get, kind) {            // kind: 'avg' for growth, 'harm' for multiples
      var vals = rows.map(function(r) { return { w: r.w, v: get(r.b) }; }).filter(function(x) { return x.v != null && isFinite(x.v); });
      if (!vals.length) return { median: null, weighted: null, n: 0 };
      var wt = vals.reduce(function(s, x) { return s + x.w; }, 0), weighted;
      if (kind === 'harm') { var pos = vals.filter(function(x) { return x.v > 0; }), wp = pos.reduce(function(s, x) { return s + x.w; }, 0);
        weighted = pos.length ? wp / pos.reduce(function(s, x) { return s + x.w / x.v; }, 0) : null; }
      else weighted = vals.reduce(function(s, x) { return s + x.w * x.v; }, 0) / wt;
      return { median: median(vals.map(function(x) { return x.v; })), weighted: weighted, n: vals.length };
    }
    var m = bm.sp500.median, pct = function(x) { return x == null ? null : x * 100; };
    function pctStat(st) { return { median: pct(st.median), weighted: pct(st.weighted), n: st.n }; }
    out.benchmark = {
      as_of: bm.as_of, sp500_companies: bm.sp500.companies, nbi_companies: rows.length,
      rows: [
        { key: 'rev_growth_nq', label: 'Revenue growth, next quarter (est.)', unit: '%', nbi: pctStat(stat(function(b) { return b.rev_growth_nq; })), sp500: pct(m.rev_growth_nq), higher_is_better: true },
        { key: 'ebitda_growth_nq', label: 'EBITDA growth, next quarter (est.)', unit: '%', nbi: pctStat(stat(function(b) { return b.ebitda_growth_nq; })), sp500: pct(m.ebitda_growth_nq), higher_is_better: true },
        { key: 'ev_ltm', label: 'EV/EBITDA, last 12 months', unit: 'x', nbi: stat(function(b) { return b.spx ? b.spx.ev_ltm : null; }, 'harm'), sp500: m.ev_ltm, higher_is_better: false, note: 'S&P 500 members only (same source as the S&P median)' },
        { key: 'ev_3y', label: 'EV/EBITDA, 3-year average', unit: 'x', nbi: stat(function(b) { return b.ev_3y; }, 'harm'), sp500: m.ev_3y, higher_is_better: false },
        { key: 'pe_ntm', label: 'P/E, next 12 months', unit: 'x', nbi: stat(function(b) { return b.pe_ntm; }, 'harm'), sp500: sp && spLevel && sp.eps.ntm > 0 ? spLevel / sp.eps.ntm : null, higher_is_better: false, note: sp ? 'S&P 500 from the admin form' : 'Add S&P 500 EPS on the admin page to compare' }
      ],
      nbi_only: [
        { label: 'Return on invested capital (LTM)', unit: '%', nbi: pctStat(stat(function(b) { return b.roic_ltm; })) },
        { label: 'Revenue growth, 3-year CAGR', unit: '%', nbi: pctStat(stat(function(b) { return b.rev_cagr_3y; })) },
        { label: 'FCF margin (LTM)', unit: '%', nbi: pctStat(stat(function(b) { return b.fcf_margin; })) },
        { label: 'Below 52-week high', unit: '%', nbi: pctStat(stat(function(b) { return b.below_high; })) }
      ]
    };
  }
  return out;
}

module.exports = { scorecard };
