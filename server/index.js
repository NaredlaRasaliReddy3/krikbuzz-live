import express from "express";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json());

// Required by the competition
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

// Temporary home page, we will replace it with the React app later
app.get("/", (req, res) => {
  res.send("Krikbuzz Live API is running");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server running on port " + PORT);
});