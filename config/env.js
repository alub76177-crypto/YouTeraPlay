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
  UA_MOBILE,
  HLS_QUALITIES,
  SHARE_LIST_BASES,
  ALLOWED_DOMAINS,
  cookieHeader
};
