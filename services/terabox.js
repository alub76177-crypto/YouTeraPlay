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

  let lastErr = "shorturlinfo fail";

  for (const base of bases) {
    const infoUrl =
      `${base}/api/shorturlinfo?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&shorturl=${encodeURIComponent(surl)}&root=1&jsToken=`;
    const info = await getJson(infoUrl, cookie, UA_DESKTOP);
    if (!info) continue;

    if (info.errno !== 0) {
      lastErr = `shorturlinfo errno=${info.errno} — share invalid ya cookie/IP risk-flagged hai`;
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

    return {
      data: {
        domain: domain || new URL(base).host,
        shareid,
        uk,
        sign: info.sign,
        timestamp: info.timestamp,
        cookie,
        picked,
        list: srcList || []
      },
      err: null
    };
  }

  return { data: null, err: lastErr };
}

// Extract direct download link (dlink) via /share/download or picked.dlink
async function resolveDlink(data, surl, cookie) {
  if (data.picked && typeof data.picked.dlink === "string" && data.picked.dlink.startsWith("http")) {
    return data.picked.dlink;
  }

  const doms = [
    ...new Set([data.domain, "www.terabox.app", "dm.terabox.app", "www.terabox.com"].filter(Boolean))
  ];
  const fidList = encodeURIComponent(JSON.stringify([Number(data.picked.fs_id) || String(data.picked.fs_id)]));

  for (const dom of doms) {
    const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
    const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
    let dlUrl =
      `https://${dom}/share/download?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&uk=${encodeURIComponent(data.uk)}&shareid=${encodeURIComponent(data.shareid)}` +
      `&fid_list=${fidList}&primaryid=${encodeURIComponent(data.shareid)}` +
      `&jsToken=&dp-logid=${dp}`;
    if (data.sign) dlUrl += "&sign=" + encodeURIComponent(data.sign);
    if (data.timestamp) dlUrl += "&timestamp=" + encodeURIComponent(data.timestamp);

    const res = await getJson(dlUrl, data.cookie || cookie, UA_DESKTOP, referer);
    if (res && res.errno === 0) {
      if (typeof res.dlink === "string" && res.dlink.startsWith("http")) return res.dlink;
      if (Array.isArray(res.list) && res.list[0] && typeof res.list[0].dlink === "string") {
        return res.list[0].dlink;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return "";
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  resolveDlink
};
