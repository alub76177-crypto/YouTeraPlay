const crypto = require("crypto");
const { pool } = require("../db/pool");
const { SIGN_SECRET } = require("../config/env");

const GUEST_LIMIT = 10;
const USER_LIMIT = 35;
const WINDOW_SECONDS = 6 * 3600; // 6 hours from first play in window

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

function getIdentity(req) {
  const user = decodeBearerUser(req);
  if (user) {
    return {
      role: "user",
      key: `user:${user.id}`,
      limit: USER_LIMIT,
      userId: user.id
    };
  }
  const forwarded = (req.get("x-forwarded-for") || "").split(",")[0].trim();
  const ip = forwarded || req.ip || req.socket?.remoteAddress || "unknown";
  const devId = String(req.get("x-device-id") || "").trim().slice(0, 64);
  const hash = crypto.createHash("sha256").update(`${ip}|${devId}`).digest("hex").slice(0, 24);
  return {
    role: "guest",
    key: `guest:${hash}`,
    limit: GUEST_LIMIT,
    userId: null
  };
}

async function getQuotaState(req) {
  await ensureQuotaTable();
  const id = getIdentity(req);
  const { rows } = await pool.query(
    `SELECT used_count,
            CASE WHEN window_started_at IS NULL THEN NULL
                 ELSE EXTRACT(EPOCH FROM (NOW() - window_started_at))::INT
            END AS elapsed_s
     FROM play_quotas WHERE quota_key = $1`,
    [id.key]
  );

  if (!rows.length) {
    return {
      role: id.role,
      used: 0,
      limit: id.limit,
      remaining: id.limit,
      exceeded: false,
      reset_in_seconds: 0
    };
  }

  const row = rows[0];
  const used = Math.max(0, row.used_count || 0);

  if (used > 0) {
    const elapsed = Math.max(0, row.elapsed_s || 0);

    // Refill quota to full once 6 hours have passed since the 1st play
    if (row.elapsed_s !== null && elapsed >= WINDOW_SECONDS) {
      await pool.query(
        "UPDATE play_quotas SET used_count = 0, window_started_at = NULL, last_surl = '' WHERE quota_key = $1",
        [id.key]
      );
      return {
        role: id.role,
        used: 0,
        limit: id.limit,
        remaining: id.limit,
        exceeded: false,
        reset_in_seconds: 0
      };
    }

    // Backfill window start if missing on an active window
    if (row.elapsed_s === null) {
      await pool.query("UPDATE play_quotas SET window_started_at = NOW() WHERE quota_key = $1", [id.key]);
      return {
        role: id.role,
        used,
        limit: id.limit,
        remaining: Math.max(0, id.limit - used),
        exceeded: used >= id.limit,
        reset_in_seconds: WINDOW_SECONDS
      };
    }

    const remSec = Math.max(0, WINDOW_SECONDS - elapsed);
    return {
      role: id.role,
      used,
      limit: id.limit,
      remaining: Math.max(0, id.limit - used),
      exceeded: used >= id.limit,
      reset_in_seconds: remSec
    };
  }

  return {
    role: id.role,
    used: 0,
    limit: id.limit,
    remaining: id.limit,
    exceeded: false,
    reset_in_seconds: 0
  };
}

async function recordSuccessfulPlay(req, surl = "") {
  await ensureQuotaTable();
  const id = getIdentity(req);
  const cleanSurl = String(surl || "").trim().slice(0, 120);
  const current = await getQuotaState(req);
  if (current.exceeded) {
    return current;
  }

  // Do not double-count quota on quality switch or replay of the same video
  if (cleanSurl && current.used > 0) {
    const prev = await pool.query("SELECT last_surl FROM play_quotas WHERE quota_key = $1", [id.key]);
    if (prev.rows.length && prev.rows[0].last_surl === cleanSurl) {
      return current;
    }
  }

  const nextUsed = current.used + 1;
  const isFirstPlay = current.used === 0;
  const hitLimitNow = nextUsed >= id.limit;

  await pool.query(
    `INSERT INTO play_quotas (quota_key, role, used_count, window_started_at, last_surl)
     VALUES ($1, $2, 1, NOW(), $3)
     ON CONFLICT (quota_key) DO UPDATE SET
       used_count = $4,
       window_started_at = CASE
         WHEN play_quotas.window_started_at IS NULL OR $5 THEN NOW()
         ELSE play_quotas.window_started_at
       END,
       last_surl = $3`,
    [
      id.key,
      id.role,
      cleanSurl,
      nextUsed,
      isFirstPlay
    ]
  );

  const remSec = isFirstPlay ? WINDOW_SECONDS : (current.reset_in_seconds || WINDOW_SECONDS);
  return {
    role: id.role,
    used: nextUsed,
    limit: id.limit,
    remaining: Math.max(0, id.limit - nextUsed),
    exceeded: hitLimitNow,
    reset_in_seconds: remSec
  };
}

module.exports = { getQuotaState, recordSuccessfulPlay };
