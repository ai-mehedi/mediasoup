import './quiet.js';
import { loadMasterKey, hashPassword, passwordProblem } from './crypto.js';
import { all, openDb, run } from './db.js';
import { fleetKey } from './ssh.js';

/**
 * Account rescue from the server shell:
 *   npm run user -- list
 *   npm run user -- reset-password you@example.com 'new long password'
 *   npm run user -- reset-2fa you@example.com
 *   npm run user -- ssh-key        the panel's public SSH key (to add a server without its password)
 */
loadMasterKey();
openDb();
const [cmd, email, password] = process.argv.slice(2);

if (cmd === 'list') {
  for (const u of all<{ email: string; role: string; disabled: number; totp_enabled: number }>('SELECT email, role, disabled, totp_enabled FROM users')) {
    console.log(`${u.email}\t${u.role}${u.disabled ? '\tdisabled' : ''}${u.totp_enabled ? '\t2-step on' : ''}`);
  }
} else if (cmd === 'reset-password' && email && password) {
  const problem = passwordProblem(password);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  const r = run('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL, disabled = 0 WHERE email = ?', hashPassword(password), email);
  run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email = ?)', email);
  console.log(r.changes ? 'Password changed' : 'No such user');
} else if (cmd === 'reset-2fa' && email) {
  const r = run('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE email = ?', email);
  console.log(r.changes ? '2-step login turned off' : 'No such user');
} else if (cmd === 'ssh-key') {
  console.log(fleetKey().publicKey);
} else {
  console.log("Usage: npm run user -- list | reset-password <email> '<password>' | reset-2fa <email> | ssh-key");
  process.exit(1);
}
