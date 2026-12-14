/* =========================================================
   Universal Video Player  —  player.js
   - Direct CDN HLS / DASH / MP4 / WebM / MKV / MP3 / TeraBox
   - Zero server video bandwidth (streams directly from CDN)
   - Custom SVG controls (tap to show, auto-hide after 4s)
   - Gestures: seek, volume, brightness, multi-tap skip
   ========================================================= */

const CONFIG = {
    createEndpoint: "/create",          // backend: POST {url} -> {play_url, file}
    proxyEndpoint: "",                  // disabled so video streams directly from TeraBox CDN
    timeout: 20000,                     // ms to wait for a source to become ready
    skipStep: 10,                       // seconds per extra tap
    swipeSeekSpan: 90,                  // full-width swipe = 90 sec
    brightnessMin: 0,
    brightnessMax: 1,
    volumeMax: 2,                       // 2 = up to 200% (boost above 100% uses Web Audio)
    controlsHide: 4000,                 // controls auto-hide after 4 sec of no activity
    speeds: [0.5, 0.75, 1, 1.25, 1.5, 2],
    hlsCdn: "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js",
    dashCdn: "https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js"
};

/* ---------- DOM ---------- */
const video = document.getElementById("videoPlayer");
const input = document.getElementById("videoUrl");
const playButton = document.getElementById("playButton");
const statusBox = document.getElementById("status");
const loading = document.getElementById("loading");
const placeholder = document.getElementById("placeholder");
const title = document.getElementById("videoTitle");
const host = video.parentElement;

video.setAttribute("playsinline", "");
video.setAttribute("webkit-playsinline", "");
video.setAttribute("x5-playsinline", "");           // Android WebView (X5)
video.setAttribute("controlsList", "nodownload");
video.preload = "auto";
video.controls = false;                              // native controls OFF, custom SVG controls ON

let hls = null;
let vLevel = 1;   // current volume level 0..CONFIG.volumeMax (declared early: the UI renders before the volume section)
let dash = null;
let iframeEl = null;
let session = 0;                                     // cancels stale async work
let currentSurl = "";
let countedSession = -1;
const countedSurls = new Set();

/* ---- Quality (1080 / 720 / 480 / 360) ---- */
const QUALS = ["1080", "720", "480", "360"];
let qualityMap = {};      // { "720": "https://.../fast_stream?token=....m3u8", ... }
let curQuality = null;    // "720"
let qBusy = false;

/* =========================================================
   SVG ICONS
   ========================================================= */
const svg = inner =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none">${inner}</svg>`;
const S = `stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;

const ICONS = {
    play: svg(`<path d="M7 4.8C7 4.05 7.82 3.59 8.47 3.98L20 10.9C20.63 11.28 20.63 12.72 20 13.1L8.47 20.02C7.82 20.41 7 19.95 7 19.2V4.8Z" fill="currentColor"/>`),
    pause: svg(`<rect x="5" y="3" width="5" height="18" rx="1.5" fill="currentColor"/><rect x="14" y="3" width="5" height="18" rx="1.5" fill="currentColor"/>`),
    replay: svg(`<path d="M12 4.5a7.5 7.5 0 1 1-7.5 7.5" ${S}/><path d="M12 1.5L8.5 4.5L12 7.5" ${S}/>`),
    back10: svg(`<path d="M12 4.5a7.5 7.5 0 1 1-7.07 5" ${S}/><path d="M12 1.5L8.5 4.5L12 7.5" ${S}/><text x="12" y="15.5" font-size="7.5" font-weight="700" text-anchor="middle" fill="currentColor" font-family="system-ui,sans-serif">10</text>`),
    fwd10: svg(`<path d="M12 4.5a7.5 7.5 0 1 0 7.07 5" ${S}/><path d="M12 1.5L15.5 4.5L12 7.5" ${S}/><text x="12" y="15.5" font-size="7.5" font-weight="700" text-anchor="middle" fill="currentColor" font-family="system-ui,sans-serif">10</text>`),
    rewind: svg(`<path d="M20 6.5v11l-8-5.5z" fill="currentColor"/><path d="M11.5 6.5v11l-8-5.5z" fill="currentColor"/>`),
    forward: svg(`<path d="M4 6.5v11l8-5.5z" fill="currentColor"/><path d="M12.5 6.5v11l8-5.5z" fill="currentColor"/>`),
    fullscreen: svg(`<path d="M4 9V5.5C4 4.67 4.67 4 5.5 4H9" ${S}/><path d="M15 4H18.5C19.33 4 20 4.67 20 5.5V9" ${S}/><path d="M20 15V18.5C20 19.33 19.33 20 18.5 20H15" ${S}/><path d="M9 20H5.5C4.67 20 4 19.33 4 18.5V15" ${S}/>`),
    exitFullscreen: svg(`<path d="M9 4V7.5C9 8.33 8.33 9 7.5 9H4" ${S}/><path d="M20 9H16.5C15.67 9 15 8.33 15 7.5V4" ${S}/><path d="M15 20V16.5C15 15.67 15.67 15 16.5 15H20" ${S}/><path d="M4 15H7.5C8.33 15 9 15.67 9 16.5V20" ${S}/>`),
    volumeUp: svg(`<path d="M4 9.5C4 9.22 4.22 9 4.5 9H7.5L12.2 4.9C12.85 4.34 13.8 4.8 13.8 5.65V18.35C13.8 19.2 12.85 19.66 12.2 19.1L7.5 15H4.5C4.22 15 4 14.78 4 14.5V9.5Z" fill="currentColor"/><path d="M16.8 9C17.7 9.8 18.2 10.85 18.2 12C18.2 13.15 17.7 14.2 16.8 15" ${S}/><path d="M19.2 6.5C20.7 7.9 21.5 9.85 21.5 12C21.5 14.15 20.7 16.1 19.2 17.5" ${S}/>`),
    volumeDown: svg(`<path d="M4 9.5C4 9.22 4.22 9 4.5 9H7.5L12.2 4.9C12.85 4.34 13.8 4.8 13.8 5.65V18.35C13.8 19.2 12.85 19.66 12.2 19.1L7.5 15H4.5C4.22 15 4 14.78 4 14.5V9.5Z" fill="currentColor"/><path d="M16.8 9C17.7 9.8 18.2 10.85 18.2 12C18.2 13.15 17.7 14.2 16.8 15" ${S}/>`),
    mute: svg(`<path d="M4 9.5C4 9.22 4.22 9 4.5 9H7.5L12.2 4.9C12.85 4.34 13.8 4.8 13.8 5.65V18.35C13.8 19.2 12.85 19.66 12.2 19.1L7.5 15H4.5C4.22 15 4 14.78 4 14.5V9.5Z" fill="currentColor"/><path d="M16.5 9.5L21 14.5M21 9.5L16.5 14.5" ${S}/>`),
    brightnessUp: svg(`<circle cx="12" cy="12" r="4.5" fill="currentColor"/><path d="M12 2.5V4.5M12 19.5V21.5M2.5 12H4.5M19.5 12H21.5M5.3 5.3L6.7 6.7M17.3 17.3L18.7 18.7M5.3 18.7L6.7 17.3M17.3 6.7L18.7 5.3" ${S}/>`),
    brightnessDown: svg(`<circle cx="12" cy="12" r="3" fill="currentColor"/><path d="M12 4V5.5M12 18.5V20M4 12H5.5M18.5 12H20M6.3 6.3L7.3 7.3M16.7 16.7L17.7 17.7M6.3 17.7L7.3 16.7M16.7 7.3L17.7 6.3" ${S}/>`),
    settings: svg(`<circle cx="12" cy="12" r="3" ${S}/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" ${S}/>`),
    check: svg(`<path d="M5 12.5l4.5 4.5L19 7.5" ${S}/>`),
    pip: svg(`<rect x="3" y="5" width="18" height="14" rx="2.5" ${S}/><rect x="11.5" y="11" width="7" height="5" rx="1" fill="currentColor"/>`)
};

/* ---------- UI helpers ---------- */
function setStatus(message, error = false, html = false) {
    if (html) statusBox.innerHTML = message;
    else statusBox.textContent = message;
    statusBox.style.color = error ? "#fb7185" : "#a78bfa";
}

function setLoading(show) {
    loading.style.display = show ? "flex" : "none";
    playButton.disabled = show;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
}

function fmt(t) {
    if (!isFinite(t)) return "LIVE";
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const mm = String(m).padStart(h ? 2 : 1, "0"), ss = String(s).padStart(2, "0");
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : parseFloat(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode / WebView */ } }
};

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error("Failed to load " + src));
        document.head.appendChild(s);
    });
}

async function ensureHls() {
    if (!window.Hls) await loadScript(CONFIG.hlsCdn);
    return window.Hls;
}
async function ensureDash() {
    if (!window.dashjs) await loadScript(CONFIG.dashCdn);
    return window.dashjs;
}

function fixHost(u) {
    try {
        const x = new URL(u, location.href);
        if (["0.0.0.0", "127.0.0.1", "localhost"].includes(x.hostname)) {
            x.hostname = location.hostname;
            if (location.protocol === "https:") x.protocol = "https:";
        }
        return x.href;
    } catch { return u; }
}

/* =========================================================
   URL detection
   ========================================================= */
function detectType(raw) {
    let u;
    try { u = new URL(raw); } catch { return { kind: "unknown" }; }
    const host_ = u.hostname.replace(/^www\./, "");
    const path = u.pathname.toLowerCase();

    // Embeddable sites (WebView/iframe mode)
    let m;
    if (/(^|\.)youtube\.com$/.test(host_) || host_ === "youtu.be") {
        let id = "";
        if (host_ === "youtu.be") id = u.pathname.slice(1);
        else if (u.pathname.startsWith("/watch")) id = u.searchParams.get("v");
        else if ((m = u.pathname.match(/^\/(embed|shorts|live)\/([\w-]+)/))) id = m[2];
        if (id) return { kind: "embed", src: `https://www.youtube.com/embed/${id}?autoplay=1&playsinline=1` };
    }
    if (host_ === "vimeo.com" && (m = u.pathname.match(/\/(\d+)/)))
        return { kind: "embed", src: `https://player.vimeo.com/video/${m[1]}?autoplay=1` };
    if (host_ === "dailymotion.com" && (m = u.pathname.match(/\/video\/(\w+)/)))
        return { kind: "embed", src: `https://www.dailymotion.com/embed/video/${m[1]}?autoplay=1` };
    if (host_ === "drive.google.com" && (m = u.pathname.match(/\/file\/d\/([\w-]+)/)))
        return { kind: "embed", src: `https://drive.google.com/file/d/${m[1]}/preview` };
    if (host_ === "streamable.com" && (m = u.pathname.match(/^\/(\w+)/)) && m[1] !== "e")
        return { kind: "embed", src: `https://streamable.com/e/${m[1]}` };

    // Direct media files
    if (/\.m3u8?$/.test(path) || /m3u8/.test(u.search)) return { kind: "hls" };
    if (/\.mpd$/.test(path)) return { kind: "dash" };
    if (/\.(mp4|m4v|webm|ogv|ogg|mov|mkv|mp3|m4a|aac|wav|flac|opus|3gp)$/.test(path))
        return { kind: "native" };

    // Share pages that need backend resolving
    if (/(terabox|teraboxurl|1024tera|terasharefile.com|teraboxapp|4funbox|mirrobox|nephobox|momerybox|tibibox|freeterabox|teraboxlink)/i.test(host_))
        return { kind: "resolve" };

    return { kind: "unknown" };
}

function guessTypeFromStream(url) {
    const t = detectType(url);
    return (t.kind === "hls" || t.kind === "dash" || t.kind === "native") ? t.kind : "hls";
}

function nameFromUrl(url) {
    try {
        const last = decodeURIComponent(new URL(url).pathname.split("/").pop() || "");
        return last || "Now Playing";
    } catch { return "Now Playing"; }
}

/* =========================================================
   Engines
   ========================================================= */
function destroyEngines() {
    if (hls) { try { hls.destroy(); } catch { } hls = null; }
    if (dash) { try { dash.reset(); } catch { } dash = null; }
}

function removeIframe() {
    if (iframeEl) { iframeEl.remove(); iframeEl = null; }
    video.style.display = "";
    layer.style.display = "";
    ui.style.display = "";
}

function stopPlayer() {
    session++;
    qualityMap = {}; curQuality = null; qBusy = false;
    if (typeof closeQMenu === "function") closeQMenu();
    if (typeof renderQualityUI === "function") renderQualityUI();
    destroyEngines();
    removeIframe();
    video.pause();
    video.removeAttribute("src");
    video.load();
}

/** Resolves when the source is ready, rejects if it fails. */
function playEngine(url, kind, token) {
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => fail(new Error("Timed out while loading the stream.")), CONFIG.timeout);

        function ok() { if (done) return; done = true; clearTimeout(timer); resolve(); }
        function fail(err) {
            if (done) return;
            done = true; clearTimeout(timer);
            destroyEngines();
            reject(err);
        }

        (async () => {
            try {
                if (kind === "hls") {
                    const Hls = await ensureHls().catch(() => null);
                    if (token !== session) return;

                    if (Hls && Hls.isSupported()) {
                        let netRetry = 0, mediaRetry = 0;
                        hls = new Hls({
                            enableWorker: true,
                            maxBufferLength: 60,
                            lowLatencyMode: false,
                            xhrSetup: function (xhr) {
                                xhr.withCredentials = false;
                            }
                        });
                        hls.loadSource(url);
                        hls.attachMedia(video);
                        hls.on(Hls.Events.MANIFEST_PARSED, ok);
                        hls.on(Hls.Events.ERROR, (_e, data) => {

                            console.log("========== HLS ERROR ==========");
                            console.log("Type:", data.type);
                            console.log("Details:", data.details);
                            console.log("Fatal:", data.fatal);
                            console.log("Fragment:", data.frag?.url);
                            console.log("Response:", data.response);
                            console.log("Network Details:", data.networkDetails);
                            console.log("===============================");

                            if (!data.fatal) return;

                            if (
                                data.type === Hls.ErrorTypes.NETWORK_ERROR &&
                                netRetry++ < 2
                            ) {
                                console.log("Retrying HLS network...");
                                hls.startLoad();
                                return;
                            }

                            if (
                                data.type === Hls.ErrorTypes.MEDIA_ERROR &&
                                mediaRetry++ < 2
                            ) {
                                console.log("Recovering HLS media...");
                                hls.recoverMediaError();
                                return;
                            }

                            const httpCode = data.response?.code || "Unknown";

                            setLoading(false);

                            setStatus(
                                "Playback failed: " + data.details + " | HTTP: " + httpCode,
                                true
                            );

                            if (!done) {
                                fail(new Error("HLS error: " + data.details));
                            }
                        });
                        return;
                    }
                    // Safari / iOS / some WebViews: native HLS
                    if (video.canPlayType("application/vnd.apple.mpegurl")) return nativeLoad(url);
                    return fail(new Error("This browser does not support HLS."));
                }

                if (kind === "dash") {
                    const dashjs = await ensureDash();
                    if (token !== session) return;
                    dash = dashjs.MediaPlayer().create();
                    dash.initialize(video, url, false);
                    dash.on("streamInitialized", ok);
                    dash.on("error", e => fail(new Error("DASH error: " + (e.error && e.error.message || "unknown"))));
                    return;
                }

                nativeLoad(url);
            } catch (err) {
                fail(err);
            }
        })();

        function nativeLoad(src) {
            const onMeta = () => { cleanup(); ok(); };
            const onErr = () => { cleanup(); fail(new Error("Unable to play this media.")); };
            const cleanup = () => {
                video.removeEventListener("loadedmetadata", onMeta);
                video.removeEventListener("error", onErr);
            };
            video.addEventListener("loadedmetadata", onMeta);
            video.addEventListener("error", onErr);
            video.src = src;
            video.load();
        }
    });
}

async function autoplay() {
    brightness = 0.5;
    applyBrightness();
    if (input && input.type !== "hidden") input.value = "";
    try {
        await video.play();
    } catch {
        // Autoplay with sound blocked (mobile / WebView) -> start muted
        try {
            video.muted = true;
            await video.play();
            setStatus("Playing muted. Raise the volume to hear sound.");
        } catch {
            setStatus("Press Play to start the video.");
        }
    }
}

/** Plays directly from CDN URL; rejects if it fails. */
async function tryStream(url, kind, token) {
    const candidates = [url];
    if (CONFIG.proxyEndpoint && !url.startsWith(location.origin))
        candidates.push(CONFIG.proxyEndpoint + encodeURIComponent(url));

    let lastErr;
    for (let i = 0; i < candidates.length; i++) {
        if (token !== session) throw new Error("cancelled");
        destroyEngines();
        video.removeAttribute("src");
        try {
            setStatus(i === 0 ? "Loading player..." : "Retrying through proxy...");
            await playEngine(candidates[i], kind, token);
            return;
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error("Playback failed.");
}

/* ---------- WebView / iframe fallback ---------- */
function showEmbed(src, originalUrl, reason) {
    destroyEngines();
    video.pause();
    video.style.display = "none";
    layer.style.display = "none";
    ui.style.display = "none";
    if (iframeEl) iframeEl.remove();

    iframeEl = document.createElement("iframe");
    iframeEl.src = src;
    iframeEl.allow = "autoplay; fullscreen; picture-in-picture; encrypted-media; accelerometer; gyroscope";
    iframeEl.setAttribute("allowfullscreen", "");
    iframeEl.setAttribute("referrerpolicy", "no-referrer-when-downgrade");
    iframeEl.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;background:#000;z-index:4;";
    host.appendChild(iframeEl);

    setLoading(false);
    placeholder.style.display = "none";
    setStatus(
        (reason ? escapeHtml(reason) + " " : "") +
        `Opened in embedded (WebView) mode. If it stays blank, <a href="${escapeHtml(originalUrl)}" target="_blank" rel="noopener noreferrer" style="color:#a78bfa;text-decoration:underline">open in browser</a>.`,
        false, true
    );
}

function showOpenExternal(url, message) {
    setLoading(false);
    placeholder.style.display = "flex";
    setStatus(
        `${escapeHtml(message)} <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="color:#a78bfa;text-decoration:underline">Open link in browser</a>`,
        true, true
    );
}

/* =========================================================
   Main flow
   ========================================================= */
function scrollToPlayerFrame() {
    const inputBox = document.querySelector(".input-box");
    const header = document.querySelector("header");
    if (!inputBox) return;
    const headerH = header ? header.getBoundingClientRect().height : 56;
    const top = window.scrollY + inputBox.getBoundingClientRect().top - headerH - 12;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
}

/* ---- Ads (limit ke baad har play se pehle) ---- */
function ytpLoadAds() {
    if (window.YTPAds) return Promise.resolve();
    return new Promise((resolve) => {
        const s = document.createElement("script");
        s.src = "/static/ads.js";
        s.onload = () => resolve();
        s.onerror = () => resolve();
        document.head.appendChild(s);
    });
}
async function ytpWatchAd(purpose) {
    await ytpLoadAds();
    if (!window.YTPAds) return null;
    const r = await window.YTPAds.run(purpose);
    return r && r.ok && r.ad_pass ? r.ad_pass : null;
}

async function startPlayer() {
    scrollToPlayerFrame();
    if (window.YTPQuota && !(await window.YTPQuota.canPlay())) {
        return;
    }
    const url = input.value.trim();

    if (!url) return setStatus("Please paste a video link first.", true);
    if (!/^https?:\/\//i.test(url)) return setStatus("Please enter a valid http/https URL.", true);

    stopPlayer();
    const token = session;
    setLoading(true);
    placeholder.style.display = "none";

    const info = detectType(url);

    try {
        /* 1. Embeddable sites */
        if (info.kind === "embed") {
            title.textContent = "Now Playing";
            return showEmbed(info.src, url);
        }

        /* 2. Direct media files / streams */
        if (info.kind === "hls" || info.kind === "dash" || info.kind === "native") {
            title.textContent = nameFromUrl(url);
            try {
                await tryStream(url, info.kind, token);
                if (token !== session) return;
                // Trending/Public page passes the qualities it already knows (no extra request)
                if (window.ytpPreset && window.ytpPreset.qualities)
                    setQualities(window.ytpPreset.qualities, window.ytpPreset.quality, url);
                setLoading(false);
                setStatus("Video is ready to play.");
                return autoplay();
            } catch (e) {
                if (token !== session) return;
                return showEmbed(url, url, "Direct playback failed.");
            }
        }

        /* 3. Share links (TeraBox etc.) or unknown pages -> backend resolver */
        setStatus("Resolving your link...");
        let resolved = null, resolveError = null;
        try {
            let adPass = "";
            let response, data;
            for (let attempt = 0; attempt < 2; attempt++) {
                response = await fetch(CONFIG.createEndpoint, {
                    method: "POST",
                    headers: window.YTPQuota ? window.YTPQuota.authHeaders({ "Content-Type": "application/json" }) : { "Content-Type": "application/json" },
                    body: JSON.stringify(adPass ? { url, ad_pass: adPass } : { url })
                });
                data = await response.json().catch(() => ({}));
                if (data.code !== "AD_REQUIRED") break;
                // Limit khatam: video se pehle ad dikhao, phir ad_pass ke saath dobara try
                setStatus("Limit reached. Please watch a short ad to play this video...");
                adPass = await ytpWatchAd("play");
                if (!adPass) throw new Error("Video chalane ke liye ad poora dekhna hoga.");
            }
            if (data.code === "AD_REQUIRED") throw new Error("Ad verify nahi hua. Dobara try karein.");
            if (data.code === "QUOTA_EXCEEDED") {
                if (window.YTPQuota) {
                    window.YTPQuota.refreshStatus();
                    window.YTPQuota.showLimitPopup(data);
                }
                throw new Error(data.error || "Guest limit reached. Please login for unlimited access.");
            }
            if (!response.ok || !data.play_url) throw new Error(data.error || "Unable to resolve this link.");
            resolved = data;
        } catch (e) {
            resolveError = e;
        }
        if (token !== session) return;

        if (resolved) {
            resolved.play_url = fixHost(resolved.play_url);
            title.textContent = resolved.file || nameFromUrl(resolved.play_url);
            setStatus("Video resolved. Loading player...");
            try {
                await tryStream(resolved.play_url, guessTypeFromStream(resolved.play_url), token);
                if (token !== session) return;
                setQualities(resolved.qualities, resolved.quality, resolved.play_url);
                setLoading(false);
                setStatus("Video is ready to play.");
                return autoplay();
            } catch {
                if (token !== session) return;
                for (const k of ["native", "hls"]) {
                    try {
                        await tryStream(resolved.play_url, k, token);
                        if (token !== session) return;
                        setLoading(false);
                        setStatus("Video is ready to play.");
                        return autoplay();
                    } catch { /* next */ }
                }
                return showEmbed(resolved.play_url, url, "Stream could not be decoded.");
            }
        }

        /* 4. Resolver failed: try the URL itself as a stream, then embed */
        title.textContent = nameFromUrl(url);
        for (const k of ["native", "hls"]) {
            try {
                await tryStream(url, k, token);
                if (token !== session) return;
                setLoading(false);
                setStatus("Video is ready to play.");
                return autoplay();
            } catch { /* next */ }
        }
        if (token !== session) return;

        if (info.kind === "unknown") return showEmbed(url, url, resolveError && resolveError.message);
        return showOpenExternal(url, (resolveError && resolveError.message) || "Unable to play this link.");

    } catch (error) {
        if (token !== session) return;
        setLoading(false);
        placeholder.style.display = "flex";
        setStatus(error.message || "Something went wrong.", true);
    }
}

/* =========================================================
   Styles (gesture layer + custom controls)
   ========================================================= */
const css = document.createElement("style");
css.textContent = `
.pg-layer{position:absolute;inset:0;z-index:5;pointer-events:none;touch-action:auto;
  user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.pg-layer.is-active{pointer-events:auto;touch-action:none}
.pg-hud{position:absolute;top:14%;left:50%;transform:translateX(-50%);min-width:150px;padding:10px 16px;
  border-radius:14px;background:rgba(0,0,0,.65);color:#fff;font:600 15px system-ui,sans-serif;
  text-align:center;opacity:0;pointer-events:none;transition:opacity .15s;z-index:6;backdrop-filter:blur(6px)}
.pg-hud.show{opacity:1}
.pg-hud .pg-row{display:flex;align-items:center;justify-content:center;gap:8px}
.pg-hud svg{width:22px;height:22px;flex:none}
.pg-hud .pg-bar{height:5px;margin-top:8px;border-radius:5px;background:rgba(255,255,255,.25);overflow:hidden}
.pg-hud .pg-bar i{display:block;height:100%;width:0;background:#a78bfa;border-radius:5px}
.pg-skip{position:absolute;top:0;bottom:0;width:38%;display:flex;align-items:center;justify-content:center;
  flex-direction:column;gap:4px;color:#fff;font:700 16px system-ui,sans-serif;background:rgba(255,255,255,.14);
  opacity:0;pointer-events:none;transition:opacity .2s;z-index:6}
.pg-skip.left{left:0;border-radius:0 100% 100% 0/0 50% 50% 0}
.pg-skip.right{right:0;border-radius:100% 0 0 100%/50% 0 0 50%}
.pg-skip.show{opacity:1}
.pg-skip svg{width:34px;height:34px}

/* ---- custom controls ---- */
.pg-full{position:fixed!important;z-index:2147483000!important;background:#000!important;border-radius:0!important}
.pg-ui,.pg-ui *{box-sizing:border-box}
.pg-ui{position:absolute;inset:0;z-index:7;pointer-events:none;opacity:0;transition:opacity .25s;
  color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;user-select:none;-webkit-user-select:none}
.pg-ui.show{opacity:1}
.pg-btn{background:none;border:0;color:#fff;width:44px;height:44px;border-radius:50%;padding:0;cursor:pointer;
  display:flex;align-items:center;justify-content:center;pointer-events:none;flex:none;outline:none;
  -webkit-tap-highlight-color:transparent;transition:background .15s,transform .1s}
.pg-ui.show .pg-btn,.pg-ui.show .pg-seek{pointer-events:auto}
.pg-btn:active{background:rgba(255,255,255,.22);transform:scale(.92)}
.pg-btn:focus-visible{box-shadow:0 0 0 2px #a78bfa}
.pg-btn svg{width:26px;height:26px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))}
.pg-btn[hidden]{display:none}

.pg-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;gap:2px;
  padding:max(4px,env(safe-area-inset-top)) max(6px,env(safe-area-inset-right)) 14px max(12px,env(safe-area-inset-left));
  background:linear-gradient(rgba(0,0,0,.6),transparent)}
/* title removed from the player; top bar only holds speed + PiP, right aligned */
.pg-top{justify-content:flex-end}
.pg-center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none}
.pg-big{width:50px;height:50px;background:rgba(0,0,0,.45);backdrop-filter:blur(3px)}
.pg-big svg{width:28px;height:28px}
.pg-full .pg-big{width:58px;height:58px}
.pg-full .pg-big svg{width:32px;height:32px}
.pg-txt{width:auto;min-width:40px;padding:0 10px;border-radius:16px;font:700 13px system-ui,sans-serif;height:32px}
.pg-top .pg-btn{width:34px;height:34px}
.pg-top .pg-btn.pg-txt{width:auto;height:32px}
.pg-top .pg-btn svg{width:22px;height:22px}

.pg-bottom{position:absolute;bottom:0;left:0;right:0;
  padding:14px max(10px,env(safe-area-inset-right)) max(2px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left));
  background:linear-gradient(transparent,rgba(0,0,0,.7))}
.pg-seek{position:relative;height:22px;display:flex;align-items:center;cursor:pointer;touch-action:none}
.pg-track{position:relative;width:100%;height:3px;border-radius:3px;background:rgba(255,255,255,.3);transition:height .12s}
.pg-seek:hover .pg-track,.pg-seek.active .pg-track{height:5px}
.pg-buf,.pg-fill{position:absolute;left:0;top:0;height:100%;border-radius:3px;width:0}
.pg-buf{background:rgba(255,255,255,.35)}
.pg-fill{background:#a78bfa}
.pg-thumb{position:absolute;top:50%;left:0;width:12px;height:12px;border-radius:50%;background:#fff;
  transform:translate(-50%,-50%);box-shadow:0 0 0 3px rgba(167,139,250,.45),0 1px 4px rgba(0,0,0,.5);transition:transform .12s}
.pg-seek.active .pg-thumb{transform:translate(-50%,-50%) scale(1.3)}
.pg-row2{display:flex;align-items:center;gap:0}
.pg-row2 .pg-btn{width:36px;height:36px}
.pg-row2 .pg-btn svg{width:22px;height:22px}
.pg-spacer{flex:1}
.pg-time{margin-right:6px;font-size:12px;font-variant-numeric:tabular-nums;text-shadow:0 1px 3px rgba(0,0,0,.6);white-space:nowrap}
.pg-time b{opacity:.65;font-weight:500}
.pg-full .pg-row2 .pg-btn{width:42px;height:42px}
.pg-full .pg-row2 .pg-btn svg{width:25px;height:25px}

/* ---- quality menu ---- */
.pg-menu{position:absolute;right:10px;bottom:68px;min-width:150px;max-height:calc(100% - 90px);overflow-y:auto;
  background:rgba(18,18,32,.96);border:1px solid rgba(255,255,255,.14);border-radius:12px;padding:6px;
  box-shadow:0 10px 30px rgba(0,0,0,.6);display:none;pointer-events:none}
.pg-menu.open{display:block}
.pg-ui.show .pg-menu.open{pointer-events:auto}
.pg-mh{padding:6px 10px 4px;font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#a1a1c0}
.pg-qi{display:flex;align-items:center;justify-content:space-between;gap:14px;width:100%;background:none;border:0;
  color:#fff;font:600 14px system-ui,sans-serif;padding:9px 10px;border-radius:8px;cursor:pointer;text-align:left;
  -webkit-tap-highlight-color:transparent}
.pg-qi:active{background:rgba(255,255,255,.14)}
.pg-qi.on{color:#c4b5fd;background:rgba(167,139,250,.16)}
.pg-qi svg{width:18px;height:18px}
`;
document.head.appendChild(css);

if (getComputedStyle(host).position === "static") host.style.position = "relative";

/* =========================================================
   Gesture layer + HUD + custom controls DOM
   ========================================================= */
const layer = document.createElement("div");
layer.className = "pg-layer";
const hud = document.createElement("div");
hud.className = "pg-hud";
const skipL = document.createElement("div");
skipL.className = "pg-skip left";
const skipR = document.createElement("div");
skipR.className = "pg-skip right";

const ui = document.createElement("div");
ui.className = "pg-ui";
ui.innerHTML = `
  <div class="pg-top">
    <button class="pg-btn pg-txt" data-act="speed" aria-label="Playback speed">1x</button>
    <button class="pg-btn" data-act="pip" aria-label="Picture in picture">${ICONS.pip}</button>
  </div>
  <div class="pg-center">
    <button class="pg-btn pg-big" data-act="play" aria-label="Play or pause">${ICONS.play}</button>
  </div>
  <div class="pg-menu" role="menu"></div>
  <div class="pg-bottom">
    <div class="pg-seek" role="slider" aria-label="Seek">
      <div class="pg-track"><div class="pg-buf"></div><div class="pg-fill"></div><div class="pg-thumb"></div></div>
    </div>
    <div class="pg-row2">
      <div class="pg-spacer"></div>
      <div class="pg-time"><span class="pg-cur">0:00</span> <b>/</b> <span class="pg-dur">0:00</span></div>
      <button class="pg-btn" data-act="settings" aria-label="Quality settings" hidden>${ICONS.settings}</button>
      <button class="pg-btn" data-act="fs" aria-label="Fullscreen">${ICONS.fullscreen}</button>
    </div>
  </div>`;

host.append(layer, hud, skipL, skipR, ui);
["loadstart", "loadedmetadata", "emptied"].forEach(ev => video.addEventListener(ev, hasLoadedMedia));
new MutationObserver(hasLoadedMedia).observe(video, { attributes: true, attributeFilter: ["src"] });

const $ = s => ui.querySelector(s);
const uiSpeed = $('[data-act="speed"]'), uiPip = $('[data-act="pip"]');
const uiPlay = $('[data-act="play"]'), uiFs = $('[data-act="fs"]');
const uiQ = $('[data-act="settings"]'), qMenu = $(".pg-menu");
const seekEl = $(".pg-seek"), bufEl = $(".pg-buf"), fillEl = $(".pg-fill"), thumbEl = $(".pg-thumb");
const curEl = $(".pg-cur"), durEl = $(".pg-dur");

if (!(document.pictureInPictureEnabled && video.requestPictureInPicture)) uiPip.hidden = true;

/* ---- Show / auto-hide (4 sec) ---- */
let uiTimer = null, uiVisible = false, seeking = false, qMenuOpen = false;

function armHide() {
    clearTimeout(uiTimer);
    uiTimer = setTimeout(hideUI, CONFIG.controlsHide);
}
function hasLoadedMedia() {
    const active = !iframeEl && Boolean(video.currentSrc || video.getAttribute("src"));
    if (typeof layer !== "undefined" && layer) layer.classList.toggle("is-active", active);
    return active;
}
function showUI() {
    if (!hasLoadedMedia()) return;
    uiVisible = true;
    ui.classList.add("show");
    armHide();
}
function hideUI() {
    if (seeking || qMenuOpen) return armHide();
    uiVisible = false;
    ui.classList.remove("show");
    clearTimeout(uiTimer);
}
function toggleUI() { if (!hasLoadedMedia()) return; uiVisible ? hideUI() : showUI(); }

// any interaction with controls restarts the 4s timer
ui.addEventListener("pointerdown", () => { if (uiVisible) armHide(); });

// desktop: hovering the player shows controls
host.addEventListener("pointermove", e => { if (e.pointerType === "mouse" && !iframeEl) showUI(); });

/* ---- Render helpers ---- */
function renderTime(t) {
    const d = video.duration;
    curEl.textContent = fmt(t);
    durEl.textContent = isNaN(d) ? "0:00" : fmt(d);
    const pct = isFinite(d) && d > 0 ? clamp(t / d, 0, 1) * 100 : 0;
    fillEl.style.width = pct + "%";
    thumbEl.style.left = pct + "%";
    seekEl.style.visibility = isFinite(d) || isNaN(d) ? "" : "hidden";
}
function renderBuffer() {
    const d = video.duration, b = video.buffered;
    if (!isFinite(d) || !d || !b.length) { bufEl.style.width = "0"; return; }
    let end = 0;
    for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= video.currentTime + 0.5 && b.end(i) >= end) end = b.end(i);
    }
    bufEl.style.width = clamp(end / d, 0, 1) * 100 + "%";
}
function renderPlayIcon() {
    uiPlay.innerHTML = video.ended ? ICONS.replay : video.paused ? ICONS.play : ICONS.pause;
}
function volIcon(level) {
    return level === 0 ? ICONS.mute : level < 0.5 ? ICONS.volumeDown : ICONS.volumeUp;
}
let fsOn = false, nativeFs = false, lockFailed = false, savedCss = "";
function renderFsIcon() { uiFs.innerHTML = fsOn ? ICONS.exitFullscreen : ICONS.fullscreen; }

video.addEventListener("timeupdate", () => { if (!seeking) renderTime(video.currentTime); });
["loadedmetadata", "durationchange", "emptied"].forEach(ev =>
    video.addEventListener(ev, () => { renderTime(video.currentTime || 0); renderBuffer(); }));
video.addEventListener("progress", renderBuffer);
["play", "pause", "ended", "playing", "emptied"].forEach(ev => video.addEventListener(ev, renderPlayIcon));
video.addEventListener("ratechange", () => { uiSpeed.textContent = video.playbackRate + "x"; });
video.addEventListener("ended", showUI);
["fullscreenchange", "webkitfullscreenchange"].forEach(ev => document.addEventListener(ev, () => {
    // user left native fullscreen (back button / Esc) -> clean up our layout too
    if (fsOn && nativeFs && !(document.fullscreenElement || document.webkitFullscreenElement)) exitFs();
}));
window.addEventListener("resize", () => { if (fsOn) applyFsLayout(); });
window.addEventListener("orientationchange", () => { if (fsOn) setTimeout(applyFsLayout, 250); });
renderTime(0); renderPlayIcon();

/* ---- Seek bar (drag + tap) ---- */
let scrubT = 0;
function scrub(e) {
    const r = seekEl.getBoundingClientRect();
    const ratio = isRot() ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
    scrubT = clamp(ratio, 0, 1) * video.duration;
    renderTime(scrubT);
}
seekEl.addEventListener("pointerdown", e => {
    if (!isFinite(video.duration)) return;
    seeking = true;
    seekEl.classList.add("active");
    try { seekEl.setPointerCapture(e.pointerId); } catch { }
    scrub(e);
});
seekEl.addEventListener("pointermove", e => { if (seeking) { scrub(e); armHide(); } });
function endScrub() {
    if (!seeking) return;
    seeking = false;
    seekEl.classList.remove("active");
    seekTo(scrubT);
    armHide();
}
seekEl.addEventListener("pointerup", endScrub);
seekEl.addEventListener("pointercancel", endScrub);

/* ---- Fullscreen (auto-rotate to landscape) ----
   1) page goes native fullscreen, 2) tries to lock screen to landscape,
   3) if the browser/WebView refuses the lock, the player is rotated 90deg with CSS. */
const isRot = () => host.classList.contains("pg-rot");
// screen point -> player's own coordinate space (handles the CSS-rotated mode)
const pt = e => isRot() ? { x: e.clientY, y: -e.clientX } : { x: e.clientX, y: e.clientY };

function applyFsLayout() {
    if (!fsOn) return;
    const W = window.innerWidth, H = window.innerHeight;
    const landscapeVideo = !video.videoWidth || video.videoWidth >= video.videoHeight;
    const rotate = lockFailed && landscapeVideo && H > W;      // phone is still portrait
    host.classList.toggle("pg-rot", rotate);
    const st = host.style;
    st.position = "fixed"; st.top = "0"; st.left = "0"; st.margin = "0"; st.maxWidth = "none";
    if (rotate) {
        st.width = H + "px"; st.height = W + "px";
        st.transformOrigin = "0 0";
        st.transform = `translateX(${W}px) rotate(90deg)`;
    } else {
        st.width = W + "px"; st.height = H + "px";
        st.transform = "none";
    }
}

async function enterFs() {
    const de = document.documentElement;
    const req = de.requestFullscreen || de.webkitRequestFullscreen;
    if (!req && video.webkitEnterFullscreen) { video.webkitEnterFullscreen(); return; }   // iPhone Safari

    fsOn = true;
    savedCss = host.style.cssText;
    host.classList.add("pg-full");
    de.style.overflow = "hidden";
    renderFsIcon();

    nativeFs = false;
    if (req) {
        try { await req.call(de); nativeFs = true; } catch { }
    }
    let locked = false;
    try {
        await screen.orientation.lock(video.videoHeight > video.videoWidth ? "portrait" : "landscape");
        locked = true;
    } catch { }
    lockFailed = !locked;
    applyFsLayout();
    setTimeout(applyFsLayout, 300);
}

function exitFs() {
    if (!fsOn) return;
    fsOn = false;
    host.classList.remove("pg-full", "pg-rot");
    host.style.cssText = savedCss;
    document.documentElement.style.overflow = "";
    try { screen.orientation.unlock(); } catch { }
    if (document.fullscreenElement || document.webkitFullscreenElement) {
        try { (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch { }
    }
    nativeFs = false;
    renderFsIcon();
}

function toggleFs() { fsOn ? exitFs() : enterFs(); }

/* =========================================================
   Quality menu
   ========================================================= */
function setQualities(map, curRaw, playUrl) {
    qualityMap = {};
    for (const q of QUALS) if (map && map[q]) qualityMap[q] = fixHost(map[q]);
    let cur = null;
    const pu = playUrl ? fixHost(playUrl) : "";
    for (const q of QUALS) if (qualityMap[q] && qualityMap[q] === pu) cur = q;
    if (!cur && curRaw) {
        const m = String(curRaw).match(/(\d{3,4})$/);
        if (m && qualityMap[m[1]]) cur = m[1];
    }
    curQuality = cur;
    renderQualityUI();
}

function renderQualityUI() {
    const keys = QUALS.filter(q => qualityMap[q]);
    uiQ.hidden = keys.length === 0;
    qMenu.innerHTML = `<div class="pg-mh">Quality</div>` + keys.map(q =>
        `<button class="pg-qi${q === curQuality ? " on" : ""}" data-act="quality" data-q="${q}" role="menuitem">` +
        `<span>${q}p</span>${q === curQuality ? ICONS.check : ""}</button>`).join("");
}

function openQMenu() { qMenuOpen = true; qMenu.classList.add("open"); armHide(); }
function closeQMenu() { qMenuOpen = false; qMenu.classList.remove("open"); }

async function switchQuality(q) {
    closeQMenu();
    if (!qualityMap[q] || q === curQuality || qBusy) return;
    const prev = curQuality, prevUrl = prev && qualityMap[prev];
    const t = video.currentTime || 0;
    const wasPlaying = !video.paused && !video.ended;
    qBusy = true;
    const wasCounted = (countedSession === session) || (currentSurl && countedSurls.has(currentSurl));
    const token = ++session;
    if (wasCounted) countedSession = token;
    loading.style.display = "flex";
    setStatus("Switching to " + q + "p...");

    // wait for the new stream's metadata so the old position can be restored
    const resume = async () => {
        await new Promise(r => {
            const f = () => r();
            video.addEventListener("loadedmetadata", f, { once: true });
            setTimeout(r, 8000);
        });
        if (token !== session) return;
        if (t > 0 && isFinite(video.duration)) video.currentTime = Math.min(t, Math.max(0, video.duration - 0.5));
        if (wasPlaying) video.play().catch(() => { });
    };

    try {
        const resumed = resume();
        await tryStream(qualityMap[q], "hls", token);
        if (token !== session) return;
        curQuality = q;
        await resumed;
        setStatus("Quality: " + q + "p");
    } catch (e) {
        if (token !== session) return;
        setStatus("Could not switch to " + q + "p.", true);
        if (prevUrl) {
            try {
                const resumed = resume();
                await tryStream(prevUrl, "hls", token);
                await resumed;
            } catch { /* keep going */ }
        }
    } finally {
        qBusy = false;
        if (token === session) loading.style.display = "none";
        renderQualityUI();
    }
}

/* ---- Button actions ---- */
function togglePlay() {
    if (video.ended) { seekTo(0); video.play().catch(() => { }); }
    else video.paused ? video.play().catch(() => { }) : video.pause();
}

ui.addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    armHide();
    switch (b.dataset.act) {
        case "play": togglePlay(); break;
        case "fs": toggleFs(); break;
        case "settings": qMenuOpen ? closeQMenu() : openQMenu(); break;
        case "quality": switchQuality(b.dataset.q); break;
        case "speed": {
            const i = CONFIG.speeds.indexOf(video.playbackRate);
            video.playbackRate = CONFIG.speeds[(i + 1) % CONFIG.speeds.length];
            break;
        }
        case "pip":
            if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => { });
            else video.requestPictureInPicture().catch(() => { });
            break;
    }
});

/* ---- HUD ---- */
let hudTimer = null;
function showHud(icon, text, ratio, color) {
    hud.innerHTML = `<div class="pg-row">${icon}<span>${text}</span></div>` +
        (ratio === undefined ? "" : `<div class="pg-bar"><i style="width:${clamp(ratio, 0, 1) * 100}%${color ? ";background:" + color : ""}"></i></div>`);
    hud.classList.add("show");
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => hud.classList.remove("show"), 700);
}
function hideHud() { clearTimeout(hudTimer); hudTimer = setTimeout(() => hud.classList.remove("show"), 250); }

/* ---- Volume & brightness ---- */
let brightness = 0.5;
function applyBrightness() {
    const cssVal = (0.4 + brightness * 2.0).toFixed(2);
    video.style.filter = `brightness(${cssVal})`;
}
applyBrightness();
/* Volume: 0-100% = normal element volume, 100-200% = Web Audio gain (+ soft limiter).
   Boost is only enabled for MSE/blob and same-origin sources; routing a cross-origin
   <video src> through Web Audio would silence it, so those stay capped at 100%. */
vLevel = clamp(store.get("pg_volume", 1), 0, 1);   // boost above 100% is not persisted across reloads
video.volume = vLevel;
let audioCtx = null, gainNode = null, boostBroken = false;

function boostPossible() {
    const src = video.currentSrc || "";
    return !boostBroken && (src.startsWith("blob:") || src.startsWith(location.origin));
}
function ensureGain() {
    if (gainNode) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
        audioCtx = new AC();
        const src = audioCtx.createMediaElementSource(video);
        gainNode = audioCtx.createGain();
        const limiter = audioCtx.createDynamicsCompressor();
        limiter.threshold.value = -6;
        limiter.knee.value = 12;
        limiter.ratio.value = 12;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.25;
        src.connect(gainNode);
        gainNode.connect(limiter);
        limiter.connect(audioCtx.destination);
        return true;
    } catch {
        boostBroken = true; gainNode = null; audioCtx = null;
        return false;
    }
}
const resumeAudio = () => { if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(() => { }); };

const curLevel = () => (video.muted ? 0 : vLevel);

function applyVolume(level) {
    level = clamp(level, 0, CONFIG.volumeMax);
    if (level > 1 && !(boostPossible() && ensureGain())) level = 1;
    vLevel = level;
    video.volume = Math.min(level, 1);
    video.muted = level === 0;
    if (gainNode) { gainNode.gain.value = level > 1 ? level : 1; resumeAudio(); }
    store.set("pg_volume", Math.min(level, 1));
}
function showVolHud(level, label) {
    const icon = level === 0 ? ICONS.mute : ICONS.volumeUp;
    showHud(icon, label || Math.round(level * 100) + "%", level / CONFIG.volumeMax, level > 1 ? "#f59e0b" : undefined);
}
function setVolume(v) {
    const old = curLevel();
    applyVolume(v);
    const icon = vLevel === 0 ? ICONS.mute : vLevel >= old ? ICONS.volumeUp : ICONS.volumeDown;
    showHud(icon, Math.round(vLevel * 100) + "%", vLevel / CONFIG.volumeMax, vLevel > 1 ? "#f59e0b" : undefined);
}
function setBrightness(b) {
    const old = brightness;
    brightness = clamp(b, CONFIG.brightnessMin, CONFIG.brightnessMax);
    store.set("pg_brightness", brightness);
    applyBrightness();
    const r = (brightness - CONFIG.brightnessMin) / (CONFIG.brightnessMax - CONFIG.brightnessMin);
    showHud(brightness >= old ? ICONS.brightnessUp : ICONS.brightnessDown, Math.round(brightness * 100) + "%", r);
}

/* ---- Seeking ---- */
function seekLimit() {
    if (isFinite(video.duration)) return video.duration;
    return video.seekable.length ? video.seekable.end(video.seekable.length - 1) : video.currentTime;
}
function seekTo(t) {
    const start = video.seekable.length && !isFinite(video.duration) ? video.seekable.start(0) : 0;
    video.currentTime = clamp(t, start, seekLimit());
}

/* ---- Multi-tap skip ---- */
let tapCount = 0, tapZone = null, tapTimer = null, lastTapTime = 0;

function flashSkip(zone, seconds) {
    const el = zone === "left" ? skipL : skipR;
    el.innerHTML = `${zone === "left" ? ICONS.rewind : ICONS.forward}<div>${seconds} sec</div>`;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 600);
}

function handleTap(zone, pointerType) {
    const now = Date.now();
    if (zone !== tapZone || now - lastTapTime > 350) tapCount = 0;
    tapZone = zone;
    lastTapTime = now;
    tapCount++;
    clearTimeout(tapTimer);

    if (tapCount >= 2) flashSkip(zone, (tapCount - 1) * CONFIG.skipStep);   // 2 taps=10s, 3 taps=20s ...

    tapTimer = setTimeout(() => {
        if (tapCount === 1) {
            // touch: single tap shows/hides controls | mouse: click = play/pause
            if (pointerType === "mouse") { togglePlay(); showUI(); }
            else toggleUI();
        } else {
            const delta = (tapCount - 1) * CONFIG.skipStep * (zone === "left" ? -1 : 1);
            seekTo(video.currentTime + delta);
        }
        tapCount = 0;
    }, 320);
}

/* ---- Pointer gestures ---- */
let g = null;

layer.addEventListener("pointerdown", e => {
    if (!hasLoadedMedia()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (qMenuOpen) { closeQMenu(); return; }          // tap outside the menu just closes it
    const r = layer.getBoundingClientRect();
    const rot = isRot(), p = pt(e);
    const w = rot ? r.height : r.width, h = rot ? r.width : r.height;
    const lx = rot ? e.clientY - r.top : e.clientX - r.left;
    g = {
        id: e.pointerId, x: p.x, y: p.y, t: Date.now(),
        w, h,
        zone: lx < w / 2 ? "left" : "right",
        mode: null, vol: curLevel(), br: brightness,
        time: video.currentTime, target: video.currentTime
    };
    resumeAudio();
    try { layer.setPointerCapture(e.pointerId); } catch { }
});

layer.addEventListener("pointermove", e => {
    if (!g || e.pointerId !== g.id) return;
    const p = pt(e), dx = p.x - g.x, dy = p.y - g.y;

    if (!g.mode) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
        g.mode = Math.abs(dx) > Math.abs(dy) ? "seek" : "vertical";
    }

    if (g.mode === "seek") {
        const span = isFinite(video.duration) ? Math.min(video.duration, CONFIG.swipeSeekSpan) : CONFIG.swipeSeekSpan;
        g.target = clamp(g.time + (dx / g.w) * span, 0, seekLimit());
        const diff = g.target - g.time;
        showHud(diff >= 0 ? ICONS.forward : ICONS.rewind,
            `${diff >= 0 ? "+" : "-"}${Math.abs(Math.round(diff))}s  (${fmt(g.target)})`);
    } else {
        const change = -dy / (g.h * 0.8);                     // swipe up = increase
        if (g.zone === "right") setVolume(g.vol + change * CONFIG.volumeMax);
        else setBrightness(g.br + change * (CONFIG.brightnessMax - CONFIG.brightnessMin));
    }
});

function endGesture(e) {
    resumeAudio();
    if (!g || e.pointerId !== g.id) return;
    const gesture = g;
    g = null;

    if (gesture.mode === "seek") { seekTo(gesture.target); hideHud(); }
    else if (gesture.mode === "vertical") hideHud();
    else if (e.type === "pointerup" && Date.now() - gesture.t < 400) handleTap(gesture.zone, e.pointerType);
}
layer.addEventListener("pointerup", endGesture);
layer.addEventListener("pointercancel", endGesture);
layer.addEventListener("contextmenu", e => e.preventDefault());

/* Mouse wheel = volume (desktop) */
layer.addEventListener("wheel", e => {
    if (!hasLoadedMedia()) return;
    e.preventDefault();
    setVolume(curLevel() + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

/* ---- Keyboard shortcuts ---- */
document.addEventListener("keydown", e => {
    if (e.target === input || e.target.isContentEditable || !hasLoadedMedia()) return;
    switch (e.key) {
        case "ArrowRight": seekTo(video.currentTime + 10); showHud(ICONS.forward, "+10s"); break;
        case "ArrowLeft": seekTo(video.currentTime - 10); showHud(ICONS.rewind, "-10s"); break;
        case "ArrowUp": e.preventDefault(); setVolume(curLevel() + 0.05); break;
        case "ArrowDown": e.preventDefault(); setVolume(curLevel() - 0.05); break;
        case " ": case "k": e.preventDefault(); togglePlay(); break;
        case "m": if (video.muted) applyVolume(vLevel > 0 ? vLevel : 0.5); else video.muted = true; showHud(volIcon(curLevel()), video.muted ? "Muted" : "Unmuted"); break;
        case "f": toggleFs(); break;
        case "Escape": exitFs(); break;
        default: return;
    }
    if (!iframeEl) showUI();
});

/* ---- Events ---- */
video.addEventListener("waiting", () => { if (!iframeEl) loading.style.display = "flex"; });
["playing", "canplay"].forEach(ev => video.addEventListener(ev, () => { loading.style.display = "none"; }));
video.addEventListener("playing", () => {
    if (countedSession !== session && window.YTPQuota) {
        countedSession = session;
    if (currentSurl) countedSurls.add(currentSurl);
        window.YTPQuota.recordSuccess(currentSurl);
    }
});

playButton.addEventListener("click", startPlayer);
input.addEventListener("keydown", e => { if (e.key === "Enter") startPlayer(); });
