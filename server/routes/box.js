// routes/box.js — where Box sends the admin back after signing in
const express = require('express');
const router = express.Router();
const boxSync = require('../jobs/boxSync');

function page(title, text) {
  return '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>' + title + '</title>' +
    '<body style="font-family:system-ui;background:#0d0d0d;color:#fff;display:grid;place-items:center;min-height:90vh;text-align:center"><div><h2>' + title + '</h2><p>' + text + '</p></div>';
}

// No login header here (Box redirects the browser), so it only accepts the one-time state
// value handed to a logged-in admin a few minutes earlier.
router.get('/callback', async (req, res) => {
  try {
    await boxSync.finishConnect(String(req.query.code || ''), String(req.query.state || ''));
    res.send(page('Box is connected', 'You can close this tab and go back to the admin page.'));
  } catch (err) {
    console.error('Box connect failed:', err.message);
    res.status(400).send(page('Box was not connected', 'Go back to the admin page and click Connect Box again.'));
  }
});

module.exports = router;
