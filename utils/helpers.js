const crypto = require("crypto");
const { CF_WORKER_PROXY, SIGN_SECRET, ALLOWED_DOMAINS, PUBLIC_BASE, PORT } = require("../config/env");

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

function baseUrlOf(req) {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  const host = req.get("x-forwarded-host") || req.get("host") || `localhost:${PORT}`;
  const proto = req.get("x-forwarded-proto") || req.protocol || "http";
  return `${proto}://${host}`;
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

module.exports = {
  logLine,
  signWorkerUrl,
  surlOf,
  validShareUrl,
  normalizeToken,
  extractThumbnail,
  baseUrlOf,
  isFullPlaylist,
  playlistMeta
};
