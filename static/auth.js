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
  function renderAuthState(user) {
    if (user && user.username) {
      authBtn.style.display = "none";
      avatarWrap.style.display = "inline-flex";
      const firstChar = String(user.username).trim().charAt(0).toUpperCase() || "U";
      avatarLetter.textContent = firstChar;
      menuUsername.textContent = user.username;
      menuEmail.textContent = user.email || "";
    } else {
      avatarWrap.style.display = "none";
      avatarMenu.classList.remove("open");
      authBtn.style.display = "inline-flex";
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
