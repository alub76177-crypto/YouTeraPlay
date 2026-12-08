require("dotenv").config();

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

const HLS_QUALITIES = ["M3U8_AUTO_1080", "M3U8_AUTO_720", "M3U8_AUTO_480", "M3U8_AUTO_360"];

// Only fast working dm.terabox domains
const DM_DOMAINS = ["dm.terabox.app", "dm.1024tera.com"];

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

function cookieHeader() {
  let c = COOKIE_RAW.replace(/[\r\n]+/g, " ").trim();
  if (c.toLowerCase().startsWith("cookie:")) c = c.slice(7).trim();
  return c.replace(/^"|"$/g, "").trim();
}

module.exports = {
  HOST,
  PORT,
  DATABASE_URL,
  PUBLIC_BASE,
  CF_WORKER_PROXY,
  PLAYLIST_TTL,
  SIGN_SECRET,
  APP_ID,
  UA_DESKTOP,
  HLS_QUALITIES,
  DM_DOMAINS,
  ALLOWED_DOMAINS,
  cookieHeader
};
EOF

cat << 'EOF' > services/terabox.js
const { Agent, setGlobalDispatcher } = require("undici");
const { APP_ID, UA_DESKTOP, DM_DOMAINS } = require("../config/env");
const { logLine, surlOf } = require("../utils/helpers");

// Reuse TCP/TLS connections for fast subsequent requests
setGlobalDispatcher(
  new Agent({
    keepAliveTimeout: 30000,
    keepAliveMaxTimeout: 60000,
    connections: 20
  })
);

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function getJson(url, cookie, referer = null, timeoutMs = 6000) {
  try {
    const headers = {
      "User-Agent": UA_DESKTOP,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*"
    };
    if (referer) headers.Referer = referer;
    const r = await fetchWithTimeout(url, { headers }, timeoutMs);
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function postFormJson(url, formObj, cookie, referer = null, timeoutMs = 6000) {
  try {
    const headers = {
      "User-Agent": UA_DESKTOP,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest"
    };
    if (referer) {
      headers.Referer = referer;
      headers.Origin = new URL(referer).origin;
    }
    const body = new URLSearchParams(formObj).toString();
    const r = await fetchWithTimeout(url, { method: "POST", headers, body }, timeoutMs);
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
      15000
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

async function listFolderFiles(domain, shareid, uk, surl, dirPath, cookie, depth = 0, maxDepth = 3) {
  const variants = [...new Set([surl.slice(1), surl].filter(Boolean))];
  for (const sv of variants) {
    const url =
      `https://${domain}/share/list?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&shorturl=${encodeURIComponent(sv)}` +
      `&shareid=${encodeURIComponent(shareid)}` +
      `&uk=${encodeURIComponent(uk)}` +
      `&dir=${encodeURIComponent(dirPath)}&origin=dlna`;
    const lst = await getJson(url, cookie);
    const items = lst && lst.errno === 0 ? lst.list || [] : null;
    if (items && items.length) {
      const files = items.filter((o) => o && String(o.isdir || "0") !== "1");
      const folders = items.filter((o) => o && String(o.isdir) === "1");
      if (!files.length && folders.length && depth < maxDepth) {
        const inner = await listFolderFiles(
          domain,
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
  }
  return null;
}

async function queryShortUrlInfo(domain, surl, cookie) {
  const infoUrl =
    `https://${domain}/api/shorturlinfo?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&shorturl=${encodeURIComponent(surl)}&root=1&dlink=1&jsToken=`;
  const info = await getJson(infoUrl, cookie);
  if (!info || info.errno !== 0 || !info.shareid || !info.uk) {
    throw new Error(info ? `errno=${info.errno}` : "no_response");
  }
  return { domain, info };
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
      `https://${DM_DOMAINS[0]}/share/verify?app_id=${APP_ID}&web=1&channel=dubox&clienttype=web` +
      `&surl=${encodeURIComponent(surl)}&pwd=${encodeURIComponent(pass)}`;
    const v = await getJson(vUrl, cookie);
    if (!v || v.errno !== 0 || !v.randsk) {
      return { data: null, err: "Share password verify nahi hua" };
    }
    cookie = (cookie ? cookie + "; " : "") + "BDCLND=" + v.randsk;
  }

  // Race dm.terabox.app and dm.1024tera.com in parallel — fastest wins
  let winner;
  try {
    winner = await Promise.any(DM_DOMAINS.map((dom) => queryShortUrlInfo(dom, surl, cookie)));
  } catch (aggErr) {
    const firstMsg = aggErr?.errors?.[0]?.message || "shorturlinfo fail";
    return { data: null, err: `TeraBox error (${firstMsg}) — share invalid ya cookie expire hai` };
  }

  const { domain, info } = winner;
  const shareid = String(info.shareid);
  const uk = String(info.uk);

  if (info.randsk && !cookie.includes("BDCLND=")) {
    cookie = cookie.replace(/;+\s*$/, "") + "; BDCLND=" + String(info.randsk);
  }

  let picked = pickFile(info.list, nameFilter, fsId);
  let srcList = info.list;

  if (!picked) {
    const folders = (info.list || []).filter((o) => o && String(o.isdir) === "1");
    if (folders.length) {
      const inner = await listFolderFiles(
        domain,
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

  logLine(`resolved @${domain} | file=${String(picked.server_filename || "").slice(0, 35)}`);

  return {
    data: {
      domain,
      shareid,
      uk,
      sign: info.sign,
      timestamp: info.timestamp,
      cookie,
      picked,
      list: srcList || []
    },
    err: null
  };
}

async function fetchShareTokens(dom, surl, cookie) {
  try {
    const pageUrl = `https://${dom}/wap/share/filelist?surl=${encodeURIComponent(surl)}`;
    const r = await fetchWithTimeout(
      pageUrl,
      { headers: { "User-Agent": UA_DESKTOP, Cookie: cookie } },
      5000
    );
    if (r.status !== 200) return { jsToken: "", bdstoken: "" };
    const html = await r.text();
    const jsM =
      html.match(/fn%28%22([A-F0-9]{32,128})%22%29/i) ||
      html.match(/jsToken\s*=\s*["']([^"']+)["']/i);
    const bdsM = html.match(/["']bdstoken["']\s*:\s*["']([^"']+)["']/i);
    return {
      jsToken: jsM ? jsM[1] : "",
      bdstoken: bdsM ? bdsM[1] : ""
    };
  } catch {
    return { jsToken: "", bdstoken: "" };
  }
}

// Fast 3-Way Direct Download Link (dlink) Extractor on dm.terabox
async function resolveDlink(data, surl, cookie) {
  if (data.picked && typeof data.picked.dlink === "string" && data.picked.dlink.startsWith("http")) {
    return data.picked.dlink;
  }

  const dom = data.domain || DM_DOMAINS[0];
  const activeCookie = data.cookie || cookie;
  const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
  const fidStr = `[${data.picked.fs_id}]`;

  // Run filemetas?dlink=1 and share page token fetch in parallel
  const metaUrl =
    `https://${dom}/api/filemetas?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&dlink=1&fsids=${encodeURIComponent(fidStr)}`;

  const [metaRes, tokens] = await Promise.all([
    getJson(metaUrl, activeCookie, referer, 5000),
    fetchShareTokens(dom, surl, activeCookie)
  ]);

  if (metaRes && metaRes.errno === 0 && Array.isArray(metaRes.info) && metaRes.info[0]?.dlink) {
    return metaRes.info[0].dlink;
  }

  // Fallback: POST /share/download with jsToken
  const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
  let postUrl =
    `https://${dom}/share/download?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&jsToken=${encodeURIComponent(tokens.jsToken)}&dp-logid=${dp}`;
  if (tokens.bdstoken) postUrl += `&bdstoken=${encodeURIComponent(tokens.bdstoken)}`;

  const postRes = await postFormJson(
    postUrl,
    {
      encrypt: "0",
      product: "share",
      uk: String(data.uk),
      primaryid: String(data.shareid),
      fid_list: fidStr,
      sign: String(data.sign || ""),
      timestamp: String(data.timestamp || "")
    },
    activeCookie,
    referer,
    5000
  );

  if (postRes && postRes.errno === 0) {
    if (typeof postRes.dlink === "string" && postRes.dlink.startsWith("http")) return postRes.dlink;
    if (Array.isArray(postRes.list) && postRes.list[0] && typeof postRes.list[0].dlink === "string") {
      return postRes.list[0].dlink;
    }
  }

  return "";
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  resolveDlink
};
EOF

cat << 'EOF' > services/streamResolver.js
const crypto = require("crypto");
const { APP_ID, HLS_QUALITIES, DM_DOMAINS } = require("../config/env");
const { logLine, signWorkerUrl, isFullPlaylist, playlistMeta } = require("../utils/helpers");
const { getTextWithFinalUrl } = require("./terabox");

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

// Fetch ALL available qualities (1080, 720, 480, 360) in parallel on dm.terabox
async function fetchAllPlaylists(r, surl, cookie, expTs, qPref = null) {
  const activeCookie = r.cookie || cookie;
  const dom = r.domain || DM_DOMAINS[0];
  const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;

  const results = await Promise.all(
    HLS_QUALITIES.map(async (quality) => {
      const url = streamingUrl(
        dom,
        quality,
        r.shareid,
        r.uk,
        r.sign,
        r.timestamp,
        r.picked.fs_id
      );
      const { text, finalUrl } = await getTextWithFinalUrl(url, activeCookie, referer);
      if (text && isFullPlaylist(text)) {
        const workerBody = rewriteM3u8ViaWorker(text, finalUrl || url, expTs);
        const { segments, duration } = playlistMeta(workerBody);
        const qNum = quality.replace("M3U8_AUTO_", "");
        const token = crypto.randomBytes(24).toString("base64url");
        logLine(`HLS ${quality} @${dom}: ${segments} segments, ${duration}s`);
        return {
          ok: true,
          quality,
          qNum,
          token,
          text: workerBody,
          segments,
          duration
        };
      }
      return { ok: false, quality };
    })
  );

  const validMap = {};
  for (const item of results) {
    if (item.ok) {
      validMap[item.qNum] = item;
    }
  }

  const availableKeys = Object.keys(validMap);
  if (availableKeys.length > 0) {
    const priority = qPref ? [qPref, "1080", "720", "480", "360"] : ["1080", "720", "480", "360"];
    const chosenKey = priority.find((k) => validMap[k]) || availableKeys[0];
    const chosen = validMap[chosenKey];

    return {
      ok: true,
      defaultQuality: chosen.quality,
      defaultToken: chosen.token,
      defaultText: chosen.text,
      segments: chosen.segments,
      duration: chosen.duration,
      validMap,
      err: null
    };
  }

  return {
    ok: false,
    err: "dm.terabox se koi bhi quality ka full playlist nahi mila."
  };
}

module.exports = {
  fetchAllPlaylists
};
EOF

cat << 'EOF' > routes/streamRoutes.js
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
const { fetchAllPlaylists } = require("../services/streamResolver");

const router = express.Router();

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
      await pool.query("UPDATE thumbnails SET views = views + 1 WHERE surl = $1", [surl]);

      const rem = Math.max(0, existing.rem_seconds || 0);
      const expTs = Math.floor(Date.now() / 1000) + rem;
      const playUrl =
        (qPref && existing[`url_${qPref}`]) || `${base}/fast_stream?token=${existing.token}.m3u8`;
      const downloadUrl = existing.dlink ? signWorkerUrl(existing.dlink, expTs) : "";

      logLine(`PG HIT (12h cache): surl=${surl} | dlink=${Boolean(existing.dlink)} | rem=${rem}s`);

      return res.json({
        ok: true,
        reused: true,
        surl,
        play_url: playUrl,
        token: `${existing.token}.m3u8`,
        file: existing.title || surl,
        size_mb: Number(existing.size_mb || 0),
        quality: qPref && existing[`url_${qPref}`] ? `M3U8_AUTO_${qPref}` : existing.default_quality,
        qualities: {
          "1080": existing.url_1080,
          "720": existing.url_720,
          "480": existing.url_480,
          "360": existing.url_360
        },
        dlink: existing.dlink || "",
        download_url: downloadUrl,
        duration_s: existing.duration_s || 0,
        thumbnail_url: existing.thumbnail_url || "",
        expires_in_seconds: rem,
        resolve_seconds: 0.0
      });
    }

    // 2. Resolve fresh from dm.terabox (All qualities + dlink in parallel)
    const cookie = cookieHeader();
    if (!cookie) {
      return res.status(400).json({ ok: false, error: "TERABOX_COOKIE missing" });
    }

    const t0 = Date.now();
    const expTs = Math.floor(t0 / 1000) + PLAYLIST_TTL;

    const { data, err } = await resolveShare(url, cookie, nameFilter, fsId, pwd);
    if (!data) return res.status(400).json({ ok: false, error: err });

    const [pl, rawDlink] = await Promise.all([
      fetchAllPlaylists(data, surl, cookie, expTs, qPref),
      resolveDlink(data, surl, cookie)
    ]);

    if (!pl.ok) return res.status(400).json({ ok: false, error: pl.err });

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
    logLine(
      `CREATE NEW: surl=${surl} qualities=[${foundQs}] dlink=${Boolean(rawDlink)} time=${elapsed}s`
    );

    res.json({
      ok: true,
      reused: false,
      surl,
      play_url: playUrl,
      token: `${pl.defaultToken}.m3u8`,
      file: fileName,
      size_mb: sizeMb,
      quality: pl.defaultQuality,
      qualities: qUrls,
      dlink: rawDlink || "",
      download_url: downloadUrl,
      segments: pl.segments,
      duration_s: pl.duration,
      thumbnail_url: rawThumb,
      expires_in_seconds: PLAYLIST_TTL,
      resolve_seconds: elapsed
    });
  } catch (e) {
    logLine(`CREATE error: ${e.message}`);
    res.status(500).json({ ok: false, error: "Unable to resolve this link" });
  }
}

router.get("/create", handleCreate);
router.post("/create", handleCreate);

router.get("/download", async (req, res) => {
  const surl = (req.query.surl || "").trim();
  if (!surl) return res.status(400).json({ ok: false, error: "Missing surl" });

  try {
    const { rows } = await pool.query(
      `SELECT dlink, EXTRACT(EPOCH FROM (expires_at - NOW()))::INT AS rem
       FROM videos WHERE surl = $1 AND expires_at > NOW()`,
      [surl]
    );
    if (!rows.length || !rows[0].dlink) {
      return res.status(404).json({ ok: false, error: "Active download link not found. Resolve video first." });
    }
    const expTs = Math.floor(Date.now() / 1000) + Math.max(60, rows[0].rem || 3600);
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
      `SELECT token, playlist_text, playlists_map
       FROM videos
       WHERE expires_at > NOW() AND (token = $1 OR playlists_map ? $1)`,
      [rawToken]
    );

    if (!rows.length) {
      return res.status(403).json({
        ok: false,
        error: "Invalid or expired token (12h limit). Create a new link."
      });
    }

    const row = rows[0];
    const text =
      (row.playlists_map && row.playlists_map[rawToken]) || row.playlist_text;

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

module.exports = router;