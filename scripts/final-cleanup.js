import "dotenv/config";
import { pool } from "../server/db.js";

// Usage: node scripts/final-cleanup.js your-email@example.com
const demote = (process.argv[2] || "").trim().toLowerCase();

if (demote) {
  const r = await pool.query("UPDATE users SET role = 'fan' WHERE email = $1", [demote]);
  console.log(`Demoted ${r.rowCount} account to fan`);
}

const where = "user_id IN (SELECT id FROM users WHERE email LIKE 'tester-%')";
const p = await pool.query(`DELETE FROM predictions WHERE ${where}`);
const c = await pool.query(`DELETE FROM chat_messages WHERE ${where}`);
const u = await pool.query("DELETE FROM users WHERE email LIKE 'tester-%'");
console.log(`Removed ${p.rowCount} predictions, ${c.rowCount} chat messages, ${u.rowCount} test users`);

// Remove the rude sentences used to test moderation
const rude = await pool.query(
  "DELETE FROM chat_messages WHERE text ILIKE '%worthless piece of garbage%' OR text ILIKE '%waste of space%'"
);
console.log(`Removed ${rude.rowCount} test chat messages`);

await pool.end();