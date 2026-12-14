const crypto = require("crypto");
const { pool } = require("../db/pool");
const E = require("../config/env");
const { getIdentity } = require("./quotaService");

const config = {
  enabled: E.ADS_ENABLED,
  type: E.AD_TYPE,
  url: E.AD_URL,
  clickUrl: E.AD_CLICK_URL,
  minSeconds: E.AD_MIN_SECONDS,
  verifyMode: E.AD_VERIFY_MODE,
  coinReward: E.AD_COIN_REWARD,
  coinDailyCap: E.AD_COIN_DAILY_CAP
};

// Sirf wahi cheezein jo browser ko chahiye (koi secret nahi)
function publicConfig() {
  if (!config.enabled) return { enabled: false };
  return {
    enabled: true,
    type: config.type,
    url: config.url,
    click_url: config.clickUrl,
    min_seconds: config.minSeconds,
    coin_reward: config.coinReward,
    verify_mode: config.verifyMode
  };
}

function ownerOf(req) {
  const id = getIdentity(req);
  return { owner: id.keys[0], userId: id.userId || null };
}

async function startSession(req, purpose) {
  if (!config.enabled) {
    return { ok: false, status: 503, code: "ADS_DISABLED", error: "Ads abhi available nahi hain." };
  }
  if (purpose !== "play" && purpose !== "coins") {
    return { ok: false, status: 400, error: "Invalid ad purpose" };
  }
  const { owner, userId } = ownerOf(req);
  if (purpose === "coins" && !userId) {
    return { ok: false, status: 401, requireLogin: true, error: "Login first to earn ad coins." };
  }
  const pend = await pool.query(
    `SELECT COUNT(*)::INT AS c FROM ad_sessions
     WHERE owner = $1 AND completed_at IS NULL AND created_at > NOW() - INTERVAL '10 minutes'`,
    [owner]
  );
  if (pend.rows[0].c >= 10) {
    return { ok: false, status: 429, error: "Bahut zyada ad requests. Thodi der baad try karein." };
  }
  const nonce = crypto.randomBytes(24).toString("base64url");
  await pool.query(
    "INSERT INTO ad_sessions (nonce, owner, user_id, purpose) VALUES ($1, $2, $3, $4)",
    [nonce, owner, userId, purpose]
  );
  return { ok: true, status: 200, nonce, min_seconds: config.minSeconds };
}

async function completeSession(req, nonce) {
  if (!config.enabled) {
    return { ok: false, status: 503, code: "ADS_DISABLED", error: "Ads abhi available nahi hain." };
  }
  nonce = String(nonce || "").trim();
  if (!nonce || nonce.length > 80) return { ok: false, status: 400, error: "Invalid ad session" };

  const { owner, userId } = ownerOf(req);
  const client = await pool.connect();
  const fail = async (obj) => {
    await client.query("ROLLBACK");
    return obj;
  };
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `SELECT purpose, user_id, completed_at, postback_at,
              EXTRACT(EPOCH FROM (NOW() - created_at)) AS age_s
       FROM ad_sessions WHERE nonce = $1 AND owner = $2 FOR UPDATE`,
      [nonce, owner]
    );
    if (!r.rowCount) return await fail({ ok: false, status: 404, code: "NO_SESSION", error: "Ad session nahi mila." });

    const s = r.rows[0];
    const age = Number(s.age_s || 0);
    if (s.completed_at) return await fail({ ok: false, status: 409, code: "ALREADY_DONE", error: "Ye ad pehle hi use ho chuka hai." });
    if (age > 900) return await fail({ ok: false, status: 410, code: "EXPIRED", error: "Ad session expire ho gaya. Dobara try karein." });
    if (age < config.minSeconds) {
      return await fail({
        ok: false, status: 409, code: "TOO_EARLY",
        wait_seconds: Math.ceil(config.minSeconds - age),
        error: "Ad abhi poora nahi hua."
      });
    }
    if (config.verifyMode === "postback" && !s.postback_at) {
      return await fail({ ok: false, status: 409, code: "WAIT_VERIFY", wait_seconds: 2, error: "Ad verify ho raha hai..." });
    }

    if (s.purpose === "coins") {
      if (!userId || s.user_id !== userId) {
        return await fail({ ok: false, status: 401, requireLogin: true, error: "Login first to earn ad coins." });
      }
      // user row lock => parallel requests daily cap cross nahi kar sakte
      await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
      const cnt = await client.query(
        `SELECT COUNT(*)::INT AS c FROM ad_sessions
         WHERE user_id = $1 AND purpose = 'coins' AND completed_at > NOW() - INTERVAL '24 hours'`,
        [userId]
      );
      if (cnt.rows[0].c >= config.coinDailyCap) {
        return await fail({
          ok: false, status: 429, code: "DAILY_CAP",
          error: `Aaj ki ad-coin limit (${config.coinDailyCap}) poori ho gayi. Kal dobara try karein.`
        });
      }
      await client.query("UPDATE ad_sessions SET completed_at = NOW() WHERE nonce = $1", [nonce]);
      const upd = await client.query(
        "UPDATE users SET coins = COALESCE(coins, 0) + $1 WHERE id = $2 RETURNING coins",
        [config.coinReward, userId]
      );
      await client.query("COMMIT");
      return { ok: true, status: 200, purpose: "coins", added_coins: config.coinReward, coins: Number(upd.rows[0].coins || 0) };
    }

    await client.query("UPDATE ad_sessions SET completed_at = NOW() WHERE nonce = $1", [nonce]);
    await client.query("COMMIT");
    return { ok: true, status: 200, purpose: "play", ad_pass: nonce };
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

// /create ke liye: ek ad_pass = ek video play. Atomic, dobara use nahi hota.
async function consumePass(req, pass) {
  pass = String(pass || "").trim();
  if (!pass || pass.length > 80) return null;
  const { owner } = ownerOf(req);
  const r = await pool.query(
    `UPDATE ad_sessions SET pass_used_at = NOW()
     WHERE nonce = $1 AND owner = $2 AND purpose = 'play'
       AND completed_at IS NOT NULL AND pass_used_at IS NULL
       AND completed_at > NOW() - INTERVAL '10 minutes'
     RETURNING nonce`,
    [pass, owner]
  );
  return r.rowCount ? r.rows[0].nonce : null;
}

// Agar video resolve fail ho gaya to user ka ad wapas de do
async function refundPass(nonce) {
  await pool.query("UPDATE ad_sessions SET pass_used_at = NULL WHERE nonce = $1", [nonce]);
}

async function markPostback(nonce) {
  const r = await pool.query(
    "UPDATE ad_sessions SET postback_at = NOW() WHERE nonce = $1 AND postback_at IS NULL RETURNING nonce",
    [String(nonce || "").trim()]
  );
  return r.rowCount > 0;
}

module.exports = { config, publicConfig, startSession, completeSession, consumePass, refundPass, markPostback };