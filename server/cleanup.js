import { pool } from "./db.js";

const MATCH_ID = "demo";
const KEEP_BALLS = Number(process.env.KEEP_BALLS) || 2000; // about 80 minutes of play
const KEEP_CHAT = Number(process.env.KEEP_CHAT) || 500;
const EVERY_MS = (Number(process.env.CLEANUP_MINUTES) || 10) * 60 * 1000;

let running = false;

export async function cleanupOnce() {
  if (running) return;
  running = true;
  try {
    let balls = 0;
    const max = await pool.query(
      "SELECT MAX(seq)::int AS max FROM balls WHERE match_id = $1",
      [MATCH_ID]
    );
    const maxSeq = max.rows[0].max;

    if (maxSeq && maxSeq > KEEP_BALLS) {
      // Delete whole innings only, so the oldest innings that is kept is never cut in half
      const del = await pool.query(
        `DELETE FROM balls
         WHERE match_id = $1
           AND innings <= (
             SELECT innings FROM balls
             WHERE match_id = $1 AND seq <= $2
             ORDER BY seq DESC LIMIT 1
           )`,
        [MATCH_ID, maxSeq - KEEP_BALLS]
      );
      balls = del.rowCount;
    }

    // Keep only the newest chat messages
    const chat = await pool.query(
      `DELETE FROM chat_messages
       WHERE match_id = $1
         AND id < (
           SELECT id FROM chat_messages
           WHERE match_id = $1
           ORDER BY id DESC OFFSET $2 LIMIT 1
         )`,
      [MATCH_ID, KEEP_CHAT - 1]
    );

    if (balls > 0 || chat.rowCount > 0) {
      console.log(
        `cleanup: removed ${balls} old balls and ${chat.rowCount} old chat messages`
      );
    }
  } catch (err) {
    console.error("cleanup error:", err.message);
  } finally {
    running = false;
  }
}

// Only the instance that runs the simulator does the cleaning
export function startCleanup() {
  setTimeout(cleanupOnce, 30000);
  setInterval(cleanupOnce, EVERY_MS);
}