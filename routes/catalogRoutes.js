const express = require("express");
const { pool } = require("../db/pool");
const { cookieHeader } = require("../config/env");
const { logLine, validShareUrl, baseUrlOf } = require("../utils/helpers");
const { resolveShare } = require("../services/terabox");
const { getQuotaState } = require("../services/quotaService");

const router = express.Router();

router.get("/api/public", async (req, res) => {
  try {
    const base = baseUrlOf(req);
    const { rows } = await pool.query(`
      SELECT t.surl, t.share_url, t.title, t.thumbnail_url, t.size_mb,
             t.duration_s, t.views, t.created_at, t.last_viewed_at,
             v.token AS active_token, v.default_quality,
             v.url_1080, v.url_720, v.url_480, v.url_360,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM thumbnails t
      LEFT JOIN videos v ON t.surl = v.surl AND v.expires_at > NOW()
      ORDER BY t.views DESC, t.created_at DESC
      LIMIT 60
    `);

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
        created_at: r.created_at || null,
        last_viewed_at: r.last_viewed_at || r.created_at || null,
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
    logLine(`PUBLIC error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to load public videos" });
  }
});

router.get("/files", async (req, res) => {
  const quota = await getQuotaState(req);
  if (quota.exceeded) {
    return res.status(429).json({
      ok: false,
      code: "QUOTA_EXCEEDED",
      role: quota.role,
      used: quota.used,
      limit: quota.limit,
      reset_in_seconds: quota.reset_in_seconds,
      error: quota.role === "guest"
        ? "Guest limit reached. Please login for unlimited access."
        : "Too many requests, please try again later."
    });
  }
  const url = (req.query.url || "").trim();
  if (!url || !validShareUrl(url)) {
    return res.status(400).json({ ok: false, error: "Invalid TeraBox URL" });
  }
  const { data, err } = await resolveShare(url, cookieHeader());
  if (!data) return res.status(400).json({ ok: false, error: err });

  const files = (data.list || [])
    .filter((o) => o && typeof o === "object" && String(o.isdir || "0") !== "1")
    .map((o) => ({
      name: String(o.server_filename || ""),
      fs_id: String(o.fs_id || ""),
      size_mb: Math.round((Number(o.size || 0) / 1048576) * 10) / 10,
      video: String(o.category) === "1"
    }))
    .sort((a, b) => b.size_mb - a.size_mb);

  res.json({
    ok: true,
    domain: data.domain,
    count: files.length,
    default_pick: String(data.picked.server_filename || ""),
    files
  });
});

module.exports = router;
