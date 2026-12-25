import { pool } from "./db.js";

const MATCH_ID = "demo";
const TEAM_A = "Hyderabad Hawks";
const TEAM_B = "Delhi Dragons";
const PLAYERS = {
  [TEAM_A]: ["Arjun Rao", "Vikram Reddy", "Sai Teja", "Karthik Varma", "Imran Shaikh", "Naveen Goud", "Ravi Kumar", "Praneeth S"],
  [TEAM_B]: ["Aman Sharma", "Rahul Verma", "Karan Malhotra", "Vivek Singh", "Deepak Yadav", "Siddharth Jain", "Manish Gupta", "Tarun Bedi"],
};
export const OVERS_PER_INNINGS = 20;
export const MAX_WICKETS = 10;
const BALL_INTERVAL_MS = 2500;

let state = null;
// Runs one job at a time, so the timer and the admin button never write the same seq
let chain = Promise.resolve();
function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

const listeners = new Set();

// The WebSocket hub will use this later to get every new ball
export function onBall(fn) {
  listeners.add(fn);
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function battingTeamFor(innings) {
  return innings % 2 === 1 ? TEAM_A : TEAM_B;
}

function bowlingTeamFor(innings) {
  return innings % 2 === 1 ? TEAM_B : TEAM_A;
}

function randomDelivery() {
  const r = Math.random();
  if (r < 0.04) {
    return { runs: 1, batterRuns: 0, extra: "wide", legal: false, wicket: false };
  }
  if (r < 0.06) {
    const bat = pick([0, 1, 2, 4]);
    return { runs: 1 + bat, batterRuns: bat, extra: "noball", legal: false, wicket: false };
  }
  if (r < 0.12) {
    return { runs: 0, batterRuns: 0, extra: null, legal: true, wicket: true };
  }
  const runs = pick([0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 3, 4, 4, 6]);
  return { runs, batterRuns: runs, extra: null, legal: true, wicket: false };
}

// Turns a database row into the JSON we send to fans
export function toBall(row) {
  return {
    type: "ball",
    seq: row.seq,
    matchId: row.match_id,
    innings: row.innings,
    battingTeam: row.batting_team,
    over: row.over,
    ball: row.ball,
    batter: row.batter,
    bowler: row.bowler,
    runs: row.runs,
    batterRuns: row.batter_runs,
    extra: row.extra,
    legal: row.legal,
    isWicket: row.is_wicket,
    wicketType: row.wicket_type,
    commentary: row.commentary,
  };
}

// After a restart, continue from where the database left off
async function loadState() {
  const last = await pool.query(
    "SELECT seq, innings FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1",
    [MATCH_ID]
  );
  if (last.rows.length === 0) {
    return { seq: 0, innings: 1, legal: 0, wickets: 0 };
  }
  const { seq, innings } = last.rows[0];
  const c = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE legal) AS legal,
            COUNT(*) FILTER (WHERE is_wicket) AS wickets
     FROM balls WHERE match_id = $1 AND innings = $2`,
    [MATCH_ID, innings]
  );
  const legal = Number(c.rows[0].legal);
  const wickets = Number(c.rows[0].wickets);
  if (legal >= OVERS_PER_INNINGS * 6 || wickets >= MAX_WICKETS) {
    return { seq, innings: innings + 1, legal: 0, wickets: 0 };
  }
  return { seq, innings, legal, wickets };
}

async function tick() {
  const d = randomDelivery();
  const seq = state.seq + 1;
  const over = Math.floor(state.legal / 6);
  const ball = (state.legal % 6) + 1;
  const batter = pick(PLAYERS[battingTeamFor(state.innings)]);
  const bowler = pick(PLAYERS[bowlingTeamFor(state.innings)]);
  const wicketType = d.wicket ? pick(["bowled", "caught", "lbw", "run out"]) : null;

  const { rows } = await pool.query(
    `INSERT INTO balls
       (match_id, seq, innings, batting_team, over, ball, batter, bowler,
        runs, batter_runs, extra, legal, is_wicket, wicket_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [MATCH_ID, seq, state.innings, battingTeamFor(state.innings), over, ball,
     batter, bowler, d.runs, d.batterRuns, d.extra, d.legal, d.wicket, wicketType]
  );

  state.seq = seq;
  if (d.legal) state.legal += 1;
  if (d.wicket) state.wickets += 1;

  console.log(`ball #${seq} innings ${state.innings} over ${over}.${ball} runs ${d.runs}`);

  // Innings finished: the next ball starts a new innings
  if (state.legal >= OVERS_PER_INNINGS * 6 || state.wickets >= MAX_WICKETS) {
    state = { seq, innings: state.innings + 1, legal: 0, wickets: 0 };
  }

  const ballJson = toBall(rows[0]);
  for (const fn of listeners) {
    try {
      fn(ballJson);
    } catch (e) {
      console.error("listener error:", e.message);
    }
  }
}

export async function startSimulator() {
  state = await loadState();
  console.log("Simulator started, last seq =", state.seq);

  const loop = async () => {
    try {
      await serial(tick);
    } catch (err) {
      console.error("Simulator error:", err.message);
      if (err.code === "23505") {
        try {
          state = await loadState();
        } catch {}
      }
    }
    setTimeout(loop, BALL_INTERVAL_MS);
  };
  loop();
}

// Used by the admin-only POST /api/matches/:id/simulate
export async function simulateBalls(count) {
  if (!state) state = await serial(loadState);
  for (let i = 0; i < count; i++) {
    await serial(tick);
  }
  return state.seq;
}