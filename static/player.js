/* =========================================================
   Universal Video Player  —  player.js
   - Direct CDN HLS / DASH / MP4 / WebM / MKV / MP3 / TeraBox
   - Zero server video bandwidth (streams directly from CDN)
   - Gestures: seek, volume, brightness, multi-tap skip
   ========================================================= */

const CONFIG = {
    createEndpoint: "/create",          // backend: POST {url} -> {play_url, file}
    proxyEndpoint: "",                  // disabled so video streams directly from TeraBox CDN
    timeout: 20000,                     // ms to wait for a source to become ready
    skipStep: 10,                       // seconds per extra tap
    swipeSeekSpan: 90,                  // full-width swipe = 90 sec
    brightnessMin: 0.2,
    brightnessMax: 1.8,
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
video.controls = true;

let hls = null;
let dash = null;
let iframeEl = null;
let session = 0;                                     // cancels stale async work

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
    if (/(terabox|1024tera|teraboxapp|4funbox|mirrobox|nephobox|momerybox|tibibox|freeterabox|teraboxlink)/i.test(host_))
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
}

function stopPlayer() {
    session++;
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
async function startPlayer() {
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
            const response = await fetch(CONFIG.createEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url })
            });
            const data = await response.json().catch(() => ({}));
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
   Gesture layer (touch + mouse via Pointer Events)
   ========================================================= */
const css = document.createElement("style");
css.textContent = `
.pg-layer{position:absolute;left:0;right:0;top:0;bottom:56px;z-index:5;touch-action:none;
  user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
.pg-hud{position:absolute;top:14%;left:50%;transform:translateX(-50%);min-width:150px;padding:10px 16px;
  border-radius:14px;background:rgba(0,0,0,.65);color:#fff;font:600 15px system-ui,sans-serif;
  text-align:center;opacity:0;pointer-events:none;transition:opacity .15s;z-index:6;backdrop-filter:blur(6px)}
.pg-hud.show{opacity:1}
.pg-hud .pg-bar{height:5px;margin-top:8px;border-radius:5px;background:rgba(255,255,255,.25);overflow:hidden}
.pg-hud .pg-bar i{display:block;height:100%;width:0;background:#a78bfa;border-radius:5px}
.pg-skip{position:absolute;top:0;bottom:0;width:38%;display:flex;align-items:center;justify-content:center;
  flex-direction:column;color:#fff;font:700 18px system-ui,sans-serif;background:rgba(255,255,255,.14);
  opacity:0;pointer-events:none;transition:opacity .2s;z-index:6}
.pg-skip.left{left:0;border-radius:0 100% 100% 0/0 50% 50% 0}
.pg-skip.right{right:0;border-radius:100% 0 0 100%/50% 0 0 50%}
.pg-skip.show{opacity:1}
.pg-skip span{font-size:30px;line-height:1}
`;
document.head.appendChild(css);

if (getComputedStyle(host).position === "static") host.style.position = "relative";

const layer = document.createElement("div");
layer.className = "pg-layer";
const hud = document.createElement("div");
hud.className = "pg-hud";
const skipL = document.createElement("div");
skipL.className = "pg-skip left";
const skipR = document.createElement("div");
skipR.className = "pg-skip right";
host.append(layer, hud, skipL, skipR);

/* ---- HUD ---- */
let hudTimer = null;
function showHud(icon, text, ratio) {
    hud.innerHTML = `<div>${icon} ${text}</div>` +
        (ratio === undefined ? "" : `<div class="pg-bar"><i style="width:${clamp(ratio, 0, 1) * 100}%"></i></div>`);
    hud.classList.add("show");
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => hud.classList.remove("show"), 700);
}
function hideHud() { clearTimeout(hudTimer); hudTimer = setTimeout(() => hud.classList.remove("show"), 250); }

/* ---- Volume & brightness ---- */
let brightness = clamp(store.get("pg_brightness", 1), CONFIG.brightnessMin, CONFIG.brightnessMax);
function applyBrightness() { video.style.filter = `brightness(${brightness})`; }
applyBrightness();
video.volume = clamp(store.get("pg_volume", 1), 0, 1);

function setVolume(v) {
    v = clamp(v, 0, 1);
    video.volume = v;
    video.muted = v === 0;
    store.set("pg_volume", v);
    showHud(v === 0 ? "🔇" : v < 0.5 ? "🔉" : "🔊", Math.round(v * 100) + "%", v);
}
function setBrightness(b) {
    brightness = clamp(b, CONFIG.brightnessMin, CONFIG.brightnessMax);
    store.set("pg_brightness", brightness);
    applyBrightness();
    const r = (brightness - CONFIG.brightnessMin) / (CONFIG.brightnessMax - CONFIG.brightnessMin);
    showHud("🔆", Math.round(brightness * 100) + "%", r);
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
    el.innerHTML = `<span>${zone === "left" ? "⏪" : "⏩"}</span>${seconds} sec`;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 600);
}

function handleTap(zone) {
    const now = Date.now();
    if (zone !== tapZone || now - lastTapTime > 350) tapCount = 0;
    tapZone = zone;
    lastTapTime = now;
    tapCount++;
    clearTimeout(tapTimer);

    if (tapCount >= 2) flashSkip(zone, (tapCount - 1) * CONFIG.skipStep);   // 2 taps=10s, 3 taps=20s ...

    tapTimer = setTimeout(() => {
        if (tapCount === 1) {
            video.paused ? video.play().catch(() => { }) : video.pause();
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
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const r = layer.getBoundingClientRect();
    g = {
        id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now(),
        w: r.width, h: r.height,
        zone: (e.clientX - r.left) < r.width / 2 ? "left" : "right",
        mode: null, vol: video.muted ? 0 : video.volume, br: brightness,
        time: video.currentTime, target: video.currentTime
    };
    try { layer.setPointerCapture(e.pointerId); } catch { }
});

layer.addEventListener("pointermove", e => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;

    if (!g.mode) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
        g.mode = Math.abs(dx) > Math.abs(dy) ? "seek" : "vertical";
    }

    if (g.mode === "seek") {
        const span = isFinite(video.duration) ? Math.min(video.duration, CONFIG.swipeSeekSpan) : CONFIG.swipeSeekSpan;
        g.target = clamp(g.time + (dx / g.w) * span, 0, seekLimit());
        const diff = g.target - g.time;
        showHud(diff >= 0 ? "⏩" : "⏪", `${diff >= 0 ? "+" : "-"}${Math.abs(Math.round(diff))}s  (${fmt(g.target)})`);
    } else {
        const change = -dy / (g.h * 0.8);                     // swipe up = increase
        if (g.zone === "right") setVolume(g.vol + change);
        else setBrightness(g.br + change * (CONFIG.brightnessMax - CONFIG.brightnessMin));
    }
});

function endGesture(e) {
    if (!g || e.pointerId !== g.id) return;
    const gesture = g;
    g = null;

    if (gesture.mode === "seek") { seekTo(gesture.target); hideHud(); }
    else if (gesture.mode === "vertical") hideHud();
    else if (e.type === "pointerup" && Date.now() - gesture.t < 400) handleTap(gesture.zone);
}
layer.addEventListener("pointerup", endGesture);
layer.addEventListener("pointercancel", endGesture);
layer.addEventListener("contextmenu", e => e.preventDefault());

/* Mouse wheel = volume (desktop) */
layer.addEventListener("wheel", e => {
    e.preventDefault();
    setVolume((video.muted ? 0 : video.volume) + (e.deltaY < 0 ? 0.05 : -0.05));
}, { passive: false });

/* ---- Keyboard shortcuts ---- */
document.addEventListener("keydown", e => {
    if (e.target === input || e.target.isContentEditable) return;
    switch (e.key) {
        case "ArrowRight": seekTo(video.currentTime + 10); showHud("⏩", "+10s"); break;
        case "ArrowLeft": seekTo(video.currentTime - 10); showHud("⏪", "-10s"); break;
        case "ArrowUp": e.preventDefault(); setVolume((video.muted ? 0 : video.volume) + 0.05); break;
        case "ArrowDown": e.preventDefault(); setVolume((video.muted ? 0 : video.volume) - 0.05); break;
        case " ": case "k": e.preventDefault(); video.paused ? video.play().catch(() => { }) : video.pause(); break;
        case "m": video.muted = !video.muted; showHud(video.muted ? "🔇" : "🔊", video.muted ? "Muted" : "Unmuted"); break;
        case "f":
            if (document.fullscreenElement) document.exitFullscreen();
            else (host.requestFullscreen || host.webkitRequestFullscreen || (() => { })).call(host);
            break;
        default: return;
    }
});

/* ---- Events ---- */
video.addEventListener("waiting", () => { if (!iframeEl) loading.style.display = "flex"; });
["playing", "canplay"].forEach(ev => video.addEventListener(ev, () => { loading.style.display = "none"; }));

playButton.addEventListener("click", startPlayer);
input.addEventListener("keydown", e => { if (e.key === "Enter") startPlayer(); });
