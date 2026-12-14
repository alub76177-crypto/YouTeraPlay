(function () {
  if (!window.__ytpHistoryFetchHooked) {
    window.__ytpHistoryFetchHooked = true;
    const _origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const res = await _origFetch(input, init);
      try {
        const reqUrl = typeof input === "string" ? input : (input && input.url) || "";
        if (reqUrl.includes("/create") || reqUrl.includes("/api/quota/record")) {
          const tok = localStorage.getItem("ytp_auth_token");
          if (tok && res.ok) {
            res.clone().json().then((data) => {
              let surl = data && data.surl ? String(data.surl).trim() : "";
              if (!surl) {
                const uEl = document.getElementById("videoUrl");
                const m1 = uEl && String(uEl.value || "").match(/\/s\/([A-Za-z0-9_-]+)/);
                const m2 = location.search.match(/[?&]v=([A-Za-z0-9_-]+)/);
                surl = (m1 && m1[1]) || (m2 && m2[1]) || "";
              }
              if (surl) {
                _origFetch("/api/history", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
                  body: JSON.stringify({ surl })
                }).catch(() => {});
              }
            }).catch(() => {});
          }
        }
      } catch (_) {}
      return res;
    };
  }

    const TOKEN_KEY = "ytp_auth_token";
  const USER_KEY = "ytp_auth_user";
  const DEV_KEY = "ytp_device_id";

    function getBrowserFingerprint() {
    try {
      const parts = [
        navigator.platform || "",
        navigator.language || "",
        screen.width + "x" + screen.height + "x" + screen.colorDepth,
        Intl.DateTimeFormat().resolvedOptions().timeZone || "",
        navigator.hardwareConcurrency || "",
        navigator.deviceMemory || ""
      ];
      return parts.join("|");
    } catch {
      return "fp_fallback";
    }
  }

  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEV_KEY);
      if (!id) {
        const m = document.cookie.match(/(?:^|;\s*)ytp_did=([^;]+)/);
        if (m) id = decodeURIComponent(m[1]);
      }
      if (!id) {
        id = "dev_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      }
      localStorage.setItem(DEV_KEY, id);
      document.cookie = "ytp_did=" + encodeURIComponent(id) + "; path=/; max-age=31536000; SameSite=Lax";
      return id;
    } catch {
      return "dev_fallback";
    }
  }

  function authHeaders(extra = {}) {
    const h = { "X-Device-Id": getDeviceId(), "X-Browser-Fp": getBrowserFingerprint(), ...extra };
    try {
      const tok = localStorage.getItem(TOKEN_KEY);
      if (tok) h["Authorization"] = "Bearer " + tok;
    } catch {}
    return h;
  }

  function isLoggedIn() {
    try {
      return Boolean(localStorage.getItem(TOKEN_KEY) && localStorage.getItem(USER_KEY));
    } catch {
      return false;
    }
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    const remS = s % 60;
    return `${m}m ${remS}s`;
  }

    const STATE_CACHE_KEY = "ytp_quota_state_v1";

  function loadCachedState() {
    try {
      const raw = localStorage.getItem(STATE_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const expectedRole = isLoggedIn() ? "user" : "guest";
      if (parsed && parsed.role === expectedRole && typeof parsed.used === "number") {
        return parsed;
      }
    } catch {}
    return null;
  }

  function saveCachedState(s) {
    try {
      localStorage.setItem(STATE_CACHE_KEY, JSON.stringify(s));
    } catch {}
  }

  let state = loadCachedState() || {
    role: isLoggedIn() ? "user" : "guest",
    used: 0,
    limit: isLoggedIn() ? 35 : 10,
    remaining: isLoggedIn() ? 35 : 10,
    exceeded: false,
    reset_in_seconds: 0
  };

  function openLoginModal() {
    if (typeof window.openAuthModal === "function") {
      window.openAuthModal("login");
      return;
    }
    const modal = document.getElementById("authModal");
    if (modal) {
      modal.classList.add("open");
      return;
    }
    window.location.href = "/?login=1";
  }

  function injectStyles() {
    if (document.getElementById("ytpQuotaStyles")) return;
    const style = document.createElement("style");
    style.id = "ytpQuotaStyles";
    style.textContent = `
      .guest-quota-card {
        max-width: 720px;
        margin: 18px auto 0;
        padding: 18px 20px;
        border-radius: 16px;
        background: #131324;
        border: 1px solid #262640;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .guest-quota-top {
        display: flex;
        align-items: center;
        gap: 14px;
      }
      .guest-quota-icon {
        width: 44px;
        height: 44px;
        border-radius: 50%;
        background: linear-gradient(135deg, #8b5cf6, #6d28d9);
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        box-shadow: 0 4px 14px rgba(124, 58, 237, 0.35);
      }
      .guest-quota-info h4 {
        margin: 0;
        font-size: 1.02rem;
        font-weight: 700;
        color: #f8fafc;
      }
      .guest-quota-info p {
        margin: 3px 0 0;
        font-size: 0.86rem;
        font-weight: 500;
        color: #a78bfa;
      }
      .guest-quota-actions {
        display: flex;
        justify-content: center;
      }
      .guest-login-cta {
        width: 100%;
        max-width: 260px;
        padding: 11px 20px;
        border: none;
        border-radius: 12px;
        background: linear-gradient(135deg, #4f46e5, #3b82f6);
        color: #ffffff;
        font-size: 0.94rem;
        font-weight: 700;
        cursor: pointer;
        box-shadow: 0 6px 18px rgba(59, 130, 246, 0.32);
        transition: transform 0.15s ease, opacity 0.15s ease;
      }
      .guest-login-cta:active { transform: scale(0.98); }

      body.light-theme .guest-quota-card {
        background: #ffffff;
        border-color: #e2e8f0;
        box-shadow: 0 6px 20px rgba(15, 23, 42, 0.06);
      }
      body.light-theme .guest-quota-info h4 { color: #1e293b; }
      body.light-theme .guest-quota-info p { color: #6366f1; }

      /* Limit Pop-up Modal */
      .quota-popup-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.72);
        backdrop-filter: blur(4px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
        z-index: 2200;
      }
      .quota-popup-backdrop.open { display: flex; }
      .quota-popup-card {
        width: 100%;
        max-width: 390px;
        background: #141428;
        border: 1px solid #2d2d4a;
        border-radius: 18px;
        padding: 22px 20px;
        text-align: center;
        color: #f8fafc;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.6);
      }
      body.light-theme .quota-popup-card {
        background: #ffffff;
        border-color: #cbd5e1;
        color: #0f172a;
      }
      .quota-popup-card h3 { margin: 8px 0 6px; font-size: 1.15rem; }
      .quota-popup-card p { margin: 0 0 16px; font-size: 0.9rem; color: #94a3b8; line-height: 1.5; }
      body.light-theme .quota-popup-card p { color: #475569; }
      .quota-popup-btns { display: flex; flex-direction: column; gap: 10px; align-items: center; }
      .quota-popup-close {
        background: transparent;
        border: 1px solid rgba(148, 163, 184, 0.35);
        color: inherit;
        padding: 8px 18px;
        border-radius: 10px;
        font-size: 0.85rem;
        cursor: pointer;
      }
    `;
    document.head.appendChild(style);
  }

  function ensurePopupDom() {
    if (document.getElementById("quotaLimitPopup")) return;
    const div = document.createElement("div");
    div.id = "quotaLimitPopup";
    div.className = "quota-popup-backdrop";
    div.innerHTML = `
      <div class="quota-popup-card">
        <div class="guest-quota-icon" style="margin:0 auto;">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
          </svg>
        </div>
        <h3 id="quotaPopupTitle">Guest Limit Reached (10/10)</h3>
        <p id="quotaPopupDesc">You have used all 10 guest video plays. Login or create a free account for unlimited access, or wait for the 6-hour reset.</p>
        <div class="quota-popup-btns">
          <button type="button" class="guest-login-cta" id="quotaPopupLoginBtn">Login for Unlimited</button>
          <button type="button" class="quota-popup-close" id="quotaPopupCloseBtn">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(div);
    document.getElementById("quotaPopupLoginBtn").addEventListener("click", () => {
      div.classList.remove("open");
      openLoginModal();
    });
    document.getElementById("quotaPopupCloseBtn").addEventListener("click", () => {
      div.classList.remove("open");
    });
    div.addEventListener("click", (e) => {
      if (e.target === div) div.classList.remove("open");
    });
  }

  function showLimitPopup(customState) {
    const s = customState || state;
    ensurePopupDom();
    const titleEl = document.getElementById("quotaPopupTitle");
    const descEl = document.getElementById("quotaPopupDesc");
    const loginBtn = document.getElementById("quotaPopupLoginBtn");

    if (s.role === "user") {
      titleEl.textContent = "Too Many Requests";
      descEl.textContent = `Too many requests, please try again later. Resets in ${formatCountdown(s.reset_in_seconds)}.`;
      loginBtn.style.display = "none";
    } else {
      titleEl.textContent = `Guest Limit Reached (${s.used}/${s.limit})`;
      descEl.textContent = `You have played ${s.used}/${s.limit} guest videos. Resets in ${formatCountdown(s.reset_in_seconds)}.`;
      loginBtn.style.display = "inline-block";
    }
    document.getElementById("quotaLimitPopup").classList.add("open");
  }

  function renderGuestCard() {
    const wrap = document.getElementById("guestQuotaCardWrap");
    if (!wrap) return;
    if (isLoggedIn() || state.role === "user") {
      wrap.innerHTML = "";
      return;
    }
    wrap.innerHTML = `
      <div class="guest-quota-card">
        <div class="guest-quota-top">
          <div class="guest-quota-icon">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
            </svg>
          </div>
          <div class="guest-quota-info">
            <h4>Guest Limit: ${state.used}/${state.limit} plays</h4>
            <p id="guestQuotaCountdown">${state.used > 0 && state.reset_in_seconds > 0 ? state.remaining + " left • Resets in " + formatCountdown(state.reset_in_seconds) : state.remaining + " plays remaining"}</p>
          </div>
        </div>
        <div class="guest-quota-actions">
          <button type="button" class="guest-login-cta" id="guestCardLoginBtn">Login for Unlimited</button>
        </div>
      </div>
    `;
    const btn = document.getElementById("guestCardLoginBtn");
    if (btn) btn.addEventListener("click", openLoginModal);
  }

  async function refreshStatus() {
    try {
      const r = await fetch("/api/quota/status?_t=" + Date.now(), {
        cache: "no-store",
        headers: authHeaders()
      });
      const data = await r.json();
      if (data && data.ok) {
        state = data;
        saveCachedState(state);
        renderGuestCard();
      }
    } catch {}
    return state;
  }

  async function canPlay() {
    const s = await refreshStatus();
    if (s.exceeded) {
      // Ads on hon to block nahi karte: /create par ad dikhaya jayega (har play se pehle)
      if (s.ads_enabled) return true;
      showLimitPopup(s);
      return false;
    }
    return true;
  }

  let lastRecordedSurl = "";

  async function recordSuccess(surl) {
    const clean = String(surl || "").trim();
    let histSurl = clean;
    if (!histSurl) {
      const uEl = document.getElementById("videoUrl");
      const m = uEl && String(uEl.value || "").match(/\/s\/([A-Za-z0-9_-]+)/);
      if (m) histSurl = m[1];
    }
    if (histSurl && getToken()) {
      fetch("/api/history", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ surl: histSurl })
      }).catch(() => {});
    }
    if (clean && clean === lastRecordedSurl && state.used > 0) return;
    try {
      const r = await fetch("/api/quota/record", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ surl: surl || "" })
      });
      const data = await r.json();
      if (data && data.ok) {
        if (clean) lastRecordedSurl = clean;
        state = data;
        saveCachedState(state);
        renderGuestCard();
      }
    } catch {}
  }

  // Live countdown ticker every second
  setInterval(() => {
    if (state.used > 0 && state.reset_in_seconds > 0) {
      state.reset_in_seconds -= 1;
      const el = document.getElementById("guestQuotaCountdown");
      if (el) el.textContent = `${state.remaining} left • Resets in ${formatCountdown(state.reset_in_seconds)}`;
      if (state.reset_in_seconds === 0) refreshStatus();
    }
  }, 1000);

  window.YTPQuota = {
    getDeviceId,
    authHeaders,
    refreshStatus,
    canPlay,
    recordSuccess,
    showLimitPopup,
    getState: () => state
  };

  window.addEventListener("pageshow", () => { refreshStatus(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshStatus(); });

  document.addEventListener("DOMContentLoaded", () => {
    injectStyles();
    renderGuestCard();
    refreshStatus();
    if (new URLSearchParams(location.search).get("login") === "1") {
      openLoginModal();
    }
  });
})();
