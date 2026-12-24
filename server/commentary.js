import { pool } from "./db.js";
import { onBall } from "./simulator.js";
import { broadcast, viewerCount } from "./hub.js";
import { chat } from "./llm.js";

const queue = [];
let working = false;

// Budgets. The free plan is small, so AI is kept for when fans are watching.
const CALLS_PER_MINUTE = Number(process.env.COMMENTARY_RPM) || 5;
const DAILY_LIMIT = Number(process.env.COMMENTARY_DAILY) || 150;
const ORDINARY_BALL_LIMIT = Math.max(1, Math.floor(CALLS_PER_MINUTE * 0.4));
const callTimes = []; // times of successful AI calls in the last 24 hours

function runs(n) {
  return n === 1 ? "1 run" : `${n} runs`;
}

function isBigMoment(b) {
  return b.isWicket || b.runs >= 4 || !!b.extra;
}

// Plain fallback line, built only from the ball data
export function templateLine(b) {
  if (b.isWicket) {
    return `OUT! ${b.batter} is dismissed, ${b.wicketType}, off ${b.bowler}.`;
  }
  if (b.extra === "wide") return `Wide from ${b.bowler}, ${runs(b.runs)} added.`;
  if (b.extra === "noball") return `No-ball from ${b.bowler}, ${runs(b.runs)} added.`;
  if (b.runs === 6) return `${b.batter} launches ${b.bowler} for a SIX!`;
  if (b.runs === 4) return `FOUR! ${b.batter} finds the boundary off ${b.bowler}.`;
  if (b.runs === 0) return `Dot ball. ${b.bowler} to ${b.batter}, no run.`;
  return `${b.batter} takes ${runs(b.runs)} off ${b.bowler}.`;
}

// Guard: the line may only contain numbers that exist in the ball data
function onlyKnownNumbers(text, b) {
  const allowed = new Set([
    String(b.runs),
    String(b.batterRuns),
    String(b.over),
    String(b.ball),
    `${b.over}.${b.ball}`,
  ]);
  const found = text.match(/\d+(\.\d+)?/g) || [];
  return found.every((n) => allowed.has(n));
}

const SYSTEM_PROMPT =
  "You are a cricket commentator. Write exactly ONE short sentence (maximum 20 words) " +
  "describing the single delivery in the JSON data. Use ONLY facts in the data. " +
  "Do not mention team totals, scores, records, statistics, weather, the crowd, " +
  "player history or anything not in the data. Do not use numbers except runs. " +
  "Reply with the sentence only, no quotes.";

async function aiLine(b) {
  const facts = {
    over: `${b.over}.${b.ball}`,
    battingTeam: b.battingTeam,
    batter: b.batter,
    bowler: b.bowler,
    runs: b.runs,
    batterRuns: b.batterRuns,
    extra: b.extra,
    legalDelivery: b.legal,
    wicket: b.isWicket,
    wicketType: b.wicketType,
  };

  const r = await chat("commentary", {
    system: SYSTEM_PROMPT,
    user: JSON.stringify(facts),
    temperature: 0.7,
    timeoutMs: 8000,
  });
  if (!r) return null;
  callTimes.push(Date.now());
  console.log("commentary: AI line from", r.model);
  

  const text = r.text.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
  if (!text || text.length > 160) return null;
  if (!onlyKnownNumbers(text, b)) {
    console.log("commentary: AI line rejected (unknown number), using template");
    return null;
  }
  return text;
}

function shouldCallAi(b) {
  if (!process.env.GROQ_API_KEY) return false;
  if (viewerCount(b.matchId) === 0) return false; // nobody is watching, save the budget
  if (queue.length >= 3) return false; // falling behind, skip the AI

  const now = Date.now();
  while (callTimes.length && now - callTimes[0] > 24 * 60 * 60 * 1000) callTimes.shift();
  if (callTimes.length >= DAILY_LIMIT) return false;

  const lastMinute = callTimes.filter((t) => now - t < 60000).length;
  const limit = isBigMoment(b) ? CALLS_PER_MINUTE : ORDINARY_BALL_LIMIT;
  return lastMinute < limit;
}

async function work() {
  if (working) return;
  working = true;
  while (queue.length > 0) {
    const b = queue.shift();
    let line = null;

    if (shouldCallAi(b)) {
      try {
        line = await aiLine(b);
      } catch (err) {
        console.error("commentary error:", err.message);
      }
    }
    if (!line) line = templateLine(b);

    try {
      await pool.query(
        "UPDATE balls SET commentary = $1 WHERE match_id = $2 AND seq = $3",
        [line, b.matchId, b.seq]
      );
      broadcast(b.matchId, {
        type: "commentary",
        matchId: b.matchId,
        seq: b.seq,
        text: line,
      });
    } catch (err) {
      console.error("commentary save error:", err.message);
    }
  }
  working = false;
}

// Called once at startup. The live feed never waits for this.
export function startCommentary() {
  onBall((ball) => {
    queue.push(ball);
    work();
  });
}
