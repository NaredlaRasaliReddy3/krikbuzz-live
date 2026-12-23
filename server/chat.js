import { Router } from "express";
import { pool } from "./db.js";
import { requireAuth } from "./auth.js";
import { moderate } from "./moderation.js";
import { broadcast } from "./hub.js";

const router = Router();

const WINDOW_MS = 10000;
const MAX_MESSAGES = 5;
const recent = new Map(); // userId -> times of recent messages

function allowed(userId) {
  const now = Date.now();
  const list = (recent.get(userId) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_MESSAGES) {
    recent.set(userId, list);
    return false;
  }
  list.push(now);
  recent.set(userId, list);
  return true;
}

// Forget old entries so memory does not grow
setInterval(() => {
  const now = Date.now();
  for (const [id, list] of recent) {
    const fresh = list.filter((t) => now - t < WINDOW_MS);
    if (fresh.length === 0) recent.delete(id);
    else recent.set(id, fresh);
  }
}, 30000);

// GET /api/matches/:id/chat  -> latest 50 messages, oldest first
router.get("/:id/chat", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT c.id, c.text, c.created_at, u.id AS user_id, u.name
       FROM chat_messages c JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1
       ORDER BY c.id DESC LIMIT 50
     ) t ORDER BY id ASC`,
    [req.params.id]
  );
  res.json({
    messages: rows.map((r) => ({
      id: r.id,
      text: r.text,
      createdAt: r.created_at,
      user: { id: r.user_id, name: r.name },
    })),
  });
});

// POST /api/matches/:id/chat  {text}
router.post("/:id/chat", requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";

  if (!text) return res.status(400).json({ error: "text is required" });
  if (text.length > 300) {
    return res.status(400).json({ error: "message is too long (300 characters max)" });
  }

  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [matchId]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });

  // Rate limit comes before the AI call, so spam cannot burn our AI quota
  if (!allowed(req.user.id)) {
    res.set("Retry-After", "10");
    return res.status(429).json({ error: "too many messages, slow down" });
  }

  const verdict = await moderate(text);
  if (verdict.blocked) {
    return res.status(422).json({
      error: "Your message was blocked because it breaks the chat rules.",
      reason: verdict.reason,
    });
  }

  const u = await pool.query("SELECT id, name FROM users WHERE id = $1", [req.user.id]);
  const { rows } = await pool.query(
    "INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1, $2, $3) RETURNING id, created_at",
    [matchId, req.user.id, text]
  );

  const message = {
    type: "chat",
    id: rows[0].id,
    matchId,
    text,
    createdAt: rows[0].created_at,
    user: { id: u.rows[0].id, name: u.rows[0].name },
  };
  broadcast(matchId, message);
  res.status(201).json({ message });
});

export default router;