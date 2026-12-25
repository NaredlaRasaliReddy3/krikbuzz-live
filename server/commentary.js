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

// ---------- guards: the AI line is only used if it passes every check ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Words that need knowledge we do not give the AI (stats, milestones, over numbers, context)
const BANNED =
  /\b(duck|century|ton|fifty|half-century|hat-trick|maiden|record|milestone|career|season|tournament|series|total|partnership|target|chase|required|pressure|crowd|stadium|weather|earlier|previous|already|again|another|consecutive|back-to-back|debut|captain|streak|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final|opening|closing)\b/i;

const BAT_VERBS =
  "hit|hits|struck|strikes|smashed|smashes|slammed|slams|launched|launches|lofted|lofts|drove|drives|pulled|pulls|cut|cuts|swept|sweeps|clipped|clips|nudged|nudges|flicked|flicks|punched|punches|guided|guides|dispatched|dispatches|blasted|blasts|heaved|heaves|slogged|slogs|hammered|hammers|belted|belts|whipped|whips|steered|steers|dabbed|dabs|tucked|tucks|scored|scores|collected|collects";
const BOWL_VERBS =
  "bowled|bowls|delivered|delivers|dismissed|dismisses|trapped|traps|cleaned";

const NUMBER_WORDS = { single: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

export function check(text, b) {
  // 1. Digits must be numbers that exist in the ball data
  const allowedNums = new Set([
    String(b.runs), String(b.batterRuns), String(b.over), String(b.ball),
    `${b.over}.${b.ball}`,
  ]);
  for (const n of text.match(/\d+(\.\d+)?/g) || []) {
    if (!allowedNums.has(n)) return "unknown number";
  }

  // 2. No words that need outside knowledge
  if (BANNED.test(text)) return "banned word";
  if (/\b(covers?|midwicket|mid-on|mid-off|square leg|fine leg|third man|gully|slips?|long-on|long-off|down the ground|to the bowler|back to the bowler|through the)\b/i.test(text)) {
    return "invented detail";
  }

  // 3. It must be about the players in this ball
  const lower = text.toLowerCase();
  const tokens = `${b.batter} ${b.bowler}`
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2);
  if (!tokens.some((t) => lower.includes(t))) return "no player named";

  // 4. Roles: the batter hits, the bowler bowls
  if (new RegExp(`\\b${esc(b.bowler)}\\s+(?:${BAT_VERBS})\\b`, "i").test(text)) {
    return "bowler given a batting action";
  }
  if (new RegExp(`\\b${esc(b.batter)}\\s+(?:${BOWL_VERBS})\\b`, "i").test(text)) {
    return "batter given a bowling action";
  }

  // 5. Runs described in words must match the data
  const okRuns = new Set([b.runs, b.batterRuns]);
  for (const [word, n] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}s?\\b`, "i").test(text) && !okRuns.has(n)) {
      return `says "${word}" but runs differ`;
    }
  }
  if (/\b(boundary|maximum|sixer)\b/i.test(text) && b.batterRuns < 4) {
    return "boundary claimed without one";
  }

  // 6. Wickets: never invent one, never ignore one
  const wicketWords =
    /\b(out|wicket|dismiss\w*|bowled|caught|lbw|stumped|run-out|removed|departs)\b/i;
  if (b.isWicket && !wicketWords.test(text)) return "wicket not mentioned";
  if (!b.isWicket && /\b(out|wicket|dismiss\w*|caught|lbw|stumped|run-out)\b/i.test(text)) {
    return "wicket invented";
  }

  return null; // all checks passed
}

const SYSTEM_PROMPT =
  "You are a cricket commentator. Write exactly ONE short sentence (maximum 20 words) " +
  "about the single delivery described by the user. Use ONLY the facts given. " +
  "The BATTER plays the shot and scores the runs. The BOWLER delivers the ball and " +
  "takes wickets. Never say the bowler hit a shot, and never say the batter bowled. " +
  "Do not mention any over number or ball number, team totals, scores, records, " +
  "milestones, a player's earlier performance, ducks, statistics, weather or the crowd. " +
  "Do not add numbers. Reply with the sentence only, no quotes.";

function factsText(b) {
  let outcome;
  if (b.isWicket) outcome = `WICKET. The batter is out, ${b.wicketType}.`;
  else if (b.extra === "wide") outcome = `A wide. ${runs(b.runs)} added as an extra.`;
  else if (b.extra === "noball") {
    outcome = `A no-ball. ${runs(b.runs)} in total, of which the batter hit ${b.batterRuns}.`;
  } else if (b.runs === 0) outcome = "A dot ball. No run.";
  else if (b.runs === 4) outcome = "The batter hit a FOUR.";
  else if (b.runs === 6) outcome = "The batter hit a SIX.";
  else outcome = `The batter scored ${runs(b.runs)}.`;

  return (
    `Batter: ${b.batter} (${b.battingTeam}). ` +
    `Bowler: ${b.bowler}. ` +
    `Result: ${outcome}`
  );
}

async function aiLine(b) {
  const r = await chat("commentary", {
    system: SYSTEM_PROMPT,
    user: factsText(b),
    temperature: 0.6,
    timeoutMs: 8000,
  });
  if (!r) return null;
  callTimes.push(Date.now());

  const text = r.text.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
  if (!text || text.length > 160) return null;

  const problem = check(text, b);
  if (problem) {
    console.log(`commentary: AI line rejected (${problem}), using template`);
    return null;
  }
  console.log("commentary: AI line from", r.model);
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