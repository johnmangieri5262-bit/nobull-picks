// routes/nbi.js — $100 NoBull Index allocation tracker
const express = require('express');
const router = express.Router();
const { getNbiStatus } = require('../jobs/nbiTracker');

router.get('/', async function(req, res) {
  try {
    res.json(await getNbiStatus());
  } catch (err) {
    console.error('GET /nbi error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
