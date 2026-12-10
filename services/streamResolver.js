const crypto = require("crypto");
const { APP_ID, HLS_QUALITIES } = require("../config/env");
const { logLine, signWorkerUrl, isFullPlaylist, playlistMeta } = require("../utils/helpers");
const { getTextWithFinalUrl } = require("./terabox");

function streamingUrl(domain, quality, shareid, uk, sign, ts, fsId) {
  const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
  let u =
    `https://${domain}/share/streaming?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&uk=${encodeURIComponent(uk)}&shareid=${encodeURIComponent(shareid)}` +
    `&fid=${encodeURIComponent(fsId)}&type=${quality}` +
    `&esl=1&isplayer=1&ehps=1&jsToken=&dp-logid=${dp}`;
  if (sign) u += "&sign=" + encodeURIComponent(sign);
  if (ts) u += "&timestamp=" + encodeURIComponent(ts);
  return u;
}

function rewriteM3u8ViaWorker(text, effectiveM3u8Url, expTs) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const s = line.trim();
      if (!s) return line;
      if (s.startsWith("#")) {
        if (s.includes('URI="')) {
          const start = s.indexOf('URI="') + 5;
          const end = s.indexOf('"', start);
          const absUri = new URL(s.slice(start, end), effectiveM3u8Url).href;
          return s.slice(0, start) + signWorkerUrl(absUri, expTs) + s.slice(end);
        }
        return line;
      }
      const absUrl = new URL(s, effectiveM3u8Url).href;
      return signWorkerUrl(absUrl, expTs);
    })
    .join("\n");
}

// Fetch ALL available qualities (1080, 720, 480, 360) in parallel
async function fetchAllPlaylists(r, surl, cookie, expTs, qPref = null, domains = null) {
  const activeCookie = r.cookie || cookie;
  const domList = domains || [r.domain];

  for (const dom of domList) {
    const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;

    const results = await Promise.all(
      HLS_QUALITIES.map(async (quality) => {
        const url = streamingUrl(
          dom,
          quality,
          r.shareid,
          r.uk,
          r.sign,
          r.timestamp,
          r.picked.fs_id
        );
        const { text, finalUrl } = await getTextWithFinalUrl(url, activeCookie, referer);
        if (text && isFullPlaylist(text)) {
          const workerBody = rewriteM3u8ViaWorker(text, finalUrl || url, expTs);
          const { segments, duration } = playlistMeta(workerBody);
          const qNum = quality.replace("M3U8_AUTO_", "");
          const token = crypto.randomBytes(24).toString("base64url");
          logLine(`HLS ${quality} @${dom}: ${segments} segments, ${duration}s`);
          return {
            ok: true,
            quality,
            qNum,
            token,
            text: workerBody,
            segments,
            duration
          };
        }
        logLine(`HLS skip ${quality}: ${text ? "preview_or_short" : "no_response"}`);
      return { ok: false, quality };
      })
    );

    const validMap = {};
    for (const item of results) {
      if (item.ok) {
        validMap[item.qNum] = item;
      }
    }

    // Use 480p or 360p as true full-video duration baseline to filter out 720p/1080p previews
    const baseItem = validMap["480"] || validMap["360"];
    if (baseItem && baseItem.duration > 0) {
      const minAllowed = Math.floor(baseItem.duration * 0.85);
      for (const hq of ["1080", "720"]) {
        if (validMap[hq] && validMap[hq].duration < minAllowed) {
          logLine(`HLS drop M3U8_AUTO_${hq}: preview (${validMap[hq].duration}s < ${baseItem.duration}s)`);
          delete validMap[hq];
        }
      }
    }

    const availableKeys = Object.keys(validMap);
    if (availableKeys.length > 0) {
      // Pick preferred quality if available, else best quality (1080 > 720 > 480 > 360)
      const priority = qPref ? [qPref, "1080", "720", "480", "360"] : ["1080", "720", "480", "360"];
      const chosenKey = priority.find((k) => validMap[k]) || availableKeys[0];
      const chosen = validMap[chosenKey];

      return {
        ok: true,
        defaultQuality: chosen.quality,
        defaultToken: chosen.token,
        defaultText: chosen.text,
        segments: chosen.segments,
        duration: chosen.duration,
        validMap,
        err: null
      };
    }
  }

  return {
    ok: false,
    err: "Koi bhi quality/domain ka full playlist nahi mila."
  };
}

module.exports = {
  fetchAllPlaylists
};
