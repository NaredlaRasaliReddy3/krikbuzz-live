import { Router } from "express";
import { pool } from "./db.js";
import { requireAuth } from "./auth.js";
import { onBall, OVERS_PER_INNINGS, MAX_WICKETS } from "./simulator.js";

const router = Router();
const BUCKETS = ["0-5", "6-10", "11+"];

export function bucketFor(runs) {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

// 10 points for the right bucket, 3 for the next one, 0 otherwise
export function pointsFor(guess, actual) {
  const diff = Math.abs(BUCKETS.indexOf(guess) - BUCKETS.indexOf(actual));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}

// The next over that has not started yet
export async function getNextOver(matchId) {
  const last = await pool.query(
    "SELECT innings, over FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1",
    [matchId]
  );
  if (last.rows.length === 0) return { innings: 1, over: 0 };

  const { innings, over } = last.rows[0];
  const c = await pool.query(
    `SELECT (COUNT(*) FILTER (WHERE legal))::int AS legal,
            (COUNT(*) FILTER (WHERE is_wicket))::int AS wickets
     FROM balls WHERE match_id = $1 AND innings = $2`,
    [matchId, innings]
  );
  const { legal, wickets } = c.rows[0];
  const finished = legal >= OVERS_PER_INNINGS * 6 || wickets >= MAX_WICKETS;

  if (finished || over + 1 >= OVERS_PER_INNINGS) {
    return { innings: innings + 1, over: 0 };
  }
  return { innings, over: over + 1 };
}

// GET /api/matches/:id/predictions/next  -> which over can be predicted now
router.get("/:id/predictions/next", async (req, res) => {
  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [req.params.id]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });
  res.json({ ...(await getNextOver(req.params.id)), buckets: BUCKETS });
});

// POST /api/matches/:id/predictions  {innings, over, bucket}
router.post("/:id/predictions", requireAuth, async (req, res) => {
  const matchId = req.params.id;
  const innings = Number(req.body?.innings);
  const over = Number(req.body?.over);
  const bucket = req.body?.bucket;

  if (
    !Number.isInteger(innings) || innings < 1 ||
    !Number.isInteger(over) || over < 0 || over >= OVERS_PER_INNINGS ||
    !BUCKETS.includes(bucket)
  ) {
    return res.status(400).json({
      error: "innings, over and bucket (0-5, 6-10 or 11+) are required",
    });
  }

  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [matchId]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });

  const next = await getNextOver(matchId);
  const isPast =
    innings < next.innings || (innings === next.innings && over < next.over);
  if (isPast) {
    return res.status(409).json({ error: "predictions for this over are locked" });
  }
  if (innings > next.innings + 1) {
    return res.status(400).json({ error: "that over is too far ahead" });
  }

  try {
    // The NOT EXISTS check makes sure the over has not started when we save
    const { rows } = await pool.query(
      `INSERT INTO predictions (match_id, user_id, innings, over, bucket)
       SELECT $1::text, $2::int, $3::int, $4::int, $5::text
       WHERE NOT EXISTS (
         SELECT 1 FROM balls WHERE match_id = $1::text AND innings = $3::int AND over = $4::int
       )
       RETURNING id, innings, over, bucket`,
      [matchId, req.user.id, innings, over, bucket]
    );
    if (rows.length === 0) {
      return res.status(409).json({ error: "predictions for this over are locked" });
    }
    res.status(201).json({ prediction: rows[0] });
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: "you already predicted this over" });
    }
    console.error(err);
    res.status(500).json({ error: "server error" });
  }
});

// GET /api/matches/:id/leaderboard
router.get("/:id/leaderboard", async (req, res) => {
  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [req.params.id]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });

  const { rows } = await pool.query(
    `SELECT u.id AS user_id, u.name,
            COALESCE(SUM(p.points), 0)::int AS points,
            (COUNT(*) FILTER (WHERE p.scored))::int AS scored,
            (COUNT(*) FILTER (WHERE p.scored AND p.points = 10))::int AS correct
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, correct DESC, u.name ASC
     LIMIT 50`,
    [req.params.id]
  );

  let rank = 0;
  let prevPoints = null;
  const leaderboard = rows.map((r, i) => {
    if (r.points !== prevPoints) rank = i + 1;
    prevPoints = r.points;
    return {
      rank,
      userId: r.user_id,
      name: r.name,
      points: r.points,
      predictions: r.scored,
      correct: r.correct,
    };
  });
  res.json({ leaderboard });
});

// Scores every prediction whose over has finished
export async function scoreMatch(matchId) {
  const pending = await pool.query(
    "SELECT DISTINCT innings, over FROM predictions WHERE match_id = $1 AND NOT scored",
    [matchId]
  );

  for (const { innings, over } of pending.rows) {
    const o = await pool.query(
      `SELECT COALESCE(SUM(runs), 0)::int AS runs,
              COUNT(*)::int AS total,
              (COUNT(*) FILTER (WHERE legal))::int AS legal
       FROM balls WHERE match_id = $1 AND innings = $2 AND over = $3`,
      [matchId, innings, over]
    );
    const { runs, total, legal } = o.rows[0];
    if (total === 0) continue;

    // An over is finished after 6 legal balls, or when later play has started
    const later = await pool.query(
      `SELECT 1 FROM balls
       WHERE match_id = $1 AND (innings > $2 OR (innings = $2 AND over > $3))
       LIMIT 1`,
      [matchId, innings, over]
    );
    if (legal < 6 && later.rows.length === 0) continue;

        const actual = bucketFor(runs);

    for (let i = 0; i < BUCKETS.length; i++) {
      const points = pointsFor(BUCKETS[i], actual);
    
      // "AND NOT scored" means a prediction can never be scored twice
      await pool.query(
        `UPDATE predictions
         SET scored = true, actual_runs = $5, points = $6
         WHERE match_id = $1 AND innings = $2 AND over = $3
           AND bucket = $4 AND NOT scored`,
        [matchId, innings, over, BUCKETS[i], runs, points]
      );
    }
  }
}

// After every new ball, check whether any over is now finished
export function initPredictions() {
  onBall((ball) => {
    scoreMatch(ball.matchId).catch((e) => console.error("scoring error:", e.message));
  });
  scoreMatch("demo").catch(() => {});
}

export default router;