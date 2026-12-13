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
  } catch {
    return null;
  }
}

router.get("/api/bookmarks/ids", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) return res.json({ ok: true, loggedIn: false, surls: [] });
    const { rows } = await pool.query(
      "SELECT surl FROM bookmarks WHERE user_id = $1 ORDER BY created_at DESC",
      [user.id]
    );
    return res.json({ ok: true, loggedIn: true, surls: rows.map((r) => r.surl) });
  } catch (e) {
    logLine(`BOOKMARKS IDS error: ${e.message}`);
    return res.status(500).json({ ok: false, surls: [] });
  }
});

router.get("/api/bookmarks", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ ok: false, code: "LOGIN_REQUIRED", error: "Login to view your bookmarks" });
    }

    const base = baseUrlOf(req);
    const { rows } = await pool.query(`
      SELECT b.surl, b.created_at AS bookmarked_at,
             t.share_url, t.title, t.thumbnail_url, t.size_mb,
             t.duration_s, t.views, t.created_at,
             v.token AS active_token, v.default_quality,
             v.url_1080, v.url_720, v.url_480, v.url_360,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM bookmarks b
      JOIN thumbnails t ON t.surl = b.surl
      LEFT JOIN videos v ON b.surl = v.surl AND v.expires_at > NOW()
      WHERE b.user_id = $1
      ORDER BY b.created_at DESC
      LIMIT 200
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
        bookmarked_at: r.bookmarked_at,
        created_at: r.created_at || null,
        cached_12h: hasActive,
        play_url: hasActive ? `${base}/fast_stream?token=${r.active_token}.m3u8` : "",
        quality: r.default_quality || "M3U8_AUTO_480",
        qualities: hasActive
          ? { "1080": r.url_1080 || "", "720": r.url_720 || "", "480": r.url_480 || "", "360": r.url_360 || "" }
          : {},
        expires_in_seconds: Math.max(0, r.rem_seconds || 0)
      };
    });

    return res.json({ ok: true, count: videos.length, videos });
  } catch (e) {
    logLine(`BOOKMARKS GET error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to load bookmarks" });
  }
});

router.post("/api/bookmarks/toggle", async (req, res) => {
  try {
    const user = getUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ ok: false, code: "LOGIN_REQUIRED", error: "Login required" });
    }

    let surl = String(req.body?.surl || "").trim();
    if (!surl && req.body?.url) {
      const m = String(req.body.url).match(/\/s\/([A-Za-z0-9_-]+)/);
      if (m) surl = m[1];
    }
    if (!surl) return res.status(400).json({ ok: false, error: "surl required" });

    const del = await pool.query(
      "DELETE FROM bookmarks WHERE user_id = $1 AND surl = $2 RETURNING surl",
      [user.id, surl]
    );
    if (del.rowCount > 0) {
      return res.json({ ok: true, bookmarked: false, surl });
    }

    const ins = await pool.query(`
      INSERT INTO bookmarks (user_id, surl, created_at)
      SELECT $1, $2, NOW()
      WHERE EXISTS (SELECT 1 FROM thumbnails WHERE surl = $2)
      ON CONFLICT (user_id, surl) DO NOTHING
      RETURNING surl
    `, [user.id, surl]);

    return res.json({ ok: true, bookmarked: ins.rowCount > 0, surl });
  } catch (e) {
    logLine(`BOOKMARKS TOGGLE error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to update bookmark" });
  }
});

module.exports = router;
