import "dotenv/config";
import express from "express";
import authRouter, { requireAuth } from "./auth.js";
import { pool, initDb } from "./db.js";

const app = express();
app.use(express.json());

// Required by the competition
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRouter);

// Test route: shows who is logged in
app.get("/api/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    "SELECT id, email, name, role FROM users WHERE id = $1",
    [req.user.id]
  );
  res.json({ user: rows[0] });
});

app.get("/", (req, res) => {
  res.send("Krikbuzz Live API is running");
});

const PORT = process.env.PORT || 3000;

initDb()
  .then(() => {
    app.listen(PORT, () => console.log("Server running on port " + PORT));
  })
  .catch((err) => {
    console.error("Database setup failed:", err);
    process.exit(1);
  });