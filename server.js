#!/usr/bin/env node

/**
 * YouTeraPlay - Modular Node.js + PostgreSQL Backend
 */

const express = require("express");
const cors = require("cors");
const path = require("path");

const { HOST, PORT } = require("./config/env");
const { pool, initDb } = require("./db/pool");
const { logLine } = require("./utils/helpers");

const pageRoutes = require("./routes/pages");
const catalogRoutes = require("./routes/catalogRoutes");
const streamRoutes = require("./routes/streamRoutes");
const authRoutes = require("./routes/authRoutes");
const quotaRoutes = require("./routes/quotaRoutes");
const rewardRoutes = require("./routes/rewardRoutes");
const historyRoutes = require("./routes/historyRoutes");
const bookmarkRoutes = require("./routes/bookmarkRoutes");

const app = express();
app.use(cors());
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true, limit: "16kb" }));

// Live Activity Logger for Every Incoming Request
app.use((req, res, next) => {
  if (!req.path.startsWith("/static")) {
    const target = req.body?.url || req.query?.url || req.query?.surl || req.query?.token || "";
    const shortTarget = target ? ` | target=${String(target).slice(0, 45)}` : "";
    logLine(`REQ ${req.method} ${req.path}${shortTarget}`);
  }
  next();
});

app.use("/static", express.static(path.join(__dirname, "static")));

// Mount Modular Routes
app.use("/", pageRoutes);
app.use("/", catalogRoutes);
app.use("/", authRoutes);
app.use("/", quotaRoutes);
app.use("/", rewardRoutes);
app.use("/", historyRoutes);
app.use("/", bookmarkRoutes);
app.use("/", streamRoutes);

// Auto-Cleanup Expired Videos Every 10 Minutes
setInterval(async () => {
  try {
    const r = await pool.query("DELETE FROM videos WHERE expires_at <= NOW()");
    if (r.rowCount > 0) {
      logLine(`Auto-cleanup: ${r.rowCount} expired videos removed (thumbnails preserved)`);
    }
  } catch (e) {
    logLine(`Cleanup error: ${e.message}`);
  }
}, 600000);

// Start Server
initDb()
  .then(() => {
    app.listen(PORT, HOST, () => {
      logLine(`YouTeraPlay Modular Server running on http://${HOST}:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize PostgreSQL:", err.message);
    process.exit(1);
  });