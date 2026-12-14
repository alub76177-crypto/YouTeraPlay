const crypto = require("crypto");
const { CF_WORKER_PROXY, SIGN_SECRET, ALLOWED_DOMAINS, ALLOWED_HOSTS, PUBLIC_BASE, PORT } = require("../config/env");

function logLine(msg) {
  const t = new Date().toTimeString().split(" ")[0];
  console.log(`[${t}] ${msg}`);
}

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

function isPrivateAddr(a) {
  a = String(a || "").replace(/^::ffff:/, "");
  return (
    a === "::1" || a === "127.0.0.1" || /^10\./.test(a) || /^192\.168\./.test(a) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^f[cd]/i.test(a) || /^fe80/i.test(a)
  );
}

// Real client IP. Proxy/tunnel headers par bharosa SIRF tab jab connection local/private ho
// (yaani cloudflared tunnel se aaya ho). Direct internet se aaye headers ignore hote hain.
function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  if (isPrivateAddr(remote)) {
    const cf = String(req.get("cf-connecting-ip") || "").trim();
    if (cf) return cf;
    const xff = String(req.get("x-forwarded-for") || "").split(",")[0].trim();
    if (xff) return xff;
  }
  return remote || "unknown";
}

function hostAllowed(h) {
  const name = String(h || "").toLowerCase().replace(/:\d+$/, "");
  if (!name) return false;
  if (name === "localhost" || name === "127.0.0.1" || name === "[::1]") return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(name)) return true;
  if (name.endsWith(".trycloudflare.com")) return true;
  return ALLOWED_HOSTS.includes(name);
}

// Client ke headers se URL banate hain, par sirf allowed hosts ke (host-header poisoning se bachav)
function baseUrlOf(req) {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  let host = "";
  for (const c of [req.get("x-forwarded-host"), req.get("host")]) {
    const h = String(c || "").split(",")[0].trim().toLowerCase();
    if (hostAllowed(h)) { host = h; break; }
  }
  if (!host) host = `localhost:${PORT}`;
  let proto = String(req.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  if (proto !== "http" && proto !== "https") proto = req.protocol || "http";
  if (host.replace(/:\d+$/, "").endsWith(".trycloudflare.com")) proto = "https";
  return `${proto}://${host}`;
}

// DB mein purane tunnel URL save ho sakte hain; hamesha current base par badal do
function rebase(u, base) {
  if (!u) return "";
  try {
    const x = new URL(u);
    if (x.pathname === "/fast_stream") return `${base}${x.pathname}${x.search}`;
  } catch (_) {}
  return u;
}

// Public/bookmarks/history lists ke liye safe play info.
// access = { hd: premium HD unlocked?, locked: guest/user ki limit khatam (ad chahiye)? }
function listPlayInfo(r, base, access) {
  const hd = Boolean(access && access.hd);
  const locked = Boolean(access && access.locked);
  const quality = r.default_quality || "M3U8_AUTO_480";
  const empty = { cached_12h: false, play_url: "", quality, qualities: {} };
  if (!r.active_token || locked) return empty;

  const q = {
    "1080": hd ? rebase(r.url_1080, base) : "",
    "720": hd ? rebase(r.url_720, base) : "",
    "480": rebase(r.url_480, base),
    "360": rebase(r.url_360, base)
  };
  let play = `${base}/fast_stream?token=${r.active_token}.m3u8`;
  let outQuality = quality;
  const defIsHd = quality === "M3U8_AUTO_1080" || quality === "M3U8_AUTO_720";
  if (defIsHd && !hd) {
    const sd = q["480"] ? "480" : q["360"] ? "360" : "";
    if (!sd) return empty;
    play = q[sd];
    outQuality = `M3U8_AUTO_${sd}`;
  }
  return { cached_12h: true, play_url: play, quality: outQuality, qualities: q };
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
  return dur > 2;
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

module.exports = {
  logLine,
  signWorkerUrl,
  surlOf,
  validShareUrl,
  normalizeToken,
  extractThumbnail,
  baseUrlOf,
  clientIp,
  rebase,
  listPlayInfo,
  isFullPlaylist,
  playlistMeta
};