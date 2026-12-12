const express = require("express");
const crypto = require("crypto");
const { pool } = require("../db/pool");
const { SIGN_SECRET } = require("../config/env");
const { logLine } = require("../utils/helpers");

const router = express.Router();

const CHECKIN_REWARDS = {
  1: 1,
  2: 3,
  3: 6,
  4: 10,
  5: 15,
  6: 25,
  7: 35
};

const COOLDOWN_MS = 23 * 60 * 60 * 1000;

const REDEEM_PLANS = {
  starter_24h: { name: "Starter Pass", tier: "starter",    cost: 50,   hours: 24 },
  weekly_7d:   { name: "Weekly Pro",   tier: "all_access", cost: 350,  hours: 24 * 7 },
  monthly_30d: { name: "Monthly VIP",  tier: "all_access", cost: 1200, hours: 24 * 30 },
  ultra_90d:   { name: "Ultra Pass",   tier: "all_access", cost: 3500, hours: 24 * 90 }
};

let columnsReady = false;
async function ensurePremiumColumns() {
  if (columnsReady) return;
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS all_access_until TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS starter_until TIMESTAMPTZ
  `);
  // Migrate any existing premium_until safely based on saved premium_plan
  await pool.query(`
    UPDATE users
    SET starter_until = COALESCE(starter_until, premium_until)
    WHERE premium_until > NOW() AND premium_plan = 'Starter Pass' AND starter_until IS NULL
  `);
  await pool.query(`
    UPDATE users
    SET all_access_until = COALESCE(all_access_until, premium_until)
    WHERE premium_until > NOW() AND COALESCE(premium_plan, '') <> 'Starter Pass' AND all_access_until IS NULL
  `);
  columnsReady = true;
}

function getEffectiveEntitlements(row) {
  const now = Date.now();
  const allAccessMs = row.all_access_until ? new Date(row.all_access_until).getTime() : 0;
  const starterMs = row.starter_until ? new Date(row.starter_until).getTime() : 0;

  const hasAllAccess = allAccessMs > now;
  const hasStarter = starterMs > now;

  if (hasAllAccess) {
    return {
      tier: "all_access",
      premiumPlan: row.premium_plan && row.premium_plan !== "Starter Pass" ? row.premium_plan : "All-Access Pro",
      premiumUntil: new Date(allAccessMs).toISOString(),
      allAccessUntil: new Date(allAccessMs).toISOString(),
      starterUntil: hasStarter ? new Date(starterMs).toISOString() : null,
      unlimitedPlays: true,
      adFree: true,
      hdUnlocked: true,
      downloadsUnlocked: true
    };
  }

  if (hasStarter) {
    return {
      tier: "starter",
      premiumPlan: "Starter Pass (24h)",
      premiumUntil: new Date(starterMs).toISOString(),
      allAccessUntil: null,
      starterUntil: new Date(starterMs).toISOString(),
      unlimitedPlays: true,
      adFree: true,
      hdUnlocked: false,
      downloadsUnlocked: false
    };
  }

  return {
    tier: "free",
    premiumPlan: null,
    premiumUntil: null,
    allAccessUntil: null,
    starterUntil: null,
    unlimitedPlays: false,
    adFree: false,
    hdUnlocked: false,
    downloadsUnlocked: false
  };
}

function verifyAuthToken(token) {
  try {
    const [payload, sig] = String(token || "").split(".");
    if (!payload || !sig) return null;
    const expected = crypto.createHmac("sha256", SIGN_SECRET).update(payload).digest("base64url");
    if (sig !== expected) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}

function getBearerUser(req) {
  const auth = String(req.headers.authorization || "");
  if (!auth.startsWith("Bearer ")) return null;
  return verifyAuthToken(auth.slice(7).trim());
}

function computeCheckinState(userRow) {
  const coins = Number(userRow.coins || 0);
  let activeDay = Number(userRow.checkin_day || 1);
  if (activeDay < 1 || activeDay > 7) activeDay = 1;

  const lastAt = userRow.last_checkin_at ? new Date(userRow.last_checkin_at).getTime() : 0;
  if (!lastAt) {
    return {
      coins,
      activeDay: 1,
      collectedDays: [],
      canClaim: true,
      nextClaimInSeconds: 0,
      rewardsMap: CHECKIN_REWARDS
    };
  }

  const elapsed = Date.now() - lastAt;
  const canClaim = elapsed >= COOLDOWN_MS;
  const nextClaimInSeconds = canClaim ? 0 : Math.ceil((COOLDOWN_MS - elapsed) / 1000);

  const collectedDays = [];
  for (let d = 1; d < activeDay; d++) {
    collectedDays.push(d);
  }

  return {
    coins,
    activeDay,
    collectedDays,
    canClaim,
    nextClaimInSeconds,
    rewardsMap: CHECKIN_REWARDS
  };
}

router.get("/api/rewards/state", async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  try {
    await ensurePremiumColumns();
    const tokenUser = getBearerUser(req);
    if (!tokenUser) {
      return res.json({
        ok: true,
        loggedIn: false,
        coins: 0,
        activeDay: 1,
        collectedDays: [],
        canClaim: false,
        nextClaimInSeconds: 0,
        rewardsMap: CHECKIN_REWARDS,
        tier: "free",
        unlimitedPlays: false,
        adFree: false,
        hdUnlocked: false,
        downloadsUnlocked: false
      });
    }

    const r = await pool.query(
      "SELECT id, coins, checkin_day, last_checkin_at, premium_plan, premium_until, all_access_until, starter_until FROM users WHERE id = $1",
      [tokenUser.id]
    );
    if (r.rowCount === 0) {
      return res.json({
        ok: true,
        loggedIn: false,
        coins: 0,
        activeDay: 1,
        collectedDays: [],
        canClaim: false,
        nextClaimInSeconds: 0,
        rewardsMap: CHECKIN_REWARDS,
        tier: "free",
        unlimitedPlays: false,
        adFree: false,
        hdUnlocked: false,
        downloadsUnlocked: false
      });
    }

    const row = r.rows[0];
    const state = computeCheckinState(row);
    const ent = getEffectiveEntitlements(row);

    return res.json({
      ok: true,
      loggedIn: true,
      ...state,
      ...ent
    });
  } catch (e) {
    logLine(`REWARDS state error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to fetch reward state" });
  }
});

router.post("/api/rewards/checkin", async (req, res) => {
  const tokenUser = getBearerUser(req);
  if (!tokenUser) {
    return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to claim daily reward." });
  }

  const client = await pool.connect();
  try {
    await ensurePremiumColumns();
    await client.query("BEGIN");
    const r = await client.query(
      "SELECT id, coins, checkin_day, last_checkin_at FROM users WHERE id = $1 FOR UPDATE",
      [tokenUser.id]
    );
    if (r.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to claim daily reward." });
    }

    const row = r.rows[0];
    const state = computeCheckinState(row);

    if (!state.canClaim) {
      await client.query("ROLLBACK");
      const hrs = Math.floor(state.nextClaimInSeconds / 3600);
      const mins = Math.ceil((state.nextClaimInSeconds % 3600) / 60);
      return res.status(429).json({
        ok: false,
        error: `Next check-in opens in ${hrs}h ${mins}m`,
        nextClaimInSeconds: state.nextClaimInSeconds
      });
    }

    const claimedDay = state.activeDay;
    const rewardCoins = CHECKIN_REWARDS[claimedDay] || 1;
    const nextDay = claimedDay >= 7 ? 1 : claimedDay + 1;

    const upd = await client.query(
      `UPDATE users
       SET coins = COALESCE(coins, 0) + $1,
           checkin_day = $2,
           last_checkin_at = NOW()
       WHERE id = $3
       RETURNING id, coins, checkin_day, last_checkin_at, premium_plan, premium_until, all_access_until, starter_until`,
      [rewardCoins, nextDay, tokenUser.id]
    );

    await client.query("COMMIT");
    const updatedRow = upd.rows[0];
    const newState = computeCheckinState(updatedRow);
    const ent = getEffectiveEntitlements(updatedRow);
    const collectedForDisplay = [];
    for (let d = 1; d <= claimedDay; d++) collectedForDisplay.push(d);

    logLine(`REWARDS CHECKIN user=${tokenUser.id} day=${claimedDay} +${rewardCoins} coins -> total=${newState.coins}`);
    return res.json({
      ok: true,
      loggedIn: true,
      claimedDay,
      addedCoins: rewardCoins,
      ...newState,
      ...ent,
      collectedDays: claimedDay === 7 ? [1,2,3,4,5,6,7] : collectedForDisplay
    });
  } catch (e) {
    await client.query("ROLLBACK");
    logLine(`REWARDS checkin error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to claim check-in reward" });
  } finally {
    client.release();
  }
});

router.post("/api/rewards/watch-ad", async (req, res) => {
  const tokenUser = getBearerUser(req);
  if (!tokenUser) {
    return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to earn ad coins." });
  }

  try {
    const upd = await pool.query(
      "UPDATE users SET coins = COALESCE(coins, 0) + 5 WHERE id = $1 RETURNING coins",
      [tokenUser.id]
    );
    if (upd.rowCount === 0) {
      return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to earn ad coins." });
    }
    const coins = Number(upd.rows[0].coins || 0);
    logLine(`REWARDS WATCH_AD user=${tokenUser.id} +5 coins -> total=${coins}`);
    return res.json({ ok: true, addedCoins: 5, coins });
  } catch (e) {
    logLine(`REWARDS watch-ad error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to credit ad coins" });
  }
});

router.post("/api/rewards/redeem", async (req, res) => {
  const tokenUser = getBearerUser(req);
  if (!tokenUser) {
    return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to redeem premium." });
  }

  const planKey = String(req.body?.plan || "").trim();
  const plan = REDEEM_PLANS[planKey];
  if (!plan) {
    return res.status(400).json({ ok: false, error: "Invalid plan selected" });
  }

  const client = await pool.connect();
  try {
    await ensurePremiumColumns();
    await client.query("BEGIN");
    const r = await client.query(
      "SELECT id, coins, premium_plan, premium_until, all_access_until, starter_until FROM users WHERE id = $1 FOR UPDATE",
      [tokenUser.id]
    );
    if (r.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(401).json({ ok: false, requireLogin: true, error: "Login first to redeem premium." });
    }

    const row = r.rows[0];
    const currentCoins = Number(row.coins || 0);
    if (currentCoins < plan.cost) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        error: `Not enough coins! You need ${plan.cost} coins (you have ${currentCoins}).`
      });
    }

    const now = Date.now();
    const curAllAccess = row.all_access_until ? new Date(row.all_access_until).getTime() : 0;
    const curStarter = row.starter_until ? new Date(row.starter_until).getTime() : 0;

    let newAllAccessMs = curAllAccess > now ? curAllAccess : 0;
    let newStarterMs = curStarter > now ? curStarter : 0;

    if (plan.tier === "all_access") {
      // Extend all-access duration; if starter was already queued after old all_access, shift starter forward so it isn't lost!
      const prevBase = Math.max(now, newAllAccessMs);
      const addedMs = plan.hours * 3600 * 1000;
      newAllAccessMs = prevBase + addedMs;
      if (newStarterMs > prevBase) {
        const remainingStarterMs = newStarterMs - prevBase;
        newStarterMs = newAllAccessMs + remainingStarterMs;
      } else if (newStarterMs > now) {
        const remainingStarterMs = newStarterMs - now;
        newStarterMs = newAllAccessMs + remainingStarterMs;
      }
    } else {
      // Starter 24h queues AFTER any active all_access_until (or extends existing starter_until)
      const starterBase = Math.max(now, newAllAccessMs, newStarterMs);
      newStarterMs = starterBase + plan.hours * 3600 * 1000;
    }

    const maxUntilMs = Math.max(newAllAccessMs, newStarterMs);
    const activePlanLabel = newAllAccessMs > now
      ? (plan.tier === "all_access" ? plan.name : (row.premium_plan && row.premium_plan !== "Starter Pass" ? row.premium_plan : "All-Access Pro"))
      : "Starter Pass";

    const upd = await client.query(
      `UPDATE users
       SET coins = coins - $1,
           premium_plan = $2,
           premium_until = $3,
           all_access_until = $4,
           starter_until = $5
       WHERE id = $6
       RETURNING coins, premium_plan, premium_until, all_access_until, starter_until`,
      [
        plan.cost,
        activePlanLabel,
        new Date(maxUntilMs).toISOString(),
        newAllAccessMs > now ? new Date(newAllAccessMs).toISOString() : null,
        newStarterMs > now ? new Date(newStarterMs).toISOString() : null,
        tokenUser.id
      ]
    );

    await client.query("COMMIT");
    const updated = upd.rows[0];
    const ent = getEffectiveEntitlements(updated);
    logLine(`REWARDS REDEEM user=${tokenUser.id} plan=${plan.name} tier=${plan.tier} cost=${plan.cost} -> left=${updated.coins}`);
    return res.json({
      ok: true,
      coins: Number(updated.coins || 0),
      ...ent
    });
  } catch (e) {
    await client.query("ROLLBACK");
    logLine(`REWARDS redeem error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Unable to redeem plan" });
  } finally {
    client.release();
  }
});

module.exports = router;
