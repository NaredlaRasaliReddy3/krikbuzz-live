import { Router } from "express";
import { pool } from "./db.js";
import { toBall, simulateBalls } from "./simulator.js";
import { requireAuth, requireAdmin } from "./auth.js";


const router = Router();

// Score for each recent innings, calculated from the stored balls
export async function getScoreboard(matchId) {
  const { rows } = await pool.query(
    `SELECT innings,
            batting_team,
            COALESCE(SUM(runs), 0)::int AS runs,
            (COUNT(*) FILTER (WHERE is_wicket))::int AS wickets,
            (COUNT(*) FILTER (WHERE legal))::int AS legal_balls,
            MAX(seq)::int AS last_seq
     FROM balls
     WHERE match_id = $1
       AND innings >= (SELECT COALESCE(MAX(innings), 1) - 1 FROM balls WHERE match_id = $1)
     GROUP BY innings, batting_team
     ORDER BY innings`,
    [matchId]
  );
  return rows.map((r) => ({
    innings: r.innings,
    battingTeam: r.batting_team,
    runs: r.runs,
    wickets: r.wickets,
    overs: `${Math.floor(r.legal_balls / 6)}.${r.legal_balls % 6}`,
    runRate: r.legal_balls
      ? Number((r.runs / (r.legal_balls / 6)).toFixed(2))
      : 0,
    lastSeq: r.last_seq,
  }));
}

// GET /api/matches
router.get("/", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, team_a, team_b, status FROM matches ORDER BY created_at"
  );
  const matches = [];
  for (const m of rows) {
    const board = await getScoreboard(m.id);
    matches.push({
      id: m.id,
      name: m.name,
      teamA: m.team_a,
      teamB: m.team_b,
      status: m.status,
      current: board.length ? board[board.length - 1] : null,
    });
  }
  res.json({ matches });
});

// GET /api/matches/:id/scoreboard
router.get("/:id/scoreboard", async (req, res) => {
  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [req.params.id]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });
  res.json({ scoreboard: await getScoreboard(req.params.id) });
});

// GET /api/matches/:id/balls?since=<seq>  -> every ball after seq, in order
router.get("/:id/balls", async (req, res) => {
  const since = Number.parseInt(req.query.since, 10);
  const after = Number.isNaN(since) || since < 0 ? 0 : since;

  const m = await pool.query("SELECT id FROM matches WHERE id = $1", [req.params.id]);
  if (m.rows.length === 0) return res.status(404).json({ error: "match not found" });

  const { rows } = await pool.query(
    "SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC",
    [req.params.id, after]
  );
  res.json({ balls: rows.map(toBall) });
});

// POST /api/matches/:id/simulate  {count}  -> admin only, makes balls right away
router.post("/:id/simulate", requireAuth, requireAdmin, async (req, res) => {
  if (req.params.id !== "demo") {
    return res.status(404).json({ error: "only the demo match can be simulated" });
  }
  const asked = Number.parseInt(req.body?.count, 10);
  const count = Math.min(Math.max(Number.isNaN(asked) ? 1 : asked, 1), 20);

  try {
    const lastSeq = await simulateBalls(count);
    res.status(201).json({ simulated: count, lastSeq });
  } catch (err) {
    console.error("simulate error:", err.message);
    res.status(500).json({ error: "could not simulate right now" });
  }
});

export default router;