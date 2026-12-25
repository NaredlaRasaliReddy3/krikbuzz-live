import "dotenv/config";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import authRouter, { requireAuth } from "./auth.js";
import matchesRouter from "./matches.js";
import predictionsRouter, { initPredictions } from "./predictions.js";
import chatRouter from "./chat.js";
import askRouter from "./ask.js";
import { pool, initDb } from "./db.js";
import { startSimulator } from "./simulator.js";
import { startCommentary } from "./commentary.js";
import { startCleanup } from "./cleanup.js";
import { attachHub } from "./hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.set("trust proxy", 1); // Render sits in front of the app, so req.ip is the real visitor
app.use(express.json());

// Required by the competition
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRouter);
app.use("/api/matches", matchesRouter);
app.use("/api/matches", predictionsRouter);
app.use("/api/matches", chatRouter);
app.use("/api/matches", askRouter);

app.get("/api/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, email, name, role FROM users WHERE id = $1",
    [req.user.id]
  );
  res.json({ user: rows[0] });
});

// The fan screen
app.use(express.static(path.join(__dirname, "..", "public")));

const PORT = process.env.PORT || 3000;
const server = http.createServer(app);
attachHub(server);

initDb()
  .then(() => {
    server.listen(PORT, () => console.log("Server running on port " + PORT));
    initPredictions();
    startCommentary();
    if (process.env.RUN_SIMULATOR === "true") {
      startSimulator();
      startCleanup();
    }
  })
  .catch((err) => {
    console.error("Database setup failed:", err);
    process.exit(1);
  });