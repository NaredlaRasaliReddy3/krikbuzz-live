import { WebSocketServer } from "ws";
import { pool } from "./db.js";
import { onBall, toBall } from "./simulator.js";

// matchId -> set of connected fans
const rooms = new Map();
export function viewerCount(matchId) {
  return rooms.get(matchId)?.size || 0;
}

// Sends any message (such as chat) to every fan of a match
export function broadcast(matchId, payload) {
  const room = rooms.get(matchId);
  if (!room) return;
  const text = JSON.stringify(payload);
  for (const client of room) {
    if (client.ws.readyState === client.ws.OPEN) client.ws.send(text);
  }
}

export function attachHub(server) {
  const wss = new WebSocketServer({ noServer: true });

  // Only the /ws path is handled here
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, url);
    });
  });

  wss.on("connection", async (ws, req, url) => {
    const matchId = url.searchParams.get("matchId") || "demo";
    const since = Number.parseInt(url.searchParams.get("since"), 10);
    let lastSent = Number.isNaN(since) || since < 0 ? 0 : since;

    const client = { ws, replaying: true, queue: [] };

    // Sends one ball, but never one that was already sent or is older
    client.send = (ball) => {
      if (ball.seq <= lastSent) return;
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(ball));
        lastSent = ball.seq;
      }
    };

    // Join the room FIRST, so no live ball is missed during the replay
    if (!rooms.has(matchId)) rooms.set(matchId, new Set());
    rooms.get(matchId).add(client);

    ws.isAlive = true;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("error", () => {});
    ws.on("close", () => {
      rooms.get(matchId)?.delete(client);
    });

    // Replay every missed ball, in order, before any live ball
    try {
      const { rows } = await pool.query(
        "SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC",
        [matchId, lastSent]
      );
      for (const r of rows) client.send(toBall(r));
    } catch (err) {
      console.error("replay error:", err.message);
    }

    // Now go live, and send anything that arrived during the replay
    client.replaying = false;
    for (const ball of client.queue) client.send(ball);
    client.queue = [];
  });

  // Every new ball from the simulator goes to every fan of that match
  onBall((ball) => {
    const room = rooms.get(ball.matchId);
    if (!room) return;
    for (const client of room) {
      if (client.replaying) client.queue.push(ball);
      else client.send(ball);
    }
  });

  // Close dead connections, and keep good ones alive through proxies
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
}