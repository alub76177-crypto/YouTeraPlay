const express = require("express");
const path = require("path");
const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");

const router = express.Router();
const staticDir = path.join(__dirname, "..", "static");

router.get("/", (req, res) => {
  res.sendFile(path.join(staticDir, "index.html"));
});

router.get(["/public", "/public/"], (req, res) => {
  res.sendFile(path.join(staticDir, "public.html"));
});

router.get(["/rewards", "/rewards/"], (req, res) => {
  res.sendFile(path.join(staticDir, "rewards.html"));
});

router.get(["/bookmarks", "/bookmarks/"], (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.sendFile(path.join(staticDir, "bookmarks.html"));
});

router.get(["/history", "/history/"], (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.sendFile(path.join(staticDir, "history.html"));
});

router.get("/privacy", (req, res) => {
  res.sendFile(path.join(staticDir, "privacy.html"));
});

router.get("/terms", (req, res) => {
  res.sendFile(path.join(staticDir, "terms.html"));
});

router.get("/dmca", (req, res) => {
  res.sendFile(path.join(staticDir, "dmca.html"));
});

// Old URL -> new URL (keeps old bookmarks/links working, incl. ?v=...)
router.get(["/trending", "/trending/"], (req, res) => {
  const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
  res.redirect(301, "/public" + qs);
});

router.get("/health", async (req, res) => {
  try {
    const v = await pool.query("SELECT COUNT(*)::INT AS c FROM videos WHERE expires_at > NOW()");
    const t = await pool.query("SELECT COUNT(*)::INT AS c FROM thumbnails");
    res.json({
      ok: true,
      cookie_set: Boolean(cookieHeader()),
      active_videos: v.rows[0].c,
      saved_thumbnails: t.rows[0].c
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
