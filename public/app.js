const MATCH_ID = "demo";
const MAX_FEED = 40;
const $ = (id) => document.getElementById(id);

let lastSeq = 0;
let scoreTimer = null;

function showError(msg) {
  const el = $("error");
  el.textContent = msg;
  el.hidden = !msg;
}

function setConn(on) {
  const el = $("conn");
  el.textContent = on ? "Live" : "Reconnecting...";
  el.className = "conn " + (on ? "on" : "off");
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Request failed: " + res.status);
  return res.json();
}

function stat(label, value) {
  const span = document.createElement("span");
  span.append(label + " ");
  const b = document.createElement("b");
  b.textContent = value;
  span.append(b);
  return span;
}

async function refreshScore() {
  const data = await getJson(`/api/matches/${MATCH_ID}/scoreboard`);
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

  const team = document.createElement("div");
  team.textContent = `${cur.battingTeam} (Innings ${((cur.innings - 1) % 2) + 1})`;
  

  const big = document.createElement("div");
  big.className = "big";
  big.textContent = `${cur.runs}/${cur.wickets}`;

  const stats = document.createElement("div");
  stats.className = "stats";
  stats.append(stat("Overs", cur.overs), stat("Run rate", cur.runRate.toFixed(2)));

  box.append(team, big, stats);
  return cur.lastSeq;
}

// During a replay many balls arrive at once, so wait a moment before refreshing
function scheduleScoreRefresh() {
  clearTimeout(scoreTimer);
  scoreTimer = setTimeout(() => {
    refreshScore().catch(() => showError("Could not update the score."));
  }, 150);
}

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

  const over = document.createElement("span");
  over.className = "over";
  over.textContent = `${ball.over}.${ball.ball}`;

  const { text, cls } = describe(ball);
  const badge = document.createElement("span");
  badge.className = cls;
  badge.textContent = text;

  const info = document.createElement("span");
  info.textContent = ball.isWicket
    ? `${ball.bowler} to ${ball.batter}: OUT (${ball.wicketType})`
    : `${ball.bowler} to ${ball.batter}`;

  li.append(over, badge, info);
  feed.prepend(li);
  while (feed.children.length > MAX_FEED) feed.lastChild.remove();
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(
    `${proto}://${location.host}/ws?matchId=${MATCH_ID}&since=${lastSeq}`
  );

  ws.onopen = () => setConn(true);

  ws.onmessage = (e) => {
    const ball = JSON.parse(e.data);
    if (ball.type !== "ball" || ball.seq <= lastSeq) return;
    lastSeq = ball.seq;
    addBall(ball);
    scheduleScoreRefresh();
  };

  // On a dropped connection, retry with the last seq we saw, so nothing is missed
  ws.onclose = () => {
    setConn(false);
    setTimeout(connect, 2000);
  };
}

async function start() {
  try {
    const matches = await getJson("/api/matches");
    const m = matches.matches.find((x) => x.id === MATCH_ID);
    if (m) $("score-title").textContent = m.name;

    const latest = await refreshScore();

    // Show the most recent 30 balls, oldest first so the newest ends up on top
    const from = Math.max(0, latest - 30);
    const data = await getJson(`/api/matches/${MATCH_ID}/balls?since=${from}`);
    for (const b of data.balls) {
      addBall(b);
      lastSeq = b.seq;
    }
    showError("");
  } catch (err) {
    showError("Could not load the match. Please refresh.");
  }
  connect();
}

start();