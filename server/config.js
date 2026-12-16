// config.js — shared secrets/settings. Set these as environment variables in Railway.

// Finnhub API key. The old hardcoded key is public in this repo's history:
// create a new key at finnhub.io, set FINNHUB_API_KEY in Railway, then delete the fallback below.
const FINNHUB_KEY = process.env.FINNHUB_API_KEY || process.env.FINNHUB_KEY || 'd8bh339r01qu2eqh9rkgd8bh339r01qu2eqh9rl0';

module.exports = { FINNHUB_KEY };
