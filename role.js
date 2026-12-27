import Database from 'better-sqlite3';
import { config } from './config.js';

const [id, role, ...rest] = process.argv.slice(2);
if (!id || !['fan', 'admin'].includes(role) || rest.length) {
  console.error('Usage: npm run role -- <account-id> <fan|admin>');
  process.exitCode = 1;
} else {
  const db = new Database(config.databasePath, { fileMustExist: true });
  try {
    const change = db.transaction(() => {
      const account = db.prepare('SELECT id,role FROM users WHERE id=?').get(id);
      if (!account) throw new Error('Unknown account ID.');
      if (account.role === role) return 'Account already has this role.';
      db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return `Updated ${id} from ${account.role} to ${role}. Sign in again.`;
    });
    console.log(change.immediate());
  } catch (error) {
    console.error('Role change failed.', error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
