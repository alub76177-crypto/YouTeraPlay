const { APP_ID, UA_DESKTOP, UA_MOBILE, SHARE_LIST_BASES } = require("../config/env");
const { logLine, surlOf } = require("../utils/helpers");

async function fetchWithTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function sharePageDomain(shareUrl, cookie) {
  let url = shareUrl.trim();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await fetchWithTimeout(
        url,
        {
          headers: { "User-Agent": UA_MOBILE, Cookie: cookie },
          redirect: "manual"
        },
        12000
      );
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const loc = r.headers.get("location");
        if (!loc) return null;
        url = loc.startsWith("http") ? loc : new URL(loc, url).href;
        continue;
      }
      if (r.status === 200) return new URL(url).host;
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

async function getJson(url, cookie, ua = UA_MOBILE, referer = null) {
  try {
    const headers = {
      "User-Agent": ua,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*"
    };
    if (referer) headers.Referer = referer;
    const r = await fetchWithTimeout(url, { headers }, 12000);
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function getTextWithFinalUrl(url, cookie, referer) {
  try {
    const r = await fetchWithTimeout(
      url,
      {
        headers: {
          "User-Agent": UA_DESKTOP,
          Cookie: cookie,
          Referer: referer
        },
        redirect: "follow"
      },
      25000
    );
    if (r.status !== 200) return { text: null, finalUrl: null };
    return { text: await r.text(), finalUrl: r.url || url };
  } catch {
    return { text: null, finalUrl: null };
  }
}

function pickFile(items, nameFilter = null, fsId = null) {
  const files = (items || []).filter(
    (o) => o && typeof o === "object" && String(o.isdir || "0") !== "1"
  );
  if (fsId) {
    return files.find((o) => String(o.fs_id) === String(fsId)) || null;
  }
  let filtered = files;
  if (nameFilter) {
    const nf = nameFilter.toLowerCase();
    const matches = files.filter((o) =>
      String(o.server_filename || "").toLowerCase().includes(nf)
    );
    if (matches.length) filtered = matches;
  }

  let bestV = null;
  let bestVSize = -1;
  let best = null;
  let bestSize = -1;

  for (const o of filtered) {
    const size = Number(o.size || 0);
    if (size > bestSize) {
      bestSize = size;
      best = o;
    }
    if (String(o.category) === "1" && size > bestVSize) {
      bestVSize = size;
      bestV = o;
    }
  }
  return bestV || best;
}

async function shareListOnce(base, surlVariant, shareid, uk, dirPath, cookie) {
  const url =
    `${base}/share/list?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&shorturl=${encodeURIComponent(surlVariant)}` +
    `&shareid=${encodeURIComponent(shareid)}` +
    `&uk=${encodeURIComponent(uk)}` +
    `&dir=${encodeURIComponent(dirPath)}&origin=dlna`;
  const lst = await getJson(url, cookie, UA_DESKTOP);
  return lst && lst.errno === 0 ? lst.list || [] : null;
}

async function listFolderFiles(shareid, uk, surl, dirPath, cookie, depth = 0, maxDepth = 3) {
  const variants = [...new Set([surl.slice(1), surl].filter(Boolean))];
  for (const base of SHARE_LIST_BASES) {
    for (const sv of variants) {
      const items = await shareListOnce(base, sv, shareid, uk, dirPath, cookie);
      if (items && items.length) {
        const files = items.filter((o) => o && String(o.isdir || "0") !== "1");
        const folders = items.filter((o) => o && String(o.isdir) === "1");
        if (!files.length && folders.length && depth < maxDepth) {
          const inner = await listFolderFiles(
            shareid,
            uk,
            surl,
            String(folders[0].path || ""),
            cookie,
            depth + 1,
            maxDepth
          );
          if (inner) return inner;
        }
        return items;
      }
      await new Promise((res) => setTimeout(res, 200));
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// FIX 1: cookie warmup + real jsToken from the share page HTML.
// Terabox embeds jsToken in the page as fn%28%22TOKEN%22%29 and also sets
// fresh risk cookies (_jtn, jstoken2, TSID) via Set-Cookie. The old code sent
// jsToken= (empty) to every API, which the /api/download and /share/download
// endpoints reject. Without the warm cookies the risk score is also worse.
// ---------------------------------------------------------------------------

function mergeSetCookies(cookie, setCookieHeaders) {
  const jar = new Map();
  for (const kv of String(cookie || "").split(";")) {
    const i = kv.indexOf("=");
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
  }
  for (const line of setCookieHeaders || []) {
    const first = String(line).split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function extractJsToken(html) {
  const pats = [
    /fn%28%22([A-Za-z0-9._*-]{20,})%22%29/, // encoded fn("...")
    /fn\("([A-Za-z0-9._*-]{20,})"\)/, // plain fn("...")
    /["']jsToken["']\s*:\s*["']([^"']{20,})["']/, // "jsToken":"..."
    /[?&]jsToken=([A-Za-z0-9._*-]{20,})/ // jsToken=... in URLs
  ];
  for (const p of pats) {
    const m = html.match(p);
    if (m) return m[1];
  }
  return "";
}

async function getJsToken(shareUrl, cookie) {
  try {
    const r = await fetchWithTimeout(
      shareUrl,
      { headers: { "User-Agent": UA_DESKTOP, Cookie: cookie }, redirect: "follow" },
      15000
    );
    if (r.status !== 200) return { jsToken: "", cookie, html: "", pageHost: null };
    const html = await r.text();
    const setCookies = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [];
    const warmed = setCookies.length ? mergeSetCookies(cookie, setCookies) : cookie;
    return { jsToken: extractJsToken(html), cookie: warmed, html, pageHost: new URL(r.url).host };
  } catch {
    return { jsToken: "", cookie, html: "", pageHost: null };
  }
}

// ---------------------------------------------------------------------------
// FIX 2: parse the share page HTML as a fallback data source.
// The page embeds shareid / uk / sign / timestamp and the full file list JSON,
// so even when /api/shorturlinfo refuses (errno=2: password share, risk-flag,
// or regional domain), we can still resolve the share.
// ---------------------------------------------------------------------------

function jsonUnescape(s) {
  return String(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(?=["\\/])/g, "")
    .replace(/\\\\/g, "\\");
}

function parseSharePage(html) {
  if (!html) return null;
  const out = {
    shareid: "",
    uk: "",
    sign: "",
    timestamp: "",
    files: []
  };

  const mShare = html.match(/"shareid":\s*"?(\d{5,})"?/);
  if (mShare) out.shareid = mShare[1];

  const uks = [...html.matchAll(/"(?:uk|share_uk)":\s*"?(\d{5,})"?/g)].map((m) => m[1]).filter((u) => u !== "0");
  if (uks.length) out.uk = uks[0];

  const mSign = html.match(/"sign":\s*"([0-9a-fA-F]{16,})"/);
  if (mSign) out.sign = mSign[1];

  const mTs = html.match(/"timestamp":\s*"?(\d{9,13})"?/);
  if (mTs) out.timestamp = mTs[1];

  // Pull each fs_id occurrence and mine the surrounding JSON window for fields.
  const seen = new Set();
  for (const m of [...html.matchAll(/"fs_id":\s*"?(\d{6,})"?/g)]) {
    const fsId = m[1];
    if (seen.has(fsId)) continue;
    const start = Math.max(0, m.index - 200);
    const win = html.slice(start, m.index + 700);

    const isdir = (win.match(/"isdir":\s*"?(\d)"?/) || [])[1] || "0";
    const nameM = win.match(/"server_filename":"((?:[^"\\]|\\.)*)"/);
    const sizeM = win.match(/"size":\s*"?(\d{1,15})"?/);
    const pathM = win.match(/"path":"((?:[^"\\]|\\.)*)"/);
    const catM = win.match(/"category":\s*"?(\d+)"?/);
    const md5M = win.match(/"md5":"([0-9a-f]{32})"/);

    const file = {
      fs_id: fsId,
      isdir: isdir,
      server_filename: nameM ? jsonUnescape(nameM[1]) : "",
      size: sizeM ? Number(sizeM[1]) : 0,
      path: pathM ? jsonUnescape(pathM[1]) : "",
      category: catM ? catM[1] : "",
      md5: md5M ? md5M[1] : ""
    };
    if (file.server_filename || file.path) {
      seen.add(fsId);
      out.files.push(file);
    }
  }

  // Page <title> like "video.mp4 - Share Files Online ..." as a name fallback.
  const tM = html.match(/<title>([^<]+)<\/title>/);
  if (tM) {
    out.pageTitle = tM[1].replace(/\s*[-–]\s*(Share Files Online|TeraBox).*$/i, "").trim();
    for (const f of out.files) {
      if (!f.server_filename && f.isdir === "0") f.server_filename = out.pageTitle || `file_${f.fs_id}`;
    }
  }

  if (!out.shareid || !out.uk || !out.files.length) return null;
  return out;
}

async function resolveShare(shareUrl, cookie, nameFilter = null, fsId = null, pwd = null) {
  const surl = surlOf(shareUrl);
  if (!surl) return { data: null, err: "Share URL se surl nahi nikla" };

  const parsed = new URL(shareUrl);
  let pass = pwd || parsed.searchParams.get("pwd");
  if (!pass && parsed.hash) {
    const m = parsed.hash.match(/pwd=([^&\s]+)/);
    if (m) pass = m[1];
  }

  if (pass) {
    const vUrl =
      `https://www.terabox.com/share/verify?app_id=${APP_ID}&web=1&channel=dubox&clienttype=web` +
      `&surl=${encodeURIComponent(surl)}&pwd=${encodeURIComponent(pass)}`;
    const v = await getJson(vUrl, cookie, UA_DESKTOP);
    if (!v || v.errno !== 0 || !v.randsk) {
      return { data: null, err: "Share password verify nahi hua" };
    }
    cookie = (cookie ? cookie + "; " : "") + "BDCLND=" + v.randsk;
  }

  const domain = await sharePageDomain(shareUrl, cookie);
  logLine(`final domain: ${domain}`);

  const bases = [
    ...new Set(
      [
        domain ? `https://${domain}` : null,
        "https://www.terabox.app",
        "https://dm.terabox.app",
        "https://www.terabox.com",
        "https://dm.1024tera.com"
      ].filter(Boolean)
    )
  ];

  // FIX 3: /s/1ABC-style links need the full code (with leading "1") as
  // shorturl; ?surl=ABC-style links need it without. Try both variants.
  const surlVariants = [...new Set([surl, surl.length > 1 ? surl.slice(1) : ""].filter(Boolean))];
  let lastErr = "shorturlinfo fail";
  const errnoLog = [];

  for (const base of bases) {
    for (const sv of surlVariants) {
      const infoUrl =
        `${base}/api/shorturlinfo?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
        `&shorturl=${encodeURIComponent(sv)}&root=1&jsToken=`;
      const info = await getJson(infoUrl, cookie, UA_DESKTOP);
      if (!info) {
        errnoLog.push(`${base} sv=${sv}: no response`);
        continue;
      }

      if (info.errno !== 0) {
        lastErr = `shorturlinfo errno=${info.errno} — share invalid ya cookie/IP risk-flagged hai`;
        errnoLog.push(`${base} sv=${sv}: errno=${info.errno}`);
        continue;
      }

      const shareid = String(info.shareid || "");
      const uk = String(info.uk || "");
      if (!shareid || !uk) continue;

      if (info.randsk && !cookie.includes("BDCLND=")) {
        cookie = cookie.replace(/;+\s*$/, "") + "; BDCLND=" + String(info.randsk);
      }

      let picked = pickFile(info.list, nameFilter, fsId);
      let srcList = info.list;

      if (!picked) {
        const folders = (info.list || []).filter((o) => o && String(o.isdir) === "1");
        if (folders.length) {
          const inner = await listFolderFiles(
            shareid,
            uk,
            surl,
            String(folders[0].path || ""),
            cookie
          );
          if (inner) {
            picked = pickFile(inner, nameFilter, fsId);
            if (picked) srcList = inner;
          }
        }
      }

      if (!picked) {
        return { data: null, err: "Share me koi file nahi mili" };
      }

      // Grab the real jsToken for the later /api/download call + warm cookies.
      const page = await getJsToken(shareUrl, cookie);
      if (page.cookie && page.cookie !== cookie) cookie = page.cookie;

      return {
        data: {
          domain: domain || new URL(base).host,
          surl: sv,
          shareid,
          uk,
          sign: info.sign,
          timestamp: info.timestamp,
          jsToken: page.jsToken || "",
          sekey: (cookie.match(/BDCLND=([^;]+)/) || [])[1] || "",
          cookie,
          picked,
          list: srcList || []
        },
        err: null
      };
    }
  }

  // FIX 4: every shorturlinfo base failed — fall back to parsing the share
  // page HTML, which embeds shareid/uk/sign/timestamp and the file list.
  logLine(`shorturlinfo fail (${errnoLog.join("; ")}) — page-parse fallback try kar rahe hain`);
  const page = await getJsToken(shareUrl, cookie);
  if (page.cookie && page.cookie !== cookie) cookie = page.cookie;
  const fromPage = parseSharePage(page.html);
  if (fromPage) {
    const picked = pickFile(fromPage.files, nameFilter, fsId);
    if (picked) {
      logLine(
        `page fallback OK: shareid=${fromPage.shareid} uk=${fromPage.uk} files=${fromPage.files.length} picked=${picked.server_filename}`
      );
      return {
        data: {
          domain: page.pageHost || domain || new URL(shareUrl).host,
          surl,
          shareid: fromPage.shareid,
          uk: fromPage.uk,
          sign: fromPage.sign,
          timestamp: fromPage.timestamp,
          jsToken: page.jsToken || "",
          sekey: (cookie.match(/BDCLND=([^;]+)/) || [])[1] || "",
          cookie,
          picked,
          list: fromPage.files,
          fromPageFallback: true
        },
        err: null
      };
    }
    return { data: null, err: "Page se file list parse nahi hui (password share?)" };
  }

  return { data: null, err: lastErr };
}

// ---------------------------------------------------------------------------
// FIX 5: real dlink extraction. The working recipe (matches what the terabox
// web app sends):
//   /api/download?predirection=1&app_id=250528&web=1&channel=dubox&clienttype=0
//     &jsToken=<real token from share page>&shareid=<S>&uk=<U>
//     &fid_list=[<fs_id>]&primaryid=<S>&sign=<sign>&timestamp=<ts>
//     [&sekey=<BDCLND value> for password shares][&origin=dlna]
//   Referer: https://<domain>/sharing/link?surl=<surl>
// Fallbacks: /share/download (wap) and origin=dlna streaming variant.
// ---------------------------------------------------------------------------
const ERRNO_HELP = {
  "-6": "identity/verification fail — password share par sekey(BDCLND) missing hai, ya IP/cookie risk-flagged hai",
  "-9": "file share me exist nahi karti (deleted)",
  "-20": "too many downloads — captcha/verify chahiye",
  "2": "param/shorturl galat — surl variant ya sign/timestamp check karo",
  "105": "share/list is domain/IP se blocked hai",
  "114": "share link expired ho gaya hai",
  "115": "share link cancelled/expired hai",
  "118": "share expired",
  "400310": "need verify_v2 — terabox ne is IP/cookie par slider-captcha verify maanga hai (risk control); alag IP/network se try karo",
  "4": "too many requests — thoda ruk kar retry karo"
};

function humanErrno(errno) {
  const key = String(errno);
  return ERRNO_HELP[key] || `unknown errno ${key}`;
}

// file = optional single item override (for --all style bulk downloads);
// default remains data.picked, so the old signature resolveDlink(data, surl, cookie) still works.
async function resolveDlink(data, surl, cookie, file = null) {
  const picked = file || data.picked;
  if (picked && typeof picked.dlink === "string" && picked.dlink.startsWith("http")) {
    return picked.dlink;
  }
  if (!picked || !picked.fs_id) {
    logLine("resolveDlink: picked file/fs_id missing hai");
    return "";
  }

  cookie = data.cookie || cookie;
  surl = surl || data.surl;
  const doms = [
    ...new Set(
      [
        data.domain,
        "www.terabox.app",
        "dm.terabox.app",
        "www.terabox.com",
        "dm.1024tera.com"
      ].filter(Boolean)
    )
  ];

  // Ensure we have a real jsToken (fetch share page once if needed).
  let jsToken = data.jsToken || "";
  if (!jsToken && surl && data.domain) {
    const page = await getJsToken(`https://${data.domain}/sharing/link?surl=${surl}`, cookie);
    if (page.jsToken) jsToken = page.jsToken;
    if (page.cookie && page.cookie !== cookie) cookie = page.cookie;
  }
  if (!jsToken) {
    logLine("resolveDlink: jsToken nahi mila — share page fetch fail hua (favicon/redirect check karo)");
  }

  // BDCLND cookie value kabhi pre-percent-encoded hoti hai (%2F...), kabhi raw.
  // Encode-once logic: agar "%" hai to as-is, warna ek baar encode karo.
  const sekeyRaw = data.sekey || (cookie.match(/BDCLND=([^;]+)/) || [])[1] || "";
  const sekey = sekeyRaw.includes("%") ? sekeyRaw : encodeURIComponent(sekeyRaw);
  const fidList = encodeURIComponent(
    JSON.stringify([Number(picked.fs_id) || String(picked.fs_id)])
  );
  const seenErrnos = new Set();
  const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);

  for (const dom of doms) {
    const referer = `https://${dom}/sharing/link?surl=${surl}`;
    let common =
      `app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&jsToken=${encodeURIComponent(jsToken)}` +
      `&shareid=${encodeURIComponent(data.shareid)}` +
      `&uk=${encodeURIComponent(data.uk)}` +
      `&fid_list=${fidList}` +
      `&primaryid=${encodeURIComponent(data.shareid)}` +
      `&dp-logid=${dp}`;
    if (data.sign) common += "&sign=" + encodeURIComponent(data.sign);
    if (data.timestamp) common += "&timestamp=" + encodeURIComponent(data.timestamp);
    if (sekey) common += "&sekey=" + sekey;

    const attempts = [
      ["api/download", UA_DESKTOP, `https://${dom}/api/download?predirection=1&${common}`],
      ["api/download+dlna", UA_DESKTOP, `https://${dom}/api/download?predirection=1&${common}&origin=dlna`],
      ["share/download", UA_DESKTOP, `https://${dom}/share/download?${common}`],
      ["share/download-wap", UA_MOBILE, `https://${dom}/share/download?${common}`]
    ];

    for (const [label, ua, url] of attempts) {
      const res = await getJson(url, cookie, ua, referer);
      if (res && res.errno === 0) {
        if (typeof res.dlink === "string" && res.dlink.startsWith("http")) {
          logLine(`dlink mil gaya via ${label} @ ${dom}`);
          return res.dlink;
        }
        if (Array.isArray(res.list) && res.list[0] && typeof res.list[0].dlink === "string" && res.list[0].dlink.startsWith("http")) {
          logLine(`dlink mil gaya via ${label}.list[0] @ ${dom}`);
          return res.list[0].dlink;
        }
        logLine(`${label} @ ${dom}: errno=0 par dlink empty — origin=dlna variant try ho raha hai`);
        continue;
      }
      const errno = res ? res.errno : "no-response";
      if (!seenErrnos.has(String(errno))) {
        seenErrnos.add(String(errno));
        logLine(`${label} @ ${dom}: errno=${errno} (${humanErrno(errno)})`);
      }
      if (res && res.errmsg) logLine(`${label} errmsg: ${res.errmsg}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  logLine(
    `resolveDlink FAIL — errnos: ${[...seenErrnos].join(", ") || "koi response nahi"}. ` +
      `Hints: ${[...seenErrnos].map(humanErrno).join(" | ") || "network/DNS issue"}`
  );
  return "";
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  resolveDlink,
  getJsToken,
  parseSharePage
};