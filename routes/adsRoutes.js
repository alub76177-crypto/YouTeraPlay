const express = require("express");
const crypto = require("crypto");
const E = require("../config/env");
const ads = require("../services/adService");
const { logLine } = require("../utils/helpers");

const router = express.Router();

router.get("/api/ads/config", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, ...ads.publicConfig() });
});

router.post("/api/ads/start", async (req, res) => {
  try {
    const r = await ads.startSession(req, String(req.body?.purpose || "play"));
    return res.status(r.status || 200).json(r);
  } catch (e) {
    logLine(`ADS start error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Ad start nahi ho paya" });
  }
});

router.post("/api/ads/complete", async (req, res) => {
  try {
    const r = await ads.completeSession(req, req.body?.nonce);
    return res.status(r.status || 200).json(r);
  } catch (e) {
    logLine(`ADS complete error: ${e.message}`);
    return res.status(500).json({ ok: false, error: "Ad verify nahi ho paya" });
  }
});

// Ad network ka server-to-server callback (AD_VERIFY_MODE=postback ke liye)
router.all("/api/ads/postback", async (req, res) => {
  if (!E.AD_POSTBACK_SECRET) return res.status(503).json({ ok: false, error: "Postback not configured" });
  const key = String(req.query?.key || req.body?.key || "");
  const a = Buffer.from(key);
  const b = Buffer.from(E.AD_POSTBACK_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ ok: false, error: "Forbidden" });
  }
  try {
    const ok = await ads.markPostback(req.query?.nonce || req.body?.nonce);
    return res.json({ ok });
  } catch (e) {
    logLine(`ADS postback error: ${e.message}`);
    return res.status(500).json({ ok: false });
  }
});

module.exports = router;