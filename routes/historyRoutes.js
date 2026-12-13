const express = require("express");
const crypto = require("crypto");
const { pool } = require("../db/pool");
const { SIGN_SECRET } = require("../config/env");
const { logLine, baseUrlOf } = require("../utils/helpers");

const router = express.Router();

function getUserFromRequest(req) {
  try {
    const auth = String(req.headers.authorization || "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return null;
    const expected = crypto.createHmac("sha256", SIGN_SECRET).update(payload).digest("base64url");
    if (sig !== expected) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.id || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

router.get("/api/history", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ ok: false, code: "LOGIN_REQUIRED", error: "Login to save your history" });
    }

    const base = baseUrlOf(req);
    const { rows } = await pool.query(`
      SELECT h.surl, h.watched_at,
             t.share_url, t.title, t.thumbnail_url, t.size_mb,
             t.duration_s, t.views, t.created_at,
             v.token AS active_token, v.default_quality,
             v.url_1080, v.url_720, v.url_480, v.url_360,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM watch_history h
      JOIN thumbnails t ON t.surl = h.surl
      LEFT JOIN videos v ON h.surl = v.surl AND v.expires_at > NOW()
      WHERE h.user_id = $1
      ORDER BY h.watched_at DESC
      LIMIT 100
    `, [user.id]);

    const videos = rows.map((r) => {
      const hasActive = Boolean(r.active_token);
      return {
        surl: r.surl,
        share_url: r.share_url,
        title: r.title,
        thumbnail_url: r.thumbnail_url || "",
        size_mb: Number(r.size_mb || 0),
        duration_s: r.duration_s || 0,
        views: r.views || 1,
        watched_at: r.watched_at,
        created_at: r.created_at || null,
        last_viewed_at: r.watched_at || r.created_at || null,
        cached_12h: hasActive,
        play_url: hasActive ? `${base}/fast_stream?token=${r.active_token}.m3u8` : "",
        quality: r.default_quality || "M3U8_AUTO_480",
        qualities: hasActive
          ? { "1080": r.url_1080 || "", "720": r.url_720 || "", "480": r.url_480 || "", "360": r.url_360 || "" }
          : {},
        expires_in_seconds: Math.max(0, r.rem_seconds || 0)
      };
    });

    res.json({ ok: true, count: videos.length, videos });
  } catch (e) {
    logLine(`HISTORY GET error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to load watch history" });
  }
});

router.post("/api/history", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) return res.json({ ok: false, skipped: true });

    let surl = String(req.body?.surl || "").trim();
    if (!surl && req.body?.url) {
      const m = String(req.body.url).match(/\/s\/([A-Za-z0-9_-]+)/);
      if (m) surl = m[1];
    }
    if (!surl) return res.status(400).json({ ok: false, error: "surl required" });

    await pool.query(`
      INSERT INTO watch_history (user_id, surl, watched_at)
      SELECT $1, $2, NOW()
      WHERE EXISTS (SELECT 1 FROM thumbnails WHERE surl = $2)
      ON CONFLICT (user_id, surl)
      DO UPDATE SET watched_at = NOW()
    `, [user.id, surl]);

    res.json({ ok: true });
  } catch (e) {
    logLine(`HISTORY POST error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to save watch history" });
  }
});

router.delete("/api/history", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ ok: false, code: "LOGIN_REQUIRED", error: "Login required" });
    }
    await pool.query("DELETE FROM watch_history WHERE user_id = $1", [user.id]);
    logLine(`HISTORY CLEARED | user_id=${user.id}`);
    return res.json({ ok: true });
  } catch (e) {
    logLine(`HISTORY DELETE error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to clear watch history" });
  }
});

module.exports = router;
