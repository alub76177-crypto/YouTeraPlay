/*
 * YouTeraPlay Ads overlay
 * Use: const r = await window.YTPAds.run("play" | "coins");
 *   play  -> { ok:true, ad_pass }            (1 video play ke liye)
 *   coins -> { ok:true, added_coins, coins } (rewards page)
 *   fail  -> { ok:false, error }
 * Ad URL / type / seconds server ke .env se aate hain (AD_URL, AD_TYPE, AD_MIN_SECONDS).
 */
(function () {
  if (window.YTPAds) return;

  const TOKEN_KEY = "ytp_auth_token";
  const DEV_KEY = "ytp_device_id";

  function headers(extra) {
    const h = Object.assign({}, extra || {});
    try {
      const t = localStorage.getItem(TOKEN_KEY);
      if (t) h.Authorization = "Bearer " + t;
      const d = localStorage.getItem(DEV_KEY);
      if (d) h["X-Device-Id"] = d;
    } catch (_) {}
    return h;
  }

  async function post(path, body) {
    const r = await fetch(path, {
      method: "POST",
      headers: headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body || {})
    });
    const d = await r.json().catch(() => ({}));
    d.status = r.status;
    return d;
  }

  let cfgCache = null;
  async function getConfig() {
    if (cfgCache && Date.now() - cfgCache.t < 60000) return cfgCache.v;
    let v = { enabled: false };
    try {
      const r = await fetch("/api/ads/config", { cache: "no-store" });
      const d = await r.json();
      if (d && d.ok) v = d;
    } catch (_) {}
    cfgCache = { t: Date.now(), v };
    return v;
  }

  function injectStyle() {
    if (document.getElementById("ytpAdsStyle")) return;
    const st = document.createElement("style");
    st.id = "ytpAdsStyle";
    st.textContent = `
      .ytp-ad-back{position:fixed;top:0;left:0;right:0;bottom:0;width:100vw;height:100vh;height:100dvh;z-index:2147483000;background:#000;display:flex;margin:0;padding:0}
      .ytp-ad-card{width:100%;height:100%;background:#000;color:#e2e8f0;display:flex;flex-direction:column;border:0;border-radius:0;overflow:hidden}
      .ytp-ad-head{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;padding-top:calc(10px + env(safe-area-inset-top,0px));font-size:.85rem;background:rgba(15,23,42,.92)}
      .ytp-ad-tag{background:#334155;border-radius:6px;padding:2px 8px;font-size:.72rem;letter-spacing:.04em}
      .ytp-ad-x{background:transparent;border:1px solid rgba(148,163,184,.35);color:inherit;border-radius:8px;padding:4px 10px;cursor:pointer}
      .ytp-ad-slot{position:relative;flex:1 1 auto;min-height:0;width:100%;background:#000}
      .ytp-ad-slot iframe,.ytp-ad-slot video{position:absolute;top:0;left:0;width:100%;height:100%;border:0;background:#000}
      .ytp-ad-slot video{object-fit:contain}
      .ytp-ad-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 14px;padding-bottom:calc(12px + env(safe-area-inset-bottom,0px));background:rgba(15,23,42,.92)}
      .ytp-ad-msg{font-size:.85rem;color:#94a3b8}
      .ytp-ad-go{background:linear-gradient(135deg,#7c3aed,#a855f7);color:#fff;border:0;border-radius:10px;padding:9px 18px;font-weight:600;cursor:pointer}
      .ytp-ad-go[disabled]{opacity:.45;cursor:not-allowed}
    `;
    document.head.appendChild(st);
  }

  function slotUrl(cfg, nonce) {
    let u = cfg.url || "";
    if (u.indexOf("{nonce}") !== -1) return u.replace("{nonce}", encodeURIComponent(nonce));
    if (cfg.verify_mode === "postback") {
      u += (u.indexOf("?") === -1 ? "?" : "&") + "nonce=" + encodeURIComponent(nonce);
    }
    return u;
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async function run(purpose) {
    purpose = purpose === "coins" ? "coins" : "play";
    const cfg = await getConfig();
    if (!cfg.enabled) return { ok: false, error: "Ads abhi available nahi hain. Jaldi aa raha hai!" };

    const start = await post("/api/ads/start", { purpose });
    if (!start.ok) {
      return { ok: false, error: start.error || "Ad start nahi ho paya.", status: start.status, requireLogin: start.requireLogin };
    }
    const nonce = start.nonce;
    const minSec = Number(start.min_seconds || cfg.min_seconds || 15);

    injectStyle();
    return new Promise((resolve) => {
      const back = document.createElement("div");
      back.className = "ytp-ad-back";
      const card = document.createElement("div");
      card.className = "ytp-ad-card";

      const head = document.createElement("div");
      head.className = "ytp-ad-head";
      const tag = document.createElement("span");
      tag.className = "ytp-ad-tag";
      tag.textContent = "ADVERTISEMENT";
      const x = document.createElement("button");
      x.type = "button";
      x.className = "ytp-ad-x";
      x.textContent = "Close";
      head.appendChild(tag);
      head.appendChild(x);

      const slot = document.createElement("div");
      slot.className = "ytp-ad-slot";
      if (cfg.type === "video") {
        const v = document.createElement("video");
        v.src = cfg.url;
        v.autoplay = true;
        v.muted = true;
        v.playsInline = true;
        v.loop = true;
        v.setAttribute("playsinline", "");
        if (cfg.click_url) {
          v.style.cursor = "pointer";
          v.addEventListener("click", () => window.open(cfg.click_url, "_blank", "noopener,noreferrer"));
        }
        slot.appendChild(v);
      } else {
        const f = document.createElement("iframe");
        // allow-same-origin jaan-boojh kar nahi diya: ad script hamare localStorage/token tak nahi pahunch sakta
        f.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms");
        f.setAttribute("referrerpolicy", "no-referrer");
        f.src = slotUrl(cfg, nonce);
        slot.appendChild(f);
      }

      const foot = document.createElement("div");
      foot.className = "ytp-ad-foot";
      const msg = document.createElement("span");
      msg.className = "ytp-ad-msg";
      const go = document.createElement("button");
      go.type = "button";
      go.className = "ytp-ad-go";
      go.disabled = true;
      go.textContent = "Continue";
      foot.appendChild(msg);
      foot.appendChild(go);

      card.appendChild(head);
      card.appendChild(slot);
      card.appendChild(foot);
      back.appendChild(card);
      document.body.appendChild(back);
      // Browser ka real fullscreen bhi try karte hain (player pehle se fullscreen ho to ad uske upar dikhe)
      try {
        if (back.requestFullscreen) back.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
      } catch (_) {}

      let left = minSec;
      let done = false;
      let busy = false;
      msg.textContent = "You can continue in " + left + "s";
      const timer = setInterval(() => {
        left -= 1;
        if (left > 0) {
          msg.textContent = "You can continue in " + left + "s";
        } else {
          clearInterval(timer);
          msg.textContent = "Thanks! Tap Continue.";
          go.disabled = false;
        }
      }, 1000);

      function finish(result) {
        if (done) return;
        done = true;
        clearInterval(timer);
        try {
          if (document.fullscreenElement === back && document.exitFullscreen) document.exitFullscreen().catch(() => {});
        } catch (_) {}
        back.remove();
        resolve(result);
      }

      x.addEventListener("click", () => finish({ ok: false, error: "Ad poora dekhna zaroori hai." }));

      go.addEventListener("click", async () => {
        if (busy || done) return;
        busy = true;
        go.disabled = true;
        msg.textContent = "Verifying...";
        try {
          // postback mode mein ad network ke callback ka intezaar (max ~30s)
          for (let i = 0; i < 15; i++) {
            const r = await post("/api/ads/complete", { nonce });
            if (r.ok) return finish(r);
            if (r.code === "WAIT_VERIFY" || r.code === "TOO_EARLY") {
              await sleep(Math.max(1, Number(r.wait_seconds || 2)) * 1000);
              continue;
            }
            return finish({ ok: false, error: r.error || "Ad verify nahi hua.", status: r.status, requireLogin: r.requireLogin });
          }
          finish({ ok: false, error: "Ad verify nahi ho paya. Dobara try karein." });
        } catch (e) {
          finish({ ok: false, error: "Network error. Dobara try karein." });
        }
      });
    });
  }

  window.YTPAds = { run, getConfig };
})();
