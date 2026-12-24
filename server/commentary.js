import { pool } from "./db.js";
import { onBall } from "./simulator.js";
import { broadcast, viewerCount } from "./hub.js";

const MODEL =
  process.env.COMMENTARY_MODEL || process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const queue = [];
let working = false;

// Rate-limit protection. The free Groq plan allows 10 requests a minute per model,
// and chat moderation uses some of them, so commentary keeps its own small budget.
const CALLS_PER_MINUTE = Number(process.env.COMMENTARY_RPM) || 5;
const ORDINARY_BALL_LIMIT = Math.max(1, Math.floor(CALLS_PER_MINUTE * 0.4)); // 2 of 5
const callTimes = [];
let pausedUntil = 0;
const MAX_PAUSE_MS = 60 * 60 * 1000;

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
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;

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

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.7,
      max_tokens: 200,
      reasoning_effort: "low",
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(facts) },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const err = new Error("Groq returned " + res.status);
    err.status = res.status;
    if (res.status === 429) {
      err.retryAfter = Number(res.headers.get("retry-after")) || 0;
      err.detail = (await res.text().catch(() => "")).slice(0, 200);
    }
    throw err;
  }

  const data = await res.json();
  const text = (data.choices?.[0]?.message?.content || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["']|["']$/g, "");

  if (!text || text.length > 160) return null;
  if (!onlyKnownNumbers(text, b)) {
    console.log("commentary: AI line rejected (unknown number), using template");
    return null;
  }
  return text;
}

// Sliding one-minute budget. Big moments may use all of it, ordinary balls only part.
function shouldCallAi(b) {
  if (!process.env.GROQ_API_KEY) return false;
  if (viewerCount(b.matchId) === 0) return false; // nobody is watching, save the budget
  const now = Date.now();
  if (now < pausedUntil) return false;
  if (queue.length >= 3) return false;

  while (callTimes.length && now - callTimes[0] > 60000) callTimes.shift();
  const limit = isBigMoment(b) ? CALLS_PER_MINUTE : ORDINARY_BALL_LIMIT;
  return callTimes.length < limit;
}

async function work() {
  if (working) return;
  working = true;
  while (queue.length > 0) {
    const b = queue.shift();
    let line = null;

    if (shouldCallAi(b)) {
      callTimes.push(Date.now());
      try {
        line = await aiLine(b);
      } catch (err) {
        if (err.status === 429) {
          const wait = Math.min(
            Math.max(err.retryAfter ? err.retryAfter * 1000 : 60000, 10000),
            MAX_PAUSE_MS
          );
          pausedUntil = Date.now() + wait;
          console.error(
            `commentary: rate limited, AI paused for ${Math.round(wait / 1000)}s`
          );
        } else {
          console.error("commentary error:", err.message);
        }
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