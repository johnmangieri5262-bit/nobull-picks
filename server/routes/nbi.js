// routes/nbi.js — $100 NoBull Index allocation tracker
const express = require('express');
const router = express.Router();
const { getNbiStatus } = require('../jobs/nbiTracker');
const { getPerformance } = require('../jobs/nbiPerformance');

router.get('/', async function(req, res) {
  try {
    res.json(await getNbiStatus());
  } catch (err) {
    console.error('GET /nbi error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/nbi/performance — long-term returns vs S&P 500, risk, contributions, owner's view
router.get('/performance', async function(req, res) {
  try {
    res.json(await getPerformance());
  } catch (err) {
    console.error('GET /nbi/performance error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
