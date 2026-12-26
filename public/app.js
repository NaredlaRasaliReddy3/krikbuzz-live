const MATCH_ID = "demo";
const MAX_FEED = 40;
const BUCKETS = ["0-5", "6-10", "11+"];
const $ = (id) => document.getElementById(id);

let lastSeq = 0;
let refreshTimer = null;
let session = loadSession();
let signupMode = false;
let nextOver = null;
const predicted = new Map(); // "innings-over" -> bucket
const chatIds = new Set();
const commSeen = new Set();

// ---------- session ----------
function loadSession() {
  try {
    return JSON.parse(localStorage.getItem("kb_session")) || null;
  } catch {
    return null;
  }
}

function saveSession(s) {
  session = s;
  try {
    if (s) localStorage.setItem("kb_session", JSON.stringify(s));
    else localStorage.removeItem("kb_session");
  } catch {}
}

// ---------- helpers ----------
function showError(msg) {
  const el = $("error");
  el.textContent = msg;
  el.hidden = !msg;
}

function setMsg(id, text, kind) {
  const el = $(id);
  el.textContent = text || "";
  el.className = "msg" + (kind ? " " + kind : "");
}

function setConn(on) {
  const el = $("conn");
  el.textContent = on ? "Live" : "Reconnecting...";
  el.className = "conn " + (on ? "on" : "off");
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  if (session) headers.Authorization = "Bearer " + session.token;
  const res = await fetch(url, { ...options, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const err = new Error((data && data.error) || "Request failed: " + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

function stat(label, value) {
  const span = document.createElement("span");
  span.append(label + " ");
  const b = document.createElement("b");
  b.textContent = value;
  span.append(b);
  return span;
}

// ---------- scoreboard ----------
async function refreshScore() {
  const data = await api(`/api/matches/${MATCH_ID}/scoreboard`);
  const board = data.scoreboard;
  const box = $("scoreboard");
  box.replaceChildren();

  if (board.length === 0) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "Match has not started yet.";
    box.append(p);
    return 0;
  }

  const cur = board[board.length - 1];
  const inningsShown = ((cur.innings - 1) % 2) + 1;

  const team = document.createElement("div");
  team.textContent = `${cur.battingTeam} (Innings ${inningsShown})`;

  const big = document.createElement("div");
  big.className = "big";
  big.textContent = `${cur.runs}/${cur.wickets}`;

  const stats = document.createElement("div");
  stats.className = "stats";
  stats.append(stat("Overs", cur.overs), stat("Run rate", cur.runRate.toFixed(2)));

  box.append(team, big, stats);
  return cur.lastSeq;
}

// ---------- auth ----------
function renderAuth() {
  const loggedIn = !!session;
  $("signed-in").hidden = !loggedIn;
  $("auth-form").hidden = loggedIn;
  if (loggedIn) $("who").textContent = session.user.name;

  $("name-row").hidden = !signupMode;
  $("auth-submit").textContent = signupMode ? "Sign up" : "Log in";
  $("auth-toggle").textContent = signupMode
    ? "Have an account? Log in"
    : "Need an account? Sign up";
  $("password").autocomplete = signupMode ? "new-password" : "current-password";

  // The chat box only works when logged in
  $("chat-text").disabled = !loggedIn;
  $("chat-send").disabled = !loggedIn;
  $("chat-text").placeholder = loggedIn ? "Say something about the match" : "Log in to chat";
}

$("auth-toggle").addEventListener("click", () => {
  signupMode = !signupMode;
  setMsg("auth-msg", "");
  renderAuth();
});

$("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  setMsg("auth-msg", "Please wait...");
  const body = {
    email: $("email").value.trim(),
    password: $("password").value,
  };
  if (signupMode) body.name = $("name").value.trim();

  try {
    const data = await api(
      signupMode ? "/api/auth/signup" : "/api/auth/login",
      { method: "POST", body: JSON.stringify(body) }
    );
    saveSession({ token: data.token, user: data.user });
    $("password").value = "";
    setMsg("auth-msg", "");
    renderAuth();
    renderBuckets();
    refreshLeaderboard();
  } catch (err) {
    setMsg("auth-msg", err.message, "bad");
  }
});

$("logout").addEventListener("click", () => {
  saveSession(null);
  renderAuth();
  renderBuckets();
  refreshLeaderboard();
});

// ---------- predictions ----------
function overKey() {
  return nextOver ? `${nextOver.innings}-${nextOver.over}` : "";
}

function renderBuckets() {
  const box = $("buckets");
  box.replaceChildren();
  if (!nextOver) return;

  const info = $("predict-info");
  const shownInnings = ((nextOver.innings - 1) % 2) + 1;
  info.textContent = session
    ? `Innings ${shownInnings}, over ${nextOver.over + 1}. How many runs will be scored?`
    : "Log in above to make a prediction.";

  const chosen = predicted.get(overKey());
  for (const b of BUCKETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bucket" + (chosen === b ? " chosen" : "");
    btn.textContent = b;
    btn.disabled = !session || !!chosen;
    btn.addEventListener("click", () => predict(b));
    box.append(btn);
  }
}

async function loadNextOver() {
  const data = await api(`/api/matches/${MATCH_ID}/predictions/next`);
  const changed = !nextOver || nextOver.innings !== data.innings || nextOver.over !== data.over;
  nextOver = { innings: data.innings, over: data.over };
  if (changed) {
    setMsg("predict-msg", "");
    renderBuckets();
  }
}

async function predict(bucket) {
  if (!nextOver) return;
  const target = { ...nextOver };
  try {
    await api(`/api/matches/${MATCH_ID}/predictions`, {
      method: "POST",
      body: JSON.stringify({ innings: target.innings, over: target.over, bucket }),
    });
    predicted.set(`${target.innings}-${target.over}`, bucket);
    setMsg("predict-msg", `Saved: ${bucket} runs in over ${target.over + 1}.`, "ok");
  } catch (err) {
    if (err.status === 401) {
      saveSession(null);
      renderAuth();
      setMsg("predict-msg", "Your login expired. Please log in again.", "bad");
    } else if (err.status === 409) {
      if (err.message.includes("already")) {
        predicted.set(`${target.innings}-${target.over}`, "?");
      }
      setMsg("predict-msg", err.message, "bad");
    } else {
      setMsg("predict-msg", err.message, "bad");
    }
  }
  renderBuckets();
}

// ---------- leaderboard ----------
async function refreshLeaderboard() {
  const data = await api(`/api/matches/${MATCH_ID}/leaderboard`);
  const list = $("lb");
  list.replaceChildren();
  $("lb-empty").hidden = data.leaderboard.length > 0;

  for (const row of data.leaderboard.slice(0, 10)) {
    const li = document.createElement("li");
    if (session && session.user.id === row.userId) li.className = "me";

    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = row.rank;

    const who = document.createElement("span");
    who.className = "who";
    who.textContent = row.name;

    const pts = document.createElement("span");
    pts.className = "pts";
    pts.textContent = row.points + " pts";

    li.append(rank, who, pts);
    list.append(li);
  }
}

// ---------- chat ----------
function addChat(m) {
  if (chatIds.has(m.id)) return;
  chatIds.add(m.id);
  $("chat-empty").hidden = true;

  const list = $("chat-list");
  const li = document.createElement("li");
  if (session && session.user.id === m.user.id) li.className = "mine";

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = m.user.name + ":";

  const text = document.createElement("span");
  text.textContent = m.text;

  li.append(name, text);
  list.append(li);
  while (list.children.length > 50) list.firstChild.remove();
  list.scrollTop = list.scrollHeight;
}

async function loadChat() {
  const data = await api(`/api/matches/${MATCH_ID}/chat`);
  for (const m of data.messages) addChat(m);
}

$("chat-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!session) return;
  const input = $("chat-text");
  const text = input.value.trim();
  if (!text) return;

  $("chat-send").disabled = true;
  try {
    const data = await api(`/api/matches/${MATCH_ID}/chat`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });
    addChat(data.message);
    input.value = "";
    setMsg("chat-msg", "");
  } catch (err) {
    if (err.status === 401) {
      saveSession(null);
      renderAuth();
      setMsg("chat-msg", "Your login expired. Please log in again.", "bad");
    } else if (err.status === 429) {
      setMsg("chat-msg", "You are sending messages too fast. Wait a few seconds.", "bad");
    } else {
      setMsg("chat-msg", err.message, "bad");
    }
  }
  $("chat-send").disabled = !session;
  input.focus();
});

function addCommentaryLine(seq, overText, text) {
  if (!text || commSeen.has(seq)) return;
  commSeen.add(seq);
  $("comm-empty").hidden = true;
  const list = $("comm-list");

  const li = document.createElement("li");
  const o = document.createElement("span");
  o.className = "c-over";
  o.textContent = overText;
  const t = document.createElement("span");
  t.textContent = text;
  li.append(o, t);

  list.prepend(li);
  while (list.children.length > 8) list.lastChild.remove();
}
// ---------- feed ----------
function describe(ball) {
  let text = String(ball.runs);
  let cls = "badge";
  if (ball.isWicket) { text = "W"; cls += " wicket"; }
  else if (ball.extra === "wide") { text = "Wd"; cls += " extra"; }
  else if (ball.extra === "noball") { text = "Nb"; cls += " extra"; }
  else if (ball.runs === 4) cls += " four";
  else if (ball.runs === 6) cls += " six";
  return { text, cls };
}

function addBall(ball) {
  $("feed-empty").hidden = true;
  const feed = $("feed");

  const li = document.createElement("li");
  li.dataset.seq = ball.seq;

  const over = document.createElement("span");
  over.className = "over";
  over.textContent = `${ball.over}.${ball.ball}`;

  const { text, cls } = describe(ball);
  const badge = document.createElement("span");
  badge.className = cls;
  badge.textContent = text;

  const info = document.createElement("span");
  info.className = "info";

  const main = document.createElement("span");
  main.textContent = ball.isWicket
    ? `${ball.bowler} to ${ball.batter}: OUT (${ball.wicketType})`
    : `${ball.bowler} to ${ball.batter}`;

  const line = document.createElement("span");
  line.className = "commentary";
  line.textContent = ball.commentary || "";

  info.append(main, line);
  li.append(over, badge, info);
  feed.prepend(li);
  while (feed.children.length > MAX_FEED) feed.lastChild.remove();
  if (ball.commentary) addCommentaryLine(ball.seq, `${ball.over}.${ball.ball}`, ball.commentary);
}
function setCommentary(seq, text) {
  const li = document.querySelector(`#feed li[data-seq="${seq}"]`);
  if (!li) return;
  const el = li.querySelector(".commentary");
  if (el) el.textContent = text;
  addCommentaryLine(seq, li.querySelector(".over").textContent, text);
}

// ---------- realtime ----------
// During a replay many balls arrive at once, so wait a moment before refreshing
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshScore().catch(() => showError("Could not update the score."));
    loadNextOver().catch(() => {});
    refreshLeaderboard().catch(() => {});
  }, 200);
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(
    `${proto}://${location.host}/ws?matchId=${MATCH_ID}&since=${lastSeq}`
  );

  ws.onopen = () => {
    setConn(true);
    // Pick up any chat messages missed while offline
    loadChat().catch(() => {});
  };

  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === "chat") {
      addChat(msg);
      return;
    }
    if (msg.type === "commentary") {
      setCommentary(msg.seq, msg.text);
      return;
    }
    if (msg.type !== "ball" || msg.seq <= lastSeq) return;
    lastSeq = msg.seq;
    addBall(msg);
    scheduleRefresh();
  };

  // On a dropped connection, retry with the last seq we saw, so nothing is missed
  ws.onclose = () => {
    setConn(false);
    setTimeout(connect, 2000);
  };
}

async function start() {
  renderAuth();
  try {
    const matches = await api("/api/matches");
    const m = matches.matches.find((x) => x.id === MATCH_ID);
    if (m) $("score-title").textContent = m.name;

    const latest = await refreshScore();

    // Show the most recent 30 balls, oldest first so the newest ends up on top
    const from = Math.max(0, latest - 30);
    const data = await api(`/api/matches/${MATCH_ID}/balls?since=${from}`);
    for (const b of data.balls) {
      addBall(b);
      lastSeq = b.seq;
    }
    await loadNextOver();
    await refreshLeaderboard();
    showError("");
  } catch (err) {
    showError("Could not load the match. Please refresh.");
  }
  connect();
}
// ---------- ask the match (typed or spoken) ----------
function speak(text) {
  if (!("speechSynthesis" in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-IN";
  speechSynthesis.speak(u);
}

async function askQuestion(q, byVoice) {
  const out = $("ask-answer");
  $("ask-send").disabled = true;
  out.textContent = "Thinking...";
  try {
    const data = await api(`/api/matches/${MATCH_ID}/ask`, {
      method: "POST",
      body: JSON.stringify({ question: q }),
    });
    out.textContent = data.answer;
    if (byVoice) speak(data.answer); // spoken questions get spoken answers
  } catch (err) {
    out.textContent =
      err.status === 429 ? "Too many questions. Please wait a moment." : err.message;
  }
  $("ask-send").disabled = false;
}

$("ask-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("ask-text").value.trim();
  if (q) askQuestion(q, false);
});

// Microphone button (shown only if the browser supports speech recognition)
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Recognition) {
  const mic = $("ask-mic");
  mic.hidden = false;
  let listening = false;

  const rec = new Recognition();
  rec.lang = "en-IN";
  rec.interimResults = false;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    listening = true;
    mic.textContent = "Listening...";
    mic.setAttribute("aria-pressed", "true");
  };
  rec.onend = () => {
    listening = false;
    mic.textContent = "🎤 Speak";
    mic.setAttribute("aria-pressed", "false");
  };
  rec.onerror = (e) => {
    const msg = {
      "not-allowed": "Microphone is blocked. Allow it in your browser's site settings, or type your question instead.",
      "service-not-allowed": "Voice input is not available in this browser. Please type your question.",
      "no-speech": "I did not hear anything. Please try again.",
      "network": "Voice needs an internet connection. Please try again.",
    };
    $("ask-answer").textContent =
      msg[e.error] || "Could not hear that. Please type your question instead.";
  };
  
  rec.onresult = (e) => {
    const text = e.results[0][0].transcript;
    $("ask-text").value = text;
    askQuestion(text, true);
  };

  mic.addEventListener("click", () => {
    if (listening) {
      rec.stop();
      return;
    }
    try {
      rec.start();
    } catch {}
  });
}


start();