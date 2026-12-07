const video = document.getElementById("videoPlayer");
const input = document.getElementById("videoUrl");
const playButton = document.getElementById("playButton");

const statusBox = document.getElementById("status");
const loading = document.getElementById("loading");
const placeholder = document.getElementById("placeholder");
const title = document.getElementById("videoTitle");

let hls = null;

function setStatus(message, error = false) {
    statusBox.textContent = message;
    statusBox.style.color = error ? "#fb7185" : "#a78bfa";
}

function setLoading(show) {
    loading.style.display = show ? "flex" : "none";
    playButton.disabled = show;
}

function stopPlayer() {
    if (hls) {
        hls.destroy();
        hls = null;
    }

    video.pause();
    video.removeAttribute("src");
    video.load();
}

async function startPlayer() {
    const url = input.value.trim();

    if (!url) {
        setStatus("Please paste a TeraBox link first.", true);
        return;
    }

    if (!/^https?:\/\//i.test(url)) {
        setStatus("Please enter a valid share URL.", true);
        return;
    }

    stopPlayer();
    setLoading(true);
    placeholder.style.display = "none";

    setStatus("Resolving your TeraBox link...");

    try {
        const response = await fetch("/create", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                url: url
            })
        });

        const data = await response.json();

        if (!response.ok || !data.play_url) {
            throw new Error(data.error || "Unable to resolve this link.");
        }

        title.textContent = data.file || "Now Playing";
        setStatus("Video resolved. Loading player...");

        loadHLS(data.play_url);

    } catch (error) {
        setLoading(false);
        placeholder.style.display = "flex";
        setStatus(error.message || "Something went wrong.", true);
    }
}

function loadHLS(url) {
    if (Hls.isSupported()) {
        hls = new Hls();

        hls.loadSource(url);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, function () {
            setLoading(false);
            setStatus("Video is ready to play.");
            video.play().catch(() => {
                setStatus("Press Play to start the video.");
            });
        });

        hls.on(Hls.Events.ERROR, function (event, data) {
            if (data.fatal) {
                setLoading(false);
                setStatus(
                    "Playback failed: " + data.details,
                    true
                );
            }
        });

    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = url;

        video.addEventListener("loadedmetadata", function () {
            setLoading(false);
            setStatus("Video is ready to play.");
        }, { once: true });

        video.addEventListener("error", function () {
            setLoading(false);
            setStatus("Unable to play this stream.", true);
        }, { once: true });

    } else {
        setLoading(false);
        setStatus("Your browser does not support HLS playback.", true);
    }
}

playButton.addEventListener("click", startPlayer);

input.addEventListener("keydown", function (event) {
    if (event.key === "Enter") {
        startPlayer();
    }
});