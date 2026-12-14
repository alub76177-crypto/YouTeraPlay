const crypto = require("crypto");
const { pool } = require("../db/pool");
const { SIGN_SECRET } = require("../config/env");
const { clientIp } = require("../utils/helpers");

const GUEST_LIMIT = 10;
const USER_LIMIT = 35;
const WINDOW_SECONDS = 6 * 3600;

let tableReady = false;

async function ensureQuotaTable() {
  if (tableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS play_quotas (
      quota_key TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'guest',
      used_count INT NOT NULL DEFAULT 0,
      window_started_at TIMESTAMPTZ,
      last_surl TEXT DEFAULT ''
    )
  `);
  await pool.query(`ALTER TABLE play_quotas ALTER COLUMN window_started_at DROP NOT NULL`).catch(() => {});
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS all_access_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS starter_until TIMESTAMPTZ
  `).catch(() => {});
  tableReady = true;
}

function decodeBearerUser(req) {
  try {
    const auth = req.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const [payload, sig] = token.split(".");
    if (!payload || !sig) return null;
    const expected = crypto.createHmac("sha256", SIGN_SECRET).update(payload).digest("base64url");
    if (sig !== expected) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data && data.id ? data : null;
  } catch {
    return null;
  }
}

async function getUserEntitlementsById(userId) {
  if (!userId) {
    return { tier: "free", unlimitedPlays: false, adFree: false, hdUnlocked: false, downloadsUnlocked: false };
  }
  await ensureQuotaTable();
  const { rows } = await pool.query(
    "SELECT premium_plan, premium_until, all_access_until, starter_until FROM users WHERE id = $1",
    [userId]
  );
  if (!rows.length) {
    return { tier: "free", unlimitedPlays: false, adFree: false, hdUnlocked: false, downloadsUnlocked: false };
  }
  const r = rows[0];
  const now = Date.now();
  const allAccessMs = r.all_access_until ? new Date(r.all_access_until).getTime() : 0;
  const starterMs = r.starter_until ? new Date(r.starter_until).getTime() : 0;
  const legacyMs = r.premium_until ? new Date(r.premium_until).getTime() : 0;

  if (allAccessMs > now || (legacyMs > now && r.premium_plan !== "Starter Pass" && !starterMs)) {
    return {
      tier: "all_access",
      premiumPlan: r.premium_plan || "All-Access Pro",
      premiumUntil: new Date(allAccessMs || legacyMs).toISOString(),
      unlimitedPlays: true,
      adFree: true,
      hdUnlocked: true,
      downloadsUnlocked: true
    };
  }
  if (starterMs > now || (legacyMs > now && r.premium_plan === "Starter Pass")) {
    return {
      tier: "starter",
      premiumPlan: "Starter Pass (24h)",
      premiumUntil: new Date(starterMs || legacyMs).toISOString(),
      unlimitedPlays: true,
      adFree: true,
      hdUnlocked: false,
      downloadsUnlocked: false
    };
  }
  return { tier: "free", unlimitedPlays: false, adFree: false, hdUnlocked: false, downloadsUnlocked: false };
}

function normalizeIp(raw) {
  let ip = String(raw || "").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip || "unknown";
}

function parseCookieDid(req) {
  const raw = req.get("cookie") || "";
  const m = raw.match(/(?:^|;\s*)ytp_did=([^;]+)/);
  return m ? decodeURIComponent(m[1]).trim().slice(0, 64) : "";
}

function getIdentity(req) {
  const user = decodeBearerUser(req);
  if (user) {
    return {
      role: "user",
      keys: [`user:${user.id}`],
      limit: USER_LIMIT,
      userId: user.id
    };
  }

  const ip = normalizeIp(clientIp(req)); // header sirf trusted proxy (tunnel) se maane jaate hain

  const devId = String(req.get("x-device-id") || parseCookieDid(req) || "").trim().slice(0, 64);
  const fp = String(req.get("x-browser-fp") || "").trim().slice(0, 120);

  const ipHash = crypto.createHash("sha256").update(`ip:${ip}`).digest("hex").slice(0, 24);
  const keys = [`guest_ip:${ipHash}`];

  if (devId && devId !== "dev_fallback") {
    const devHash = crypto.createHash("sha256").update(`dev:${devId}`).digest("hex").slice(0, 24);
    keys.push(`guest_dev:${devHash}`);
  }
  if (fp && fp !== "fp_fallback") {
    const fpHash = crypto.createHash("sha256").update(`fp:${ip}|${fp}`).digest("hex").slice(0, 24);
    keys.push(`guest_fp:${fpHash}`);
  }

  return {
    role: "guest",
    keys: [...new Set(keys)],
    limit: GUEST_LIMIT,
    userId: null
  };
}

async function getQuotaState(req) {
  await ensureQuotaTable();
  const id = getIdentity(req);
  const ent = await getUserEntitlementsById(id.userId);

  if (ent.unlimitedPlays) {
    return {
      role: "premium",
      used: 0,
      limit: 999999,
      remaining: 999999,
      exceeded: false,
      reset_in_seconds: 0,
      ...ent
    };
  }

  const { rows } = await pool.query(
    `SELECT quota_key, used_count, last_surl,
            CASE WHEN window_started_at IS NULL THEN NULL
                 ELSE EXTRACT(EPOCH FROM (NOW() - window_started_at))::INT
            END AS elapsed_s
     FROM play_quotas WHERE quota_key = ANY($1::text[])`,
    [id.keys]
  );

  if (!rows.length) {
    return {
      role: id.role,
      used: 0,
      limit: id.limit,
      remaining: id.limit,
      exceeded: false,
      reset_in_seconds: 0,
      ...ent
    };
  }

  let maxUsed = 0;
  let activeRemSec = 0;
  const expiredKeys = [];

  for (const row of rows) {
    const used = Math.max(0, row.used_count || 0);
    if (used <= 0) continue;

    const elapsed = Math.max(0, row.elapsed_s || 0);
    if (row.elapsed_s !== null && elapsed >= WINDOW_SECONDS) {
      expiredKeys.push(row.quota_key);
      continue;
    }

    const remSec = row.elapsed_s === null ? WINDOW_SECONDS : Math.max(0, WINDOW_SECONDS - elapsed);
    if (used > maxUsed) {
      maxUsed = used;
      activeRemSec = remSec;
    } else if (used === maxUsed && remSec > activeRemSec) {
      activeRemSec = remSec;
    }
  }

  if (expiredKeys.length > 0) {
    await pool.query(
      "UPDATE play_quotas SET used_count = 0, window_started_at = NULL, last_surl = '' WHERE quota_key = ANY($1::text[])",
      [expiredKeys]
    );
  }

  if (maxUsed === 0) {
    return {
      role: id.role,
      used: 0,
      limit: id.limit,
      remaining: id.limit,
      exceeded: false,
      reset_in_seconds: 0,
      ...ent
    };
  }

  return {
    role: id.role,
    used: maxUsed,
    limit: id.limit,
    remaining: Math.max(0, id.limit - maxUsed),
    exceeded: maxUsed >= id.limit,
    reset_in_seconds: activeRemSec,
    ...ent
  };
}

async function recordSuccessfulPlay(req, surl = "") {
  await ensureQuotaTable();
  const id = getIdentity(req);
  const ent = await getUserEntitlementsById(id.userId);
  if (ent.unlimitedPlays) {
    return {
      role: "premium",
      used: 0,
      limit: 999999,
      remaining: 999999,
      exceeded: false,
      reset_in_seconds: 0,
      ...ent
    };
  }

  const cleanSurl = String(surl || "").trim().slice(0, 120);
  const current = await getQuotaState(req);
  if (current.exceeded) {
    return current;
  }

  if (cleanSurl && current.used > 0) {
    const prev = await pool.query(
      "SELECT last_surl FROM play_quotas WHERE quota_key = ANY($1::text[]) AND used_count > 0",
      [id.keys]
    );
    if (prev.rows.some((r) => r.last_surl === cleanSurl)) {
      return current;
    }
  }

  const nextUsed = current.used + 1;
  const isFirstPlay = current.used === 0;
  const hitLimitNow = nextUsed >= id.limit;

  for (const k of id.keys) {
    await pool.query(
      `INSERT INTO play_quotas (quota_key, role, used_count, window_started_at, last_surl)
       VALUES ($1, $2, $3, NOW(), $4)
       ON CONFLICT (quota_key) DO UPDATE SET
         used_count = GREATEST(play_quotas.used_count + 1, $3),
         window_started_at = CASE
           WHEN play_quotas.window_started_at IS NULL OR $5 THEN NOW()
           ELSE play_quotas.window_started_at
         END,
         last_surl = $4`,
      [k, id.role, nextUsed, cleanSurl, isFirstPlay]
    );
  }

  const remSec = isFirstPlay ? WINDOW_SECONDS : (current.reset_in_seconds || WINDOW_SECONDS);
  return {
    role: id.role,
    used: nextUsed,
    limit: id.limit,
    remaining: Math.max(0, id.limit - nextUsed),
    exceeded: hitLimitNow,
    reset_in_seconds: remSec,
    ...ent
  };
}

// Lists (public/bookmarks/history) ke liye: HD allowed? limit khatam?
async function getListAccess(req) {
  const st = await getQuotaState(req);
  return { hd: Boolean(st.hdUnlocked), locked: Boolean(st.exceeded) };
}

module.exports = { getQuotaState, recordSuccessfulPlay, getUserEntitlementsById, decodeBearerUser, getIdentity, getListAccess };