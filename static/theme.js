(function () {
  const THEME_KEY = "ytp_theme";

  function applyTheme(mode) {
    const isLight = mode === "light";
    document.body.classList.toggle("light-theme", isLight);

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", isLight ? "#ffffff" : "#090914");
    }

    const btn = document.getElementById("appearanceToggleBtn");
    if (btn) {
      btn.classList.toggle("is-dark", !isLight);
      btn.setAttribute("aria-pressed", String(!isLight));
    }
  }

  const saved = localStorage.getItem(THEME_KEY) || "dark";
  applyTheme(saved);

  document.addEventListener("DOMContentLoaded", () => {
    applyTheme(localStorage.getItem(THEME_KEY) || "dark");
    const btn = document.getElementById("appearanceToggleBtn");
    if (btn) {
      btn.addEventListener("click", () => {
        const nextMode = document.body.classList.contains("light-theme") ? "dark" : "light";
        localStorage.setItem(THEME_KEY, nextMode);
        applyTheme(nextMode);
      });
    }
  });
})();
