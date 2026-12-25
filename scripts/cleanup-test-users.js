import "dotenv/config";
import { pool } from "../server/db.js";

// Removes only the accounts that the contract tests created (emails starting with tester-)
const where = "user_id IN (SELECT id FROM users WHERE email LIKE 'tester-%')";

const p = await pool.query(`DELETE FROM predictions WHERE ${where}`);
const c = await pool.query(`DELETE FROM chat_messages WHERE ${where}`);
const u = await pool.query("DELETE FROM users WHERE email LIKE 'tester-%'");

console.log(
  `Deleted ${p.rowCount} predictions, ${c.rowCount} chat messages, ${u.rowCount} test users`
);
await pool.end();