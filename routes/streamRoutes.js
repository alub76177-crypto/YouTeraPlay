const { getUserEntitlementsById, decodeBearerUser } = require("../services/quotaService");
const express = require("express");
const { pool } = require("../db/pool");
const { cookieHeader, PLAYLIST_TTL } = require("../config/env");
const {
  logLine,
  surlOf,
  validShareUrl,
  normalizeToken,
  extractThumbnail,
  baseUrlOf,
  signWorkerUrl
} = require("../utils/helpers");
const { resolveShare, resolveDlink } = require("../services/terabox");
const { getQuotaState, recordSuccessfulPlay } = require("../services/quotaService");
const ads = require("../services/adService");
const { rebase } = require("../utils/helpers");
const { fetchAllPlaylists } = require("../services/streamResolver");

const router = express.Router();

async function handleCreateInner(req, res, ctx) {
  const p = req.method === "POST" ? req.body || {} : req.query || {};
  const url = (p.url || "").trim();
  const pwd = (p.pwd || "").trim();
  const nameFilter = (p.file || "").trim() || null;
  const fsId = (p.fs_id || "").trim() || null;
  const qPref = (p.q || "").trim() || null;
  const adPass = String(p.ad_pass || "").trim();

  if (!url || !validShareUrl(url)) {
    logLine(`[ERROR] Invalid URL rejected: ${url || "(empty)"}`);
    return res.status(400).json({ ok: false, error: "Invalid TeraBox share URL" });
  }
  const surl = surlOf(url);
  if (!surl) {
    return res.status(400).json({ ok: false, error: "Invalid share URL" });
  }
  if (qPref && !["1080", "720", "480", "360"].includes(qPref)) {
    return res.status(400).json({ ok: false, error: "Supported quality: 1080, 720, 480, 360" });
  }

  const quota = await getQuotaState(req);
  if (quota.exceeded && ads.config.enabled) {
    // Limit ke baad har video se pehle ek ad zaroori (ad_pass = 1 play)
    const passNonce = await ads.consumePass(req, adPass);
    if (!passNonce) {
      return res.status(402).json({
        ok: false,
        code: "AD_REQUIRED",
        role: quota.role,
        used: quota.used,
        limit: quota.limit,
        ad_min_seconds: ads.config.minSeconds,
        error: "Limit khatam. Video chalane ke liye ek ad dekhna hoga."
      });
    }
    ctx.passId = passNonce;
  } else if (quota.exceeded) {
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

  const base = baseUrlOf(req);

  try {
    // 1. Check active (<12h) cache in `videos` table
    const existingRes = await pool.query(
      `
      SELECT v.*, t.title, t.size_mb, t.duration_s, t.thumbnail_url,
             EXTRACT(EPOCH FROM (v.expires_at - NOW()))::INT AS rem_seconds
      FROM videos v
      LEFT JOIN thumbnails t ON v.surl = t.surl
      WHERE v.surl = $1 AND v.expires_at > NOW()
      `,
      [surl]
    );

    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      // DB mein purane tunnel URL ho sakte hain -> current base par badlo
      for (const k of ["url_1080", "url_720", "url_480", "url_360"]) existing[k] = rebase(existing[k], base);
      await pool.query("UPDATE thumbnails SET views = views + 1, last_viewed_at = NOW() WHERE surl = $1", [surl]);

      const rem = Math.max(0, existing.rem_seconds || 0);
      const expTs = Math.floor(Date.now() / 1000) + rem;
      const playUrl =
        (qPref && existing[`url_${qPref}`]) || `${base}/fast_stream?token=${existing.token}.m3u8`;
      const downloadUrl = existing.dlink ? signWorkerUrl(existing.dlink, expTs) : "";

      logLine(`[CACHED URL] surl=${surl} | file="${existing.title || surl}" | rem=${rem}s`);

      const _uCached = decodeBearerUser(req);
      const _entCached = await getUserEntitlementsById(_uCached && _uCached.id);
      const _allowHdCached = Boolean(_entCached.hdUnlocked);
      const _safePlayCached = !_allowHdCached && (existing.default_quality === "M3U8_AUTO_1080" || existing.default_quality === "M3U8_AUTO_720")
        ? (existing.url_480 || existing.url_360 || "")
        : playUrl;
      if (!_safePlayCached) {
        return res.status(403).json({ ok: false, code: "HD_ONLY", error: "Is video ka SD version available nahi hai." });
      }
      await recordSuccessfulPlay(req, surl).catch(() => {});
      return res.json({
        ok: true,
        reused: true,
        tier: _entCached.tier,
        hd_unlocked: _allowHdCached,
        downloads_unlocked: Boolean(_entCached.downloadsUnlocked),
        surl,
        play_url: playUrl,
        token: `${existing.token}.m3u8`,
        file: existing.title || surl,
        size_mb: Number(existing.size_mb || 0),
        quality: qPref && existing[`url_${qPref}`] ? `M3U8_AUTO_${qPref}` : existing.default_quality,
        play_url: _safePlayCached,
        qualities: {
          "1080": _allowHdCached ? existing.url_1080 : "",
          "720": _allowHdCached ? existing.url_720 : "",
          "480": existing.url_480,
          "360": existing.url_360
        },
        dlink: _entCached.downloadsUnlocked ? (existing.dlink || "") : "",
        download_url: _entCached.downloadsUnlocked ? downloadUrl : "",
        duration_s: existing.duration_s || 0,
        thumbnail_url: existing.thumbnail_url || "",
        expires_in_seconds: rem,
        resolve_seconds: 0.0
      });
    }

    // 2. Resolve fresh from TeraBox (All qualities + dlink)
    const cookie = cookieHeader();
    if (!cookie) {
      logLine(`[ERROR] TERABOX_COOKIE missing for surl=${surl}`);
      return res.status(400).json({ ok: false, error: "TERABOX_COOKIE missing" });
    }

    const t0 = Date.now();
    const expTs = Math.floor(t0 / 1000) + PLAYLIST_TTL;

    const { data, err } = await resolveShare(url, cookie, nameFilter, fsId, pwd);
    if (!data) {
      logLine(`[ERROR] Resolve failed | surl=${surl} | reason=${err}`);
      return res.status(400).json({ ok: false, error: err });
    }

    const doms = [
      ...new Set([data.domain, "dm.terabox.app", "dm.1024tera.com"].filter(Boolean))
    ].sort((a, b) => (a.startsWith("dm.") ? 0 : 1) - (b.startsWith("dm.") ? 0 : 1));

    const [pl, rawDlink] = await Promise.all([
      fetchAllPlaylists(data, surl, cookie, expTs, qPref, doms),
      resolveDlink(data, surl, cookie)
    ]);

    if (!pl.ok) {
      logLine(`[ERROR] Playlist failed | surl=${surl} | file="${data.picked?.server_filename || ""}" | reason=${pl.err}`);
      return res.status(400).json({ ok: false, error: pl.err });
    }

    const playUrl = `${base}/fast_stream?token=${pl.defaultToken}.m3u8`;
    const fileName = String(data.picked.server_filename || "video");
    const sizeMb = Math.round((Number(data.picked.size || 0) / 1048576) * 100) / 100;
    const rawThumb = extractThumbnail(data.picked);

    const qUrls = { "1080": "", "720": "", "480": "", "360": "" };
    const playlistsMap = {};

    for (const qNum of ["1080", "720", "480", "360"]) {
      if (pl.validMap[qNum]) {
        const item = pl.validMap[qNum];
        qUrls[qNum] = `${base}/fast_stream?token=${item.token}.m3u8`;
        playlistsMap[item.token] = item.text;
      }
    }

    const downloadUrl = rawDlink ? signWorkerUrl(rawDlink, expTs) : "";

    // Save to `thumbnails` table
    await pool.query(
      `
      INSERT INTO thumbnails (surl, share_url, title, thumbnail_url, size_mb, duration_s, views)
      VALUES ($1, $2, $3, $4, $5, $6, 1)
      ON CONFLICT (surl) DO UPDATE SET
        views = thumbnails.views + 1,
        thumbnail_url = CASE
          WHEN EXCLUDED.thumbnail_url <> '' THEN EXCLUDED.thumbnail_url
          ELSE thumbnails.thumbnail_url
        END
      `,
      [surl, url, fileName, rawThumb, sizeMb, pl.duration]
    );

    // Save to `videos` table (all qualities + dlink + 12h expiry)
    await pool.query(
      `
      INSERT INTO videos (
        surl, token, url_1080, url_720, url_480, url_360, dlink,
        default_quality, playlist_text, playlists_map, created_at, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW(), NOW() + ($11 || ' seconds')::INTERVAL)
      ON CONFLICT (surl) DO UPDATE SET
        token = EXCLUDED.token,
        url_1080 = EXCLUDED.url_1080,
        url_720 = EXCLUDED.url_720,
        url_480 = EXCLUDED.url_480,
        url_360 = EXCLUDED.url_360,
        dlink = EXCLUDED.dlink,
        default_quality = EXCLUDED.default_quality,
        playlist_text = EXCLUDED.playlist_text,
        playlists_map = EXCLUDED.playlists_map,
        created_at = NOW(),
        expires_at = EXCLUDED.expires_at
      `,
      [
        surl,
        pl.defaultToken,
        qUrls["1080"],
        qUrls["720"],
        qUrls["480"],
        qUrls["360"],
        rawDlink || "",
        pl.defaultQuality,
        pl.defaultText,
        JSON.stringify(playlistsMap),
        String(PLAYLIST_TTL)
      ]
    );

    const elapsed = Math.round(((Date.now() - t0) / 1000) * 10) / 10;
    const foundQs = Object.keys(pl.validMap).join(",");
    logLine(`[NEW URL] surl=${surl} | file="${fileName}" | qualities=[${foundQs}] | dlink=${Boolean(rawDlink)} | time=${elapsed}s`);

    const _uFresh = decodeBearerUser(req);
    const _entFresh = await getUserEntitlementsById(_uFresh && _uFresh.id);
    const _allowHdFresh = Boolean(_entFresh.hdUnlocked);
    const _safeQUrls = {
      "1080": _allowHdFresh ? qUrls["1080"] : "",
      "720": _allowHdFresh ? qUrls["720"] : "",
      "480": qUrls["480"],
      "360": qUrls["360"]
    };
    const _safePlayFresh = !_allowHdFresh && (pl.defaultQuality === "M3U8_AUTO_1080" || pl.defaultQuality === "M3U8_AUTO_720")
      ? (qUrls["480"] || qUrls["360"] || "")
      : playUrl;
    if (!_safePlayFresh) {
      return res.status(403).json({ ok: false, code: "HD_ONLY", error: "Is video ka SD version available nahi hai." });
    }
    await recordSuccessfulPlay(req, surl).catch(() => {});
    res.json({
      ok: true,
      reused: false,
      tier: _entFresh.tier,
      hd_unlocked: _allowHdFresh,
      downloads_unlocked: Boolean(_entFresh.downloadsUnlocked),
      surl,
      play_url: _safePlayFresh,
      token: `${pl.defaultToken}.m3u8`,
      file: fileName,
      size_mb: sizeMb,
      quality: !_allowHdFresh && (pl.defaultQuality === "M3U8_AUTO_1080" || pl.defaultQuality === "M3U8_AUTO_720") ? (qUrls["480"] ? "M3U8_AUTO_480" : "M3U8_AUTO_360") : pl.defaultQuality,
      qualities: _safeQUrls,
      dlink: _entFresh.downloadsUnlocked ? (rawDlink || "") : "",
      download_url: _entFresh.downloadsUnlocked ? downloadUrl : "",
      segments: pl.segments,
      duration_s: pl.duration,
      thumbnail_url: rawThumb,
      expires_in_seconds: PLAYLIST_TTL,
      resolve_seconds: elapsed
    });
  } catch (e) {
    logLine(`[ERROR] CREATE exception | surl=${surl} | ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  }
}

// Wrapper: agar ad_pass use hua par video resolve fail ho gaya to ad wapas mil jata hai
async function handleCreate(req, res) {
  const ctx = { passId: null };
  try {
    await handleCreateInner(req, res, ctx);
  } catch (e) {
    logLine(`[ERROR] CREATE wrapper | ${e.message}`);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  } finally {
    if (ctx.passId && res.statusCode >= 400) {
      await ads.refundPass(ctx.passId).catch(() => {});
    }
  }
}

router.get("/create", handleCreate);
router.post("/create", handleCreate);

// Direct Download endpoint (/download?surl=...)
router.get("/download", async (req, res) => {
  const surl = (req.query.surl || "").trim();
  if (!surl) return res.status(400).json({ ok: false, error: "Missing surl" });

  // Downloads sirf All-Access premium ke liye
  const _dlUser = decodeBearerUser(req);
  const _dlEnt = await getUserEntitlementsById(_dlUser && _dlUser.id);
  if (!_dlEnt.downloadsUnlocked) {
    return res.status(403).json({ ok: false, code: "PREMIUM_REQUIRED", error: "Download ke liye All-Access premium chahiye." });
  }

  try {
    const { rows } = await pool.query(
      `SELECT dlink, EXTRACT(EPOCH FROM (expires_at - NOW()))::INT AS rem
       FROM videos WHERE surl = $1 AND expires_at > NOW()`,
      [surl]
    );
    if (!rows.length || !rows[0].dlink) {
      logLine(`[ERROR] Download link missing/expired | surl=${surl}`);
      return res.status(404).json({ ok: false, error: "Active download link not found. Resolve video first." });
    }
    logLine(`[DOWNLOAD] Served dlink | surl=${surl}`);
    const expTs = Math.floor(Date.now() / 1000) + Math.max(60, rows[0].rem || 3600);
    try { const u = decodeBearerUser(req); if (u && surl) { await pool.query("INSERT INTO watch_history (user_id, surl, watched_at) VALUES ($1, $2, NOW()) ON CONFLICT (user_id, surl) DO UPDATE SET watched_at = NOW()", [u.id, surl]); } } catch (_) {}
    return res.json({
      ok: true,
      surl,
      dlink: rows[0].dlink,
      download_url: signWorkerUrl(rows[0].dlink, expTs)
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Serve M3U8 Playlist for ANY quality token (/fast_stream)
router.all("/fast_stream", async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).end();
  }
  const rawToken = normalizeToken(req.query.token);
  if (!rawToken) {
    return res.status(403).json({ ok: false, error: "Missing token" });
  }

  try {
    const { rows } = await pool.query(
      `SELECT v.surl, v.token, v.url_1080, v.url_720, v.url_480, v.url_360,
              v.playlist_text, v.playlists_map, t.title
       FROM videos v
       LEFT JOIN thumbnails t ON v.surl = t.surl
       WHERE v.expires_at > NOW() AND (v.token = $1 OR v.playlists_map ? $1)`,
      [rawToken]
    );

    if (!rows.length) {
      logLine(`[ERROR] Stream token invalid/expired | token=${rawToken.slice(0, 14)}...`);
      return res.status(403).json({
        ok: false,
        error: "Invalid or expired token (12h limit). Create a new link."
      });
    }

    const row = rows[0];
    const text =
      (row.playlists_map && row.playlists_map[rawToken]) || row.playlist_text;

    let qLabel = "auto";
    for (const q of ["1080", "720", "480", "360"]) {
      if (row[`url_${q}`] && row[`url_${q}`].includes(rawToken)) {
        qLabel = `${q}p`;
        break;
      }
    }

    res.set("Content-Type", "application/vnd.apple.mpegurl");
    res.set("Content-Length", String(Buffer.byteLength(text, "utf8")));
    if (req.method === "HEAD") return res.status(200).end();

    logLine(`[SERVED] surl=${row.surl} | q=${qLabel} | size=${Math.floor(text.length / 1024)}KB | file="${row.title || row.surl}"`);
    return res.send(text);
  } catch (e) {
    logLine(`[ERROR] fast_stream exception | ${e.message}`);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

module.exports = router;
