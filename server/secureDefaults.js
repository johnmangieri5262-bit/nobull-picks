// secureDefaults.js — on startup, replace any account still using a password that is public in this repo.
// To choose the new password yourself, set NOBULL_OFFICIAL_PW / ADMIN_PW in Railway and redeploy.
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const db = require('./database');

const KNOWN_DEFAULTS = [
  { username: 'nobull_official', password: 'nobull2026official', env: 'NOBULL_OFFICIAL_PW' },
  { username: 'admin', password: 'admin123', env: 'ADMIN_PW' }
];

function secureDefaultAccounts() {
  for (const acct of KNOWN_DEFAULTS) {
    try {
      const user = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get(acct.username);
      const fromEnv = process.env[acct.env];
      if (!user) {
        // Create the admin account if ADMIN_PW is set and it doesn't exist yet
        if (acct.username === 'admin' && fromEnv) {
          db.prepare('INSERT INTO users (username, password_hash, display_name, is_admin) VALUES (?, ?, ?, 1)')
            .run('admin', bcrypt.hashSync(fromEnv, 10), 'Admin');
          console.log('Security: created "admin" account from ADMIN_PW.');
        }
        continue;
      }
      if (acct.username === 'admin' && fromEnv) db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(user.id);
      const stillDefault = bcrypt.compareSync(acct.password, user.password_hash);
      const envDiffers = fromEnv && !bcrypt.compareSync(fromEnv, user.password_hash);
      if (!stillDefault && !envDiffers) continue;
      const newPw = fromEnv || crypto.randomBytes(24).toString('base64url');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(newPw, 10), user.id);
      console.log('Security: reset password for "' + acct.username + '"' +
        (fromEnv ? ' to ' + acct.env + '.' : ' to a random value. Set ' + acct.env + ' in Railway to choose one.'));
    } catch (err) {
      console.error('secureDefaultAccounts error for ' + acct.username + ':', err.message);
    }
  }
}

module.exports = { secureDefaultAccounts };
