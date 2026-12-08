#!/usr/bin/env node

/**
 * YouTeraPlay - Node.js + PostgreSQL Backend
 * - Checks `videos` table for active (<12h) streaming URLs by `surl` before hitting TeraBox
 * - Stores unique `surl` + direct `thumbnail_url` in `thumbnails` table for /trending
 * - Signs .ts chunks with HMAC-SHA256 for Cloudflare Edge Worker (12h expiry)
 */

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const path = require("path");
const { Pool } = require("pg");

// ============================================================
// CONFIG
// ============================================================

const HOST = process.env.HOST || "0.0.0.0";
const PORT = parseInt(process.env.PORT || "8080", 10);
const DATABASE_URL = (process.env.DATABASE_URL || "postgresql://localhost:5432/youteraplay").trim();
const COOKIE_RAW = process.env.TERABOX_COOKIE || "";
const PUBLIC_BASE = (process.env.PUBLIC_BASE || "").replace(/\/+$/, "");

const CF_WORKER_PROXY = (
  process.env.CF_WORKER_PROXY || "https://youteraplay.alub76177.workers.dev/?url="
).trim();

const PLAYLIST_TTL = parseInt(process.env.PLAYLIST_TTL || "43200", 10); // 12 hours
const SIGN_SECRET = process.env.SIGN_SECRET || "youteraplay_secret_key_2026";

const APP_ID = "250528";
const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const UA_MOBILE =
  "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";

const HLS_QUALITIES = ["M3U8_AUTO_1080", "M3U8_AUTO_720", "M3U8_AUTO_480", "M3U8_AUTO_360"];

const SHARE_LIST_BASES = [
  "https://www.terabox.app",
  "https://dm.terabox.app",
  "https://www.terabox.com",
  "https://dm.1024tera.com"
];

const ALLOWED_DOMAINS = [
  "terabox.com",
  "terabox.app",
  "1024terabox.com",
  "1024tera.com",
  "4funbox.com",
  "mirrobox.com",
  "nephobox.com",
  "momerybox.com",
  "tibibox.com",
  "freeterabox.com",
  "teraboxlink.com"
];

const pool = new Pool({ connectionString: DATABASE_URL });

function logLine(msg) {
  const t = new Date().toTimeString().split(" ")[0];
  console.log(`[${t}] ${msg}`);
}

function cookieHeader() {
  let c = COOKIE_RAW.replace(/[\r\n]+/g, " ").trim();
  if (c.toLowerCase().startsWith("cookie:")) c = c.slice(7).trim();
  return c.replace(/^"|"$/g, "").trim();
}

// ============================================================
// DATABASE INIT
// ============================================================

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS thumbnails (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      share_url TEXT NOT NULL,
      title TEXT NOT NULL,
      thumbnail_url TEXT DEFAULT '',
      size_mb NUMERIC(10, 2) DEFAULT 0,
      duration_s INTEGER DEFAULT 0,
      views INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS videos (
      id SERIAL PRIMARY KEY,
      surl TEXT UNIQUE NOT NULL,
      token TEXT UNIQUE NOT NULL,
      url_1080 TEXT DEFAULT '',
      url_720 TEXT DEFAULT '',
      url_480 TEXT DEFAULT '',
      url_360 TEXT DEFAULT '',
      default_quality TEXT NOT NULL,
      playlist_text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_surl_exp ON videos (surl, expires_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_videos_token ON videos (token);`);
}

// ============================================================
// HELPERS & HMAC WORKER SIGNING
// ============================================================

function signWorkerUrl(rawUrl, expTs) {
  if (!rawUrl) return "";
  if (!CF_WORKER_PROXY) return rawUrl;
  const sig = crypto
    .createHmac("sha256", SIGN_SECRET)
    .update(`${rawUrl}|${expTs}`)
    .digest("hex");
  return `${CF_WORKER_PROXY}${encodeURIComponent(rawUrl)}&exp=${expTs}&sig=${sig}`;
}

function surlOf(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split("/").filter(Boolean);
    const idx = segs.indexOf("s");
    if (idx !== -1 && idx + 1 < segs.length) return segs[idx + 1].trim();
    return u.searchParams.get("surl") || null;
  } catch {
    return null;
  }
}

function validShareUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_DOMAINS.some((d) => host === d || host.endsWith("." + d));
  } catch {
    return false;
  }
}

function normalizeToken(token) {
  const t = (token || "").trim();
  return t.endsWith(".m3u8") ? t.slice(0, -5) : t;
}

function extractThumbnail(fileObj) {
  if (!fileObj || typeof fileObj !== "object") return "";
  if (fileObj.thumbs && typeof fileObj.thumbs === "object") {
    for (const k of ["url3", "url2", "url1", "icon"]) {
      const u = fileObj.thumbs[k];
      if (typeof u === "string" && u.startsWith("http")) return u;
    }
  }
  for (const k of ["thumb", "thumbnail", "pic"]) {
    const u = fileObj[k];
    if (typeof u === "string" && u.startsWith("http")) return u;
  }
  return "";
}

function baseUrlOf(req) {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  const host = req.get("x-forwarded-host") || req.get("host") || `localhost:${PORT}`;
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  return `${proto}://${host}`;
}

// ============================================================
// TERABOX HTTP & RESOLVER
// ============================================================

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function sharePageDomain(shareUrl, cookie) {
  let url = shareUrl.trim();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await fetchWithTimeout(
        url,
        {
          headers: { "User-Agent": UA_MOBILE, Cookie: cookie },
          redirect: "manual"
        },
        12000
      );
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get("location");
        if (!loc) return null;
        url = loc.startsWith("http") ? loc : new URL(loc, url).href;
        continue;
      }
      if (r.status === 200) return new URL(url).host;
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

async function getJson(url, cookie, ua = UA_MOBILE) {
  try {
    const r = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": ua,
          Cookie: cookie,
          Accept: "application/json, text/plain, */*"
        }
      },
      12000
    );
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function getTextWithFinalUrl(url, cookie, referer) {
  try {
    const r = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": UA_DESKTOP,
          Cookie: cookie,
          Referer: referer
        },
        redirect: "follow"
      },
      25000
    );
    if (r.status !== 200) return { text: null, finalUrl: null };
    return { text: await r.text(), finalUrl: r.url || url };
  } catch {
    return { text: null, finalUrl: null };
  }
}

function pickFile(items, nameFilter = null, fsId = null) {
  const files = (items || []).filter(
    (o) => o && typeof o === "object" && String(o.isdir || "0") !== "1"
  );
  if (fsId) {
    return files.find((o) => String(o.fs_id) === String(fsId)) || null;
  }
  let filtered = files;
  if (nameFilter) {
    const nf = nameFilter.toLowerCase();
    const matches = files.filter((o) =>
      String(o.server_filename || "").toLowerCase().includes(nf)
    );
    if (matches.length) filtered = matches;
  }

  let bestV = null;
  let bestVSize = -1;
  let best = null;
  let bestSize = -1;

  for (const o of filtered) {
    const size = Number(o.size || 0);
    if (size > bestSize) {
      bestSize = size;
      best = o;
    }
    if (String(o.category) === "1" && size > bestVSize) {
      bestVSize = size;
      bestV = o;
    }
  }
  return bestV || best;
}

async function shareListOnce(base, surlVariant, shareid, uk, dirPath, cookie) {
  const url =
    `${base}/share/list?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&shorturl=${encodeURIComponent(surlVariant)}` +
    `&shareid=${encodeURIComponent(shareid)}` +
    `&uk=${encodeURIComponent(uk)}` +
    `&dir=${encodeURIComponent(dirPath)}&origin=dlna`;
  const lst = await getJson(url, cookie, UA_DESKTOP);
  return lst && lst.errno === 0 ? lst.list || [] : null;
}

async function listFolderFiles(shareid, uk, surl, dirPath, cookie, depth = 0, maxDepth = 3) {
  const variants = [...new Set([surl.slice(1), surl].filter(Boolean))];
  for (const base of SHARE_LIST_BASES) {
    for (const sv of variants) {
      const items = await shareListOnce(base, sv, shareid, uk, dirPath, cookie);
      if (items && items.length) {
        const files = items.filter((o) => o && String(o.isdir || "0") !== "1");
        const folders = items.filter((o) => o && String(o.isdir) === "1");
        if (!files.length && folders.length && depth < maxDepth) {
          const inner = await listFolderFiles(
            shareid,
            uk,
            surl,
            String(folders[0].path || ""),
            cookie,
            depth + 1,
            maxDepth
          );
          if (inner) return inner;
        }
        return items;
      }
      await new Promise((res) => setTimeout(res, 200));
    }
  }
  return null;
}

async function resolveShare(shareUrl, cookie, nameFilter = null, fsId = null, pwd = null) {
  const surl = surlOf(shareUrl);
  if (!surl) return { data: null, err: "Share URL se surl nahi nikla" };

  const parsed = new URL(shareUrl);
  let pass = pwd || parsed.searchParams.get("pwd");
  if (!pass && parsed.hash) {
    const m = parsed.hash.match(/pwd=([^&\s]+)/);
    if (m) pass = m[1];
  }

  if (pass) {
    const vUrl =
      `https://www.terabox.com/share/verify?app_id=${APP_ID}&web=1&channel=dubox&clienttype=web` +
      `&surl=${encodeURIComponent(surl)}&pwd=${encodeURIComponent(pass)}`;
    const v = await getJson(vUrl, cookie, UA_DESKTOP);
    if (!v || v.errno !== 0 || !v.randsk) {
      return { data: null, err: "Share password verify nahi hua" };
    }
    cookie = (cookie ? cookie + "; " : "") + "BDCLND=" + v.randsk;
  }

  const domain = await sharePageDomain(shareUrl, cookie);
  logLine(`final domain: ${domain}`);

  const bases = [
    ...new Set(
      [
        domain ? `https://${domain}` : null,
        "https://www.terabox.app",
        "https://dm.terabox.app",
        "https://www.terabox.com",
        "https://dm.1024tera.com"
      ].filter(Boolean)
    )
  ];

  let lastErr = "shorturlinfo fail";

  for (const base of bases) {
    const infoUrl =
      `${base}/api/shorturlinfo?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&shorturl=${encodeURIComponent(surl)}&root=1&jsToken=`;
    const info = await getJson(infoUrl, cookie, UA_DESKTOP);
    if (!info) continue;

    if (info.errno !== 0) {
      lastErr = `shorturlinfo errno=${info.errno} — share invalid ya cookie/IP risk-flagged hai`;
      continue;
    }

    const shareid = String(info.shareid || "");
    const uk = String(info.uk || "");
    if (!shareid || !uk) continue;

    if (info.randsk && !cookie.includes("BDCLND=")) {
      cookie = cookie.replace(/;+\s*$/, "") + "; BDCLND=" + String(info.randsk);
    }

    let picked = pickFile(info.list, nameFilter, fsId);
    let srcList = info.list;

    if (!picked) {
      const folders = (info.list || []).filter((o) => o && String(o.isdir) === "1");
      if (folders.length) {
        const inner = await listFolderFiles(
          shareid,
          uk,
          surl,
          String(folders[0].path || ""),
          cookie
        );
        if (inner) {
          picked = pickFile(inner, nameFilter, fsId);
          if (picked) srcList = inner;
        }
      }
    }

    if (!picked) {
      return { data: null, err: "Share me koi file nahi mili" };
    }

    return {
      data: {
        domain: domain || new URL(base).host,
        shareid,
        uk,
        sign: info.sign,
        timestamp: info.timestamp,
        picked,
        list: srcList || []
      },
      err: null
    };
  }

  return { data: null, err: lastErr };
}

// ============================================================
// STREAMING URL & PLAYLIST REWRITER
// ============================================================

function streamingUrl(domain, quality, shareid, uk, sign, ts, fsId) {
  const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
  let u =
    `https://${domain}/share/streaming?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&uk=${encodeURIComponent(uk)}&shareid=${encodeURIComponent(shareid)}` +
    `&fid=${encodeURIComponent(fsId)}&type=${quality}` +
    `&esl=1&isplayer=1&ehps=1&jsToken=&dp-logid=${dp}`;
  if (sign) u += "&sign=" + encodeURIComponent(sign);
  if (ts) u += "&timestamp=" + encodeURIComponent(ts);
  return u;
}

function rewriteM3u8ViaWorker(text, effectiveM3u8Url, expTs) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const s = line.trim();
      if (!s) return line;
      if (s.startsWith("#")) {
        if (s.includes('URI="')) {
          const start = s.indexOf('URI="') + 5;
          const end = s.indexOf('"', start);
          const absUri = new URL(s.slice(start, end), effectiveM3u8Url).href;
          return s.slice(0, start) + signWorkerUrl(absUri, expTs) + s.slice(end);
        }
        return line;
      }
      const absUrl = new URL(s, effectiveM3u8Url).href;
      return signWorkerUrl(absUrl, expTs);
    })
    .join("\n");
}

function isFullPlaylist(text) {
  if (!text || !text.startsWith("#EXTM3U")) return false;
  let dur = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF:")) {
      const val = parseFloat(line.slice(8).split(",")[0].trim());
      if (!Number.isNaN(val)) dur += val;
    }
  }
  return dur > 35;
}

function playlistMeta(text) {
  const lines = text.split(/\r?\n/);
  const segs = lines.filter((l) => l.trim() && !l.startsWith("#")).length;
  let dur = 0;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      const val = parseFloat(line.slice(8).split(",")[0].trim());
      if (!Number.isNaN(val)) dur += val;
    }
  }
  return { segments: segs, duration: Math.round(dur) };
}

async function fetchPlaylist(r, surl, cookie, expTs, qPref = null, domains = null) {
  let order = ["M3U8_AUTO_480", "M3U8_AUTO_360", "M3U8_AUTO_720", "M3U8_AUTO_1080"];
  if (qPref) {
    const q = `M3U8_AUTO_${qPref}`;
    if (HLS_QUALITIES.includes(q)) {
      order = [q, ...HLS_QUALITIES.filter((x) => x !== q)];
    }
  }

  for (const dom of domains || [r.domain]) {
    const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
    for (const quality of order) {
      const url = streamingUrl(
        dom,
        quality,
        r.shareid,
        r.uk,
        r.sign,
        r.timestamp,
        r.picked.fs_id
      );
      const { text, finalUrl } = await getTextWithFinalUrl(url, cookie, referer);
      if (text && isFullPlaylist(text)) {
        const workerBody = rewriteM3u8ViaWorker(text, finalUrl || url, expTs);
        const { segments, duration } = playlistMeta(workerBody);
        logLine(`HLS ${quality} @${dom}: ${segments} segments, ${duration}s (CF Worker 12h)`);
        return { quality, text: workerBody, err: null };
      }
      await new Promise((res) => setTimeout(res, 200));
    }
  }

  return {
    quality: null,
    text: null,
    err: "Koi bhi quality/domain ka full playlist nahi mila."
  };
}

// ============================================================
// EXPRESS APP & ROUTES
// ============================================================

const app = express();
app.use(cors());
app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true, limit: "16kb" }));

app.use("/static", express.static(path.join(__dirname, "static")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "static", "index.html"));
});

app.get(["/trending", "/trending/"], (req, res) => {
  res.sendFile(path.join(__dirname, "static", "trending.html"));
});

app.get("/health", async (req, res) => {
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

// Trending Videos API (Reads from `thumbnails` + joins active 12h `videos`)
app.get("/api/trending", async (req, res) => {
  try {
    const base = baseUrlOf(req);
    const { rows } = await pool.query(`
      SELECT t.surl, t.share_url, t.title, t.thumbnail_url, t.size_mb,
             t.duration_s, t.views, t.created_at,
             v.token AS active_token, v.default_quality,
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
        cached_12h: hasActive,
        play_url: hasActive ? `${base}/fast_stream?token=${r.active_token}.m3u8` : "",
        quality: r.default_quality || "M3U8_AUTO_480",
        expires_in_seconds: Math.max(0, r.rem_seconds || 0)
      };
    });

    res.json({ ok: true, count: videos.length, videos });
  } catch (e) {
    logLine(`TRENDING error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to load trending videos" });
  }
});

// File List (/files)
app.get("/files", async (req, res) => {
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

// Create or Reuse Active 12h Streaming URL (/create)
async function handleCreate(req, res) {
  const p = req.method === "POST" ? req.body || {} : req.query || {};
  const url = (p.url || "").trim();
  const pwd = (p.pwd || "").trim();
  const nameFilter = (p.file || "").trim() || null;
  const fsId = (p.fs_id || "").trim() || null;
  const qPref = (p.q || "").trim() || null;

  if (!url || !validShareUrl(url)) {
    return res.status(400).json({ ok: false, error: "Invalid TeraBox share URL" });
  }
  const surl = surlOf(url);
  if (!surl) {
    return res.status(400).json({ ok: false, error: "Invalid share URL" });
  }
  if (qPref && !["1080", "720", "480", "360"].includes(qPref)) {
    return res.status(400).json({ ok: false, error: "Supported quality: 1080, 720, 480, 360" });
  }

  const base = baseUrlOf(req);

  try {
    // 1. Check `videos` table: if `surl` already has a valid (<12h) streaming URL, reuse it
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
      await pool.query("UPDATE thumbnails SET views = views + 1 WHERE surl = $1", [surl]);

      const playUrl = `${base}/fast_stream?token=${existing.token}.m3u8`;
      const rem = Math.max(0, existing.rem_seconds || 0);
      logLine(`PG HIT (reused 12h URL): surl=${surl} | rem=${rem}s`);

      return res.json({
        ok: true,
        reused: true,
        surl,
        play_url: playUrl,
        token: `${existing.token}.m3u8`,
        file: existing.title || surl,
        size_mb: Number(existing.size_mb || 0),
        quality: existing.default_quality,
        qualities: {
          "1080": existing.url_1080,
          "720": existing.url_720,
          "480": existing.url_480,
          "360": existing.url_360
        },
        duration_s: existing.duration_s || 0,
        thumbnail_url: existing.thumbnail_url || "",
        expires_in_seconds: rem,
        resolve_seconds: 0.0
      });
    }

    // 2. Otherwise resolve fresh from TeraBox
    const cookie = cookieHeader();
    if (!cookie) {
      return res.status(400).json({ ok: false, error: "TERABOX_COOKIE missing" });
    }

    const t0 = Date.now();
    const expTs = Math.floor(t0 / 1000) + PLAYLIST_TTL;

    const { data, err } = await resolveShare(url, cookie, nameFilter, fsId, pwd);
    if (!data) return res.status(400).json({ ok: false, error: err });

    const doms = [
      ...new Set([data.domain, "dm.terabox.app", "dm.1024tera.com"].filter(Boolean))
    ].sort((a, b) => (a.startsWith("dm.") ? 0 : 1) - (b.startsWith("dm.") ? 0 : 1));

    const pl = await fetchPlaylist(data, surl, cookie, expTs, qPref, doms);
    if (!pl.quality) return res.status(400).json({ ok: false, error: pl.err });

    const { segments, duration } = playlistMeta(pl.text);
    const token = crypto.randomBytes(24).toString("base64url");
    const playUrl = `${base}/fast_stream?token=${token}.m3u8`;

    const fileName = String(data.picked.server_filename || "video");
    const sizeMb = Math.round((Number(data.picked.size || 0) / 1048576) * 100) / 100;
    const rawThumb = extractThumbnail(data.picked);

    const qUrls = { "1080": "", "720": "", "480": "", "360": "" };
    const qNum = pl.quality.replace("M3U8_AUTO_", "");
    if (qNum in qUrls) qUrls[qNum] = playUrl;

    // Save to `thumbnails` table (unique surl, never duplicate)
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
      [surl, url, fileName, rawThumb, sizeMb, duration]
    );

    // Save to `videos` table with 12-hour expiry
    await pool.query(
      `
      INSERT INTO videos (
        surl, token, url_1080, url_720, url_480, url_360,
        default_quality, playlist_text, created_at, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW() + ($9 || ' seconds')::INTERVAL)
      ON CONFLICT (surl) DO UPDATE SET
        token = EXCLUDED.token,
        url_1080 = EXCLUDED.url_1080,
        url_720 = EXCLUDED.url_720,
        url_480 = EXCLUDED.url_480,
        url_360 = EXCLUDED.url_360,
        default_quality = EXCLUDED.default_quality,
        playlist_text = EXCLUDED.playlist_text,
        created_at = NOW(),
        expires_at = EXCLUDED.expires_at
      `,
      [
        surl,
        token,
        qUrls["1080"],
        qUrls["720"],
        qUrls["480"],
        qUrls["360"],
        pl.quality,
        pl.text,
        String(PLAYLIST_TTL)
      ]
    );

    const elapsed = Math.round(((Date.now() - t0) / 1000) * 10) / 10;
    logLine(
      `CREATE NEW (saved in thumbnails + 12h videos): surl=${surl} file=${fileName.slice(0, 40)} time=${elapsed}s`
    );

    res.json({
      ok: true,
      reused: false,
      surl,
      play_url: playUrl,
      token: `${token}.m3u8`,
      file: fileName,
      size_mb: sizeMb,
      quality: pl.quality,
      qualities: qUrls,
      segments,
      duration_s: duration,
      thumbnail_url: rawThumb,
      expires_in_seconds: PLAYLIST_TTL,
      resolve_seconds: elapsed
    });
  } catch (e) {
    logLine(`CREATE error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  }
}

app.get("/create", handleCreate);
app.post("/create", handleCreate);

// Serve M3U8 Playlist (/fast_stream)
app.all("/fast_stream", async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).end();
  }
  const rawToken = normalizeToken(req.query.token);
  if (!rawToken) {
    return res.status(403).json({ ok: false, error: "Missing token" });
  }

  try {
    const { rows } = await pool.query(
      "SELECT playlist_text FROM videos WHERE token = $1 AND expires_at > NOW()",
      [rawToken]
    );

    if (!rows.length) {
      return res.status(403).json({
        ok: false,
        error: "Invalid or expired token (12h limit). Create a new link."
      });
    }

    const text = rows[0].playlist_text;
    res.set("Content-Type", "application/vnd.apple.mpegurl");
    res.set("Content-Length", String(Buffer.byteLength(text, "utf8")));
    if (req.method === "HEAD") return res.status(200).end();

    logLine(`fast_stream served: ${Math.floor(text.length / 1024)} KB (PG 12h cache)`);
    return res.send(text);
  } catch (e) {
    logLine(`fast_stream error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});

// ============================================================
// AUTO-CLEANUP EXPIRED VIDEOS EVERY 10 MINUTES
// ============================================================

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

// ============================================================
// START SERVER
// ============================================================

initDb()
  .then(() => {
    app.listen(PORT, HOST, () => {
      logLine(`YouTeraPlay Node.js running on http://${HOST}:${PORT} (PostgreSQL + 12h Reuse)`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize PostgreSQL:", err.message);
    process.exit(1);
  });
