(function () {
  const TOKEN_KEY = "ytp_auth_token";
  const USER_KEY = "ytp_auth_user";

  const authBtn = document.getElementById("headerAuthBtn");
  const avatarWrap = document.getElementById("headerAvatarWrap");
  const avatarBtn = document.getElementById("headerAvatarBtn");
  const avatarLetter = document.getElementById("headerAvatarLetter");
  const avatarMenu = document.getElementById("avatarDropdownMenu");
  const menuUsername = document.getElementById("menuUsername");
  const menuEmail = document.getElementById("menuEmail");
  const logoutBtn = document.getElementById("logoutBtn");

  const modal = document.getElementById("authModal");
  const modalClose = document.getElementById("authModalClose");
  const tabLogin = document.getElementById("tabLogin");
  const tabSignup = document.getElementById("tabSignup");
  const loginForm = document.getElementById("loginForm");
  const signupForm = document.getElementById("signupForm");
  const authError = document.getElementById("authErrorBox");

  function setError(msg) {
    if (!msg) {
      authError.style.display = "none";
      authError.textContent = "";
    } else {
      authError.style.display = "block";
      authError.textContent = msg;
    }
  }

  function switchTab(mode) {
    setError("");
    if (mode === "signup") {
      tabSignup.classList.add("active");
      tabLogin.classList.remove("active");
      signupForm.style.display = "flex";
      loginForm.style.display = "none";
    } else {
      tabLogin.classList.add("active");
      tabSignup.classList.remove("active");
      loginForm.style.display = "flex";
      signupForm.style.display = "none";
    }
  }

  function openModal(mode = "login") {
    switchTab(mode);
    modal.classList.add("open");
  }

  function closeModal() {
    modal.classList.remove("open");
    setError("");
  }

  window.openAuthModal = openModal;

  let currentPremUntil = null;

  function ensureGlobalPremiumStyles() {
    if (document.getElementById("ytpGlobalPremiumStyle")) return;
    const st = document.createElement("style");
    st.id = "ytpGlobalPremiumStyle";
    st.textContent = `
      #headerAvatarWrap { position: relative; }
      #headerAvatarBtn.is-premium-avatar {
        border: 2.5px solid #fbbf24 !important;
        box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.32), 0 0 18px rgba(245, 158, 11, 0.78) !important;
      }
      #headerAvatarWrap .ytp-global-crown {
        display: none;
        position: absolute;
        top: -11px;
        left: 50%;
        transform: translateX(-50%) rotate(-4deg);
        width: 21px;
        height: 21px;
        pointer-events: none;
        filter: drop-shadow(0 2px 5px rgba(245, 158, 11, 0.9));
        z-index: 6;
      }
      #headerAvatarWrap.has-crown .ytp-global-crown {
        display: block;
      }
    `;
    document.head.appendChild(st);
  }

  function ensureHeaderCrownElement() {
    if (!avatarWrap || avatarWrap.querySelector(".ytp-global-crown")) return;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "ytp-global-crown");
    svg.setAttribute("viewBox", "0 0 64 48");
    svg.setAttribute("fill", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = `
      <defs>
        <linearGradient id="ytpGlobalCrownGrad" x1="0" y1="0" x2="64" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#FEF08A"/>
          <stop offset="45%" stop-color="#FBBF24"/>
          <stop offset="100%" stop-color="#D97706"/>
        </linearGradient>
      </defs>
      <path d="M6 38L2 12L19 24L32 6L45 24L62 12L58 38H6Z" fill="url(#ytpGlobalCrownGrad)" stroke="#FFFBEB" stroke-width="2.5" stroke-linejoin="round"/>
      <rect x="6" y="40" width="52" height="5" rx="2.5" fill="url(#ytpGlobalCrownGrad)"/>
      <circle cx="32" cy="5" r="3" fill="#FEF9C3"/>
      <circle cx="2" cy="11" r="2.5" fill="#FEF9C3"/>
      <circle cx="62" cy="11" r="2.5" fill="#FEF9C3"/>
    `;
    avatarWrap.insertBefore(svg, avatarBtn || avatarWrap.firstChild);
  }

  function syncGlobalPremiumRing(untilIso) {
    if (untilIso !== undefined) {
      currentPremUntil = untilIso;
    }
    ensureGlobalPremiumStyles();
    ensureHeaderCrownElement();
    const active = Boolean(currentPremUntil && new Date(currentPremUntil).getTime() > Date.now());
    if (avatarWrap) avatarWrap.classList.toggle("has-crown", active);
    if (avatarBtn) avatarBtn.classList.toggle("is-premium-avatar", active);
    if (!active && currentPremUntil) {
      currentPremUntil = null;
      try {
        const saved = getSavedUser();
        if (saved && saved.premium_until) {
          saved.premium_plan = null;
          saved.premium_until = null;
          localStorage.setItem(USER_KEY, JSON.stringify(saved));
        }
      } catch {}
    }
  }

  window.YTPSetPremiumStatus = function (plan, untilIso) {
    try {
      const saved = getSavedUser();
      if (saved) {
        saved.premium_plan = plan || null;
        saved.premium_until = untilIso || null;
        localStorage.setItem(USER_KEY, JSON.stringify(saved));
      }
    } catch {}
    syncGlobalPremiumRing(untilIso || null);
  };

  setInterval(() => syncGlobalPremiumRing(), 1000);

  function renderAuthState(user) {
    if (user && user.username) {
      authBtn.style.display = "none";
      avatarWrap.style.display = "inline-flex";
      const firstChar = String(user.username).trim().charAt(0).toUpperCase() || "U";
      avatarLetter.textContent = firstChar;
      menuUsername.textContent = user.username;
      menuEmail.textContent = user.email || "";
      syncGlobalPremiumRing(user.premium_until || null);
    } else {
      avatarWrap.style.display = "none";
      avatarMenu.classList.remove("open");
      authBtn.style.display = "inline-flex";
      syncGlobalPremiumRing(null);
    }
    if (window.YTPQuota && typeof window.YTPQuota.refreshStatus === "function") window.YTPQuota.refreshStatus();
    window.dispatchEvent(new CustomEvent("ytp:auth-change", { detail: { user: user || null } }));
  }

  function getSavedUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  // Initial render from storage + background session check
  renderAuthState(getSavedUser());
  const savedToken = localStorage.getItem(TOKEN_KEY);
  if (savedToken) {
    fetch("/api/auth/me", {
      headers: { Authorization: "Bearer " + savedToken }
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.ok && data.user) {
          localStorage.setItem(USER_KEY, JSON.stringify(data.user));
          renderAuthState(data.user);
        } else {
          localStorage.removeItem(TOKEN_KEY);
          localStorage.removeItem(USER_KEY);
          renderAuthState(null);
        }
      })
      .catch(() => {});
  }

  authBtn.addEventListener("click", () => openModal("login"));
  modalClose.addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  tabLogin.addEventListener("click", () => switchTab("login"));
  tabSignup.addEventListener("click", () => switchTab("signup"));

  avatarBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    avatarMenu.classList.toggle("open");
  });

  document.addEventListener("click", (e) => {
    if (!avatarWrap.contains(e.target)) {
      avatarMenu.classList.remove("open");
    }
  });

  logoutBtn.addEventListener("click", () => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    renderAuthState(null);
  });

  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    setError("");
    const email = document.getElementById("loginEmail").value.trim();
    const password = document.getElementById("loginPassword").value;
    const submitBtn = document.getElementById("loginSubmitBtn");
    submitBtn.disabled = true;
    submitBtn.textContent = "Logging in...";

    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password })
      });
      const rawText = await r.text(); let data = {}; try { data = JSON.parse(rawText); } catch { data = { error: "Server error (" + r.status + ")" }; }
      if (!r.ok || !data.ok) {
        setError(data.error || "Invalid login credentials");
      } else {
        localStorage.setItem(TOKEN_KEY, data.token);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        renderAuthState(data.user);
        loginForm.reset();
        closeModal();
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Login";
    }
  });

  signupForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    setError("");
    const username = document.getElementById("signupUsername").value.trim();
    const email = document.getElementById("signupEmail").value.trim();
    const password = document.getElementById("signupPassword").value;
    const confirm_password = document.getElementById("signupConfirmPassword").value;
    const submitBtn = document.getElementById("signupSubmitBtn");
    submitBtn.disabled = true;
    submitBtn.textContent = "Creating account...";

    try {
      const r = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, email, password, confirm_password })
      });
      const rawText = await r.text(); let data = {}; try { data = JSON.parse(rawText); } catch { data = { error: "Server error (" + r.status + ")" }; }
      if (!r.ok || !data.ok) {
        setError(data.error || "Unable to sign up");
      } else {
        localStorage.setItem(TOKEN_KEY, data.token);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        renderAuthState(data.user);
        signupForm.reset();
        closeModal();
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Create Account";
    }
  });
})();
