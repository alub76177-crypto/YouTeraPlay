const express = require("express");
const path = require("path");
const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");

const router = express.Router();
const staticDir = path.join(__dirname, "..", "static");

router.get("/", (req, res) => {
  res.sendFile(path.join(staticDir, "index.html"));
});

router.get(["/trending", "/trending/"], (req, res) => {
  res.sendFile(path.join(staticDir, "trending.html"));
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
