require("dotenv").config();

const HOST = process.env.HOST || "127.0.0.1"; // tunnel/proxy same machine par chalta hai, isliye public interface par expose nahi karte
const PORT = parseInt(process.env.PORT || "8080", 10);
const DATABASE_URL = (process.env.DATABASE_URL || "postgresql://localhost:5432/youteraplay").trim();
const COOKIE_RAW = process.env.TERABOX_COOKIE || "";
const PUBLIC_BASE = (process.env.PUBLIC_BASE || "").replace(/\/+$/, "");

const CF_WORKER_PROXY = (
  process.env.CF_WORKER_PROXY || "https://youteraplay.alub76177.workers.dev/?url="
).trim();

// Signed playlist/segment links ab maximum 24 ghante valid (pehle 10 saal tha)
const PLAYLIST_TTL = Math.min(Number(process.env.PLAYLIST_TTL || 43200) || 43200, 86400);

// ---- SIGN_SECRET: ab zaroori hai, weak/default value par server start nahi hoga ----
const SIGN_SECRET = (process.env.SIGN_SECRET || "").trim();
const WEAK_SECRETS = ["", "your_sign_secret_here", "youteraplay_secret_key_2026"];
if (WEAK_SECRETS.includes(SIGN_SECRET) || SIGN_SECRET.length < 32) {
  throw new Error(
    "SIGN_SECRET missing/weak hai. .env mein kam se kam 32 character ka random secret set karein.\n" +
      "Generate karne ke liye: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"\n" +
      "Dhyan rahe: yahi secret Cloudflare Worker mein bhi set hona chahiye."
  );
}

const APP_ID = "250528";
const UA_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const HLS_QUALITIES = ["M3U8_AUTO_1080", "M3U8_AUTO_720", "M3U8_AUTO_480", "M3U8_AUTO_360"];
const DM_DOMAINS = ["dm.terabox.app", "dm.1024tera.com"];

const ALLOWED_DOMAINS = [
  "terabox.com",
  "teraboxurl.com",
  "terabox.app",
  "terasharefile.com",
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

// Extra hostnames jinhe server apna URL banane ke liye trust kare (domain milne ke baad)
// *.trycloudflare.com aur localhost hamesha allowed hain.
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Cross-origin sites jinhe API call karne ki permission ho (same-origin ko zarurat nahi)
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// ---------------- Ads ----------------
let AD_URL = (process.env.AD_URL || "").trim();
if (AD_URL && !(AD_URL.startsWith("https://") || AD_URL.startsWith("/"))) {
  console.warn("[ads] AD_URL https:// ya / se start hona chahiye. Ads disable kiye gaye.");
  AD_URL = "";
}
const ADS_ENABLED = String(process.env.ADS_ENABLED || "false").toLowerCase() === "true" && Boolean(AD_URL);
const AD_TYPE = String(process.env.AD_TYPE || "iframe").toLowerCase() === "video" ? "video" : "iframe";
const AD_CLICK_URL = (process.env.AD_CLICK_URL || "").trim();
const AD_MIN_SECONDS = Math.min(60, Math.max(5, parseInt(process.env.AD_MIN_SECONDS || "15", 10) || 15));
const AD_VERIFY_MODE = String(process.env.AD_VERIFY_MODE || "timer").toLowerCase() === "postback" ? "postback" : "timer";
const AD_POSTBACK_SECRET = (process.env.AD_POSTBACK_SECRET || "").trim();
const AD_COIN_REWARD = Math.max(1, parseInt(process.env.AD_COIN_REWARD || "5", 10) || 5);
const AD_COIN_DAILY_CAP = Math.max(1, parseInt(process.env.AD_COIN_DAILY_CAP || "10", 10) || 10);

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
  ALLOWED_HOSTS,
  CORS_ORIGINS,
  ADS_ENABLED,
  AD_URL,
  AD_TYPE,
  AD_CLICK_URL,
  AD_MIN_SECONDS,
  AD_VERIFY_MODE,
  AD_POSTBACK_SECRET,
  AD_COIN_REWARD,
  AD_COIN_DAILY_CAP,
  cookieHeader
};
