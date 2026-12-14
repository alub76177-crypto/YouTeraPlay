#!/usr/bin/env node

/**
 * YouTeraPlay - Modular Node.js + PostgreSQL Backend
 */

const express = require("express");
const path = require("path");

const { HOST, PORT } = require("./config/env");
const { pool, initDb } = require("./db/pool");
const { logLine } = require("./utils/helpers");
const { securityHeaders, corsMiddleware, rateLimit } = require("./middleware/security");

const pageRoutes = require("./routes/pages");
const catalogRoutes = require("./routes/catalogRoutes");
const streamRoutes = require("./routes/streamRoutes");
const authRoutes = require("./routes/authRoutes");
const quotaRoutes = require("./routes/quotaRoutes");
const rewardRoutes = require("./routes/rewardRoutes");
const historyRoutes = require("./routes/historyRoutes");
const bookmarkRoutes = require("./routes/bookmarkRoutes");
const adsRoutes = require("./routes/adsRoutes");

const app = express();
app.disable("x-powered-by");
app.use(securityHeaders);
app.use(corsMiddleware);
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true, limit: "16kb" }));

// Request logger (tokens / passwords / keys log nahi hote)
app.use((req, res, next) => {
  if (!req.path.startsWith("/static")) {
    const target = req.body?.url || req.query?.url || req.query?.surl || "";
    const shortTarget = target ? ` | target=${String(target).slice(0, 45)}` : "";
    logLine(`REQ ${req.method} ${req.path}${shortTarget}`);
  }
  next();
});

app.use("/static", express.static(path.join(__dirname, "static")));

// ---- Rate limits ----
app.use(rateLimit({ windowMs: 60_000, max: 300 })); // har IP: 300 req/min
const authMsg = "Bahut zyada attempts. Thodi der baad try karein.";
app.post("/api/auth/login", rateLimit({ windowMs: 15 * 60_000, max: 20, message: authMsg }));
app.post("/api/auth/signup", rateLimit({ windowMs: 60 * 60_000, max: 10, message: authMsg }));
app.use("/create", rateLimit({ windowMs: 60_000, max: 20 }));
app.use("/files", rateLimit({ windowMs: 60_000, max: 20 }));
app.use("/download", rateLimit({ windowMs: 60_000, max: 20 }));
app.use("/api/ads", rateLimit({ windowMs: 60_000, max: 30 }));
app.use("/api/rewards", rateLimit({ windowMs: 60_000, max: 40 }));

// Mount Modular Routes
app.use("/", pageRoutes);
app.use("/", catalogRoutes);
app.use("/", authRoutes);
app.use("/", quotaRoutes);
app.use("/", rewardRoutes);
app.use("/", historyRoutes);
app.use("/", bookmarkRoutes);
app.use("/", adsRoutes);
app.use("/", streamRoutes);

// Generic error handler (stack trace / internal details client ko nahi jaate)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err && (err.status || err.statusCode) >= 400 && (err.status || err.statusCode) < 500
    ? (err.status || err.statusCode)
    : 500;
  if (status === 500) logLine(`UNHANDLED ${req.method} ${req.path}: ${err && err.message}`);
  res.status(status).json({ ok: false, error: status === 500 ? "Server error" : "Bad request" });
});

// Auto-Cleanup Every 10 Minutes
setInterval(async () => {
  try {
    const r = await pool.query("DELETE FROM videos WHERE expires_at <= NOW()");
    if (r.rowCount > 0) {
      logLine(`Auto-cleanup: ${r.rowCount} expired videos removed (thumbnails preserved)`);
    }
    await pool.query("DELETE FROM ad_sessions WHERE created_at < NOW() - INTERVAL '2 days'");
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