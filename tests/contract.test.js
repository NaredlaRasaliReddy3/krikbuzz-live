import test from "node:test";
import assert from "node:assert/strict";

// These tests call the LIVE app, the same way the judges' tests do.
// To test another address: $env:BASE_URL="http://localhost:3000"
const BASE = (process.env.BASE_URL || "https://krikbuzz-live-voyw.onrender.com").replace(/\/$/, "");
const WS_BASE = BASE.replace(/^http/, "ws");
const ADMIN = {
  email: process.env.TEST_ADMIN_EMAIL || "admin@krikbuzz.test",
  password: process.env.TEST_ADMIN_PASSWORD || "Admin@12345",
};
const stamp = Date.now();

async function call(method, path, { body, token } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

async function newFan(label) {
  const r = await call("POST", "/api/auth/signup", {
    body: {
      email: `tester-${label}-${stamp}@krikbuzz.test`,
      password: "Test@12345",
      name: "Contract Test",
    },
  });
  assert.equal(r.status, 201, "signup should work");
  return r.data.token;
}

async function lastSeq() {
  const r = await call("GET", "/api/matches/demo/scoreboard");
  const board = r.data.scoreboard;
  return board[board.length - 1].lastSeq;
}

// Opens a WebSocket, records every message with its arrival time, closes after ms
function listen(url, ms) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const got = [];
    const timer = setTimeout(() => {
      ws.close();
      resolve(got);
    }, ms);
    ws.onmessage = (e) => {
      try {
        got.push({ ...JSON.parse(e.data), at: Date.now() });
      } catch {}
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error"));
    };
  });
}

// ---------- health ----------
test("GET /api/health", async () => {
  const r = await call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { status: "ok" });
});

// ---------- auth and roles ----------
test("signup, login and bad logins", async () => {
  const email = `tester-auth-${stamp}@krikbuzz.test`;
  const body = { email, password: "Test@12345", name: "Contract Test" };

  const up = await call("POST", "/api/auth/signup", { body });
  assert.equal(up.status, 201);
  assert.ok(up.data.token);
  assert.equal(up.data.user.role, "fan");

  assert.equal((await call("POST", "/api/auth/signup", { body })).status, 409);

  const ok = await call("POST", "/api/auth/login", { body: { email, password: body.password } });
  assert.equal(ok.status, 200);
  assert.ok(ok.data.token);

  assert.equal((await call("POST", "/api/auth/login", { body: { email, password: "wrong" } })).status, 401);
  assert.equal((await call("POST", "/api/auth/signup", { body: { email } })).status, 400);
});

test("a user cannot make themselves admin when signing up", async () => {
  const r = await call("POST", "/api/auth/signup", {
    body: {
      email: `tester-role-${stamp}@krikbuzz.test`,
      password: "Test@12345",
      name: "Contract Test",
      role: "admin",
    },
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, "fan");
});

// ---------- matches, balls and scoreboard ----------
test("GET /api/matches lists the demo match", async () => {
  const r = await call("GET", "/api/matches");
  assert.equal(r.status, 200);
  assert.ok(r.data.matches.some((m) => m.id === "demo"));
});

test("balls?since returns only newer balls, in order", async () => {
  const all = (await call("GET", "/api/matches/demo/balls?since=0")).data.balls;
  assert.ok(all.length > 20, "the demo match should have balls");
  for (let i = 1; i < all.length; i++) {
    assert.equal(all[i].seq, all[i - 1].seq + 1, "seq goes up one at a time");
  }

  const mid = all[Math.floor(all.length / 2)].seq;
  const part = (await call("GET", `/api/matches/demo/balls?since=${mid}`)).data.balls;
  assert.ok(part.length > 0);
  assert.equal(part[0].seq, mid + 1);
  assert.ok(part.every((b) => b.seq > mid));
  assert.equal(part[0].type, "ball");
});

test("scoreboard is correct to the ball (legal balls only)", async () => {
  const board = (await call("GET", "/api/matches/demo/scoreboard")).data.scoreboard;
  const cur = board[board.length - 1];
  const balls = (await call("GET", "/api/matches/demo/balls?since=0")).data.balls.filter(
    (b) => b.innings === cur.innings && b.seq <= cur.lastSeq
  );

  const runs = balls.reduce((s, b) => s + b.runs, 0);
  const wickets = balls.filter((b) => b.isWicket).length;
  const legal = balls.filter((b) => b.legal).length;

  assert.equal(cur.runs, runs);
  assert.equal(cur.wickets, wickets);
  assert.equal(cur.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
  if (legal > 0) {
    assert.equal(cur.runRate, Number((runs / (legal / 6)).toFixed(2)));
  }
});

// ---------- realtime ----------
test("WebSocket replays missed balls in order, then goes live", { timeout: 60000 }, async () => {
  const last = await lastSeq();
  const since = last - 5;
  const msgs = await listen(`${WS_BASE}/ws?matchId=demo&since=${since}`, 15000);
  const balls = msgs.filter((m) => m.type === "ball");

  assert.ok(balls.length >= 6, "5 missed balls and at least one live ball");
  assert.equal(balls[0].seq, since + 1, "replay starts right after the last seq the fan saw");
  for (let i = 1; i < balls.length; i++) {
    assert.equal(balls[i].seq, balls[i - 1].seq + 1, "no gaps and no repeats");
  }
  assert.ok(balls[balls.length - 1].seq > last, "live balls follow the replay");
});

test("50 fans get every live ball within 1 second of each other", { timeout: 90000 }, async () => {
  const last = await lastSeq();
  const clients = await Promise.all(
    Array.from({ length: 50 }, () => listen(`${WS_BASE}/ws?matchId=demo&since=${last}`, 22000))
  );

  // only look at balls that were certainly live after all 20 fans had connected
  const seen = clients.map(
    (c) => new Map(c.filter((m) => m.type === "ball" && m.seq > last + 3).map((m) => [m.seq, m.at]))
  );
  const common = [...seen[0].keys()].filter((seq) => seen.every((m) => m.has(seq)));
  assert.ok(common.length >= 2, "all fans should receive the same live balls");

  for (const seq of common) {
    const times = seen.map((m) => m.get(seq));
    const spread = Math.max(...times) - Math.min(...times);
    assert.ok(spread < 1000, `ball ${seq} reached the fans ${spread} ms apart`);
  }
});

// ---------- predictions and leaderboard ----------
test("predictions: login needed, valid bucket, one per over, locked overs", { timeout: 60000 }, async () => {
  const next0 = (await call("GET", "/api/matches/demo/predictions/next")).data;
  const noLogin = await call("POST", "/api/matches/demo/predictions", {
    body: { innings: next0.innings, over: next0.over, bucket: "6-10" },
  });
  assert.equal(noLogin.status, 401);

  const token = await newFan("pred");

  const badBucket = await call("POST", "/api/matches/demo/predictions", {
    token,
    body: { innings: next0.innings, over: next0.over, bucket: "99" },
  });
  assert.equal(badBucket.status, 400);

  // predict the next over (try again if that over starts while we are sending)
  let made = null;
  for (let i = 0; i < 4 && !made; i++) {
    const next = (await call("GET", "/api/matches/demo/predictions/next")).data;
    const body = { innings: next.innings, over: next.over, bucket: "6-10" };
    const r = await call("POST", "/api/matches/demo/predictions", { token, body });
    if (r.status === 201) made = body;
    else assert.equal(r.status, 409);
  }
  assert.ok(made, "a prediction should be saved");

  const dup = await call("POST", "/api/matches/demo/predictions", { token, body: made });
  assert.equal(dup.status, 409, "one prediction per fan per over");

  // an over that has already started is locked
  const now = (await call("GET", "/api/matches/demo/predictions/next")).data;
  let past = null;
  if (now.over > 0) past = { innings: now.innings, over: now.over - 1, bucket: "0-5" };
  else if (now.innings > 1) past = { innings: now.innings - 1, over: 19, bucket: "0-5" };
  if (past) {
    const locked = await call("POST", "/api/matches/demo/predictions", { token, body: past });
    assert.equal(locked.status, 409);
  }
});

test("GET leaderboard is sorted by points", async () => {
  const r = await call("GET", "/api/matches/demo/leaderboard");
  assert.equal(r.status, 200);
  const rows = r.data.leaderboard;
  assert.ok(Array.isArray(rows));
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i - 1].points >= rows[i].points);
  }
});

// ---------- chat ----------
test("chat: login needed, abuse blocked with 422, normal message saved", async () => {
  const text = { text: "Great match so far!" };
  assert.equal((await call("POST", "/api/matches/demo/chat", { body: text })).status, 401);

  const token = await newFan("chat");
  assert.equal((await call("POST", "/api/matches/demo/chat", { token, body: { text: "  " } })).status, 400);

  const bad = await call("POST", "/api/matches/demo/chat", {
    token,
    body: { text: "you are a stupid idiot" },
  });
  assert.equal(bad.status, 422);

  const ok = await call("POST", "/api/matches/demo/chat", { token, body: text });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.message.text, text.text);
});

test("chat rate limit: 5 messages per 10 seconds", async () => {
  const token = await newFan("rate");
  const statuses = [];
  for (let i = 0; i < 7; i++) {
    const r = await call("POST", "/api/matches/demo/chat", {
      token,
      body: { text: "Great match so far!" },
    });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses.slice(0, 5), [201, 201, 201, 201, 201]);
  assert.equal(statuses[5], 429);
});

// ---------- ask the match ----------
test("ask the match answers from data and refuses the rest", { timeout: 60000 }, async () => {
  assert.equal((await call("POST", "/api/matches/demo/ask", { body: {} })).status, 400);

  const top = await call("POST", "/api/matches/demo/ask", { body: { question: "Who is the top scorer?" } });
  assert.equal(top.status, 200);
  assert.equal(typeof top.data.answer, "string");
  assert.equal(top.data.refused, false);
  assert.match(top.data.answer, /\d/, "the answer contains a number from the database");

  const predict = await call("POST", "/api/matches/demo/ask", { body: { question: "Who will win the match?" } });
  assert.equal(predict.data.refused, true);

  const stranger = await call("POST", "/api/matches/demo/ask", {
    body: { question: "How many runs has Virat Kohli scored?" },
  });
  assert.equal(stranger.data.refused, true);
  assert.match(stranger.data.answer, /no data/i);
});

// ---------- admin only ----------
test("POST simulate: 401 without login, 403 for a fan, 201 for an admin", async () => {
  const body = { count: 1 };
  assert.equal((await call("POST", "/api/matches/demo/simulate", { body })).status, 401);

  const fan = await newFan("sim");
  assert.equal((await call("POST", "/api/matches/demo/simulate", { token: fan, body })).status, 403);

  const login = await call("POST", "/api/auth/login", { body: ADMIN });
  assert.equal(login.status, 200, "the judge admin login should work");
  assert.equal(login.data.user.role, "admin");

  const sim = await call("POST", "/api/matches/demo/simulate", { token: login.data.token, body });
  assert.equal(sim.status, 201);
  assert.equal(sim.data.simulated, 1);
  assert.equal(typeof sim.data.lastSeq, "number");
});