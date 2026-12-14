const { APP_ID, UA_DESKTOP, DM_DOMAINS } = require("../config/env");
const { logLine, surlOf } = require("../utils/helpers");

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function getJson(url, cookie, referer = null, timeoutMs = 6000) {
  try {
    const headers = {
      "User-Agent": UA_DESKTOP,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*"
    };
    if (referer) headers.Referer = referer;
    const r = await fetchWithTimeout(url, { headers }, timeoutMs);
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function postFormJson(url, formObj, cookie, referer = null, timeoutMs = 6000) {
  try {
    const headers = {
      "User-Agent": UA_DESKTOP,
      Cookie: cookie,
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest"
    };
    if (referer) {
      headers.Referer = referer;
      headers.Origin = new URL(referer).origin;
    }
    const body = new URLSearchParams(formObj).toString();
    const r = await fetchWithTimeout(url, { method: "POST", headers, body }, timeoutMs);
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
      15000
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

async function listFolderFiles(domain, shareid, uk, surl, dirPath, cookie, depth = 0, maxDepth = 3) {
  const variants = [...new Set([surl.slice(1), surl].filter(Boolean))];
  for (const sv of variants) {
    const url =
      `https://${domain}/share/list?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&shorturl=${encodeURIComponent(sv)}` +
      `&shareid=${encodeURIComponent(shareid)}` +
      `&uk=${encodeURIComponent(uk)}` +
      `&dir=${encodeURIComponent(dirPath)}&origin=dlna`;
    const lst = await getJson(url, cookie);
    const items = lst && lst.errno === 0 ? lst.list || [] : null;
    if (items && items.length) {
      const files = items.filter((o) => o && String(o.isdir || "0") !== "1");
      const folders = items.filter((o) => o && String(o.isdir) === "1");
      if (!files.length && folders.length && depth < maxDepth) {
        const inner = await listFolderFiles(
          domain,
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
  }
  return null;
}

async function queryShortUrlInfo(domain, surl, cookie) {
  const variants = [...new Set([surl, surl.replace(/^1/, "")].filter(Boolean))];
  let lastErr = "no_response";
  for (const sv of variants) {
    const infoUrl =
      `https://${domain}/api/shorturlinfo?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&shorturl=${encodeURIComponent(sv)}&root=1&dlink=1&jsToken=`;
    const info = await getJson(infoUrl, cookie);
    if (info && info.errno === 0 && info.shareid && info.uk) {
      return { domain, info };
    }
    if (info) lastErr = `errno=${info.errno}`;
  }
  throw new Error(lastErr);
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

  const domains = Array.isArray(DM_DOMAINS) && DM_DOMAINS.length
    ? DM_DOMAINS
    : ["dm.terabox.app", "dm.1024tera.com", "www.terabox.com", "www.1024terabox.com"];

  if (pass) {
    const vUrl =
      `https://${domains[0]}/share/verify?app_id=${APP_ID}&web=1&channel=dubox&clienttype=web` +
      `&surl=${encodeURIComponent(surl)}&pwd=${encodeURIComponent(pass)}`;
    const v = await getJson(vUrl, cookie);
    if (!v || v.errno !== 0 || !v.randsk) {
      return { data: null, err: "Share password verify nahi hua" };
    }
    cookie = (cookie ? cookie + "; " : "") + "BDCLND=" + v.randsk;
  }

  let winner;
  try {
    winner = await Promise.any(domains.map((dom) => queryShortUrlInfo(dom, surl, cookie)));
  } catch (aggErr) {
    const firstMsg = aggErr?.errors?.[0]?.message || "shorturlinfo fail";
    return { data: null, err: `TeraBox error (${firstMsg}) 閳ワ拷 share invalid ya cookie expire hai` };
  }

  const { domain, info } = winner;
  const shareid = String(info.shareid);
  const uk = String(info.uk);

  if (info.randsk && !cookie.includes("BDCLND=")) {
    cookie = cookie.replace(/;+\s*$/, "") + "; BDCLND=" + String(info.randsk);
  }

  let picked = pickFile(info.list, nameFilter, fsId);
  let srcList = info.list;

  if (!picked) {
    const folders = (info.list || []).filter((o) => o && String(o.isdir) === "1");
    if (folders.length) {
      const inner = await listFolderFiles(
        domain,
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

  logLine(`resolved @${domain} | file=${String(picked.server_filename || "").slice(0, 35)}`);

  return {
    data: {
      domain,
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

async function fetchShareTokens(dom, surl, cookie) {
  try {
    const pageUrl = `https://${dom}/wap/share/filelist?surl=${encodeURIComponent(surl)}`;
    const r = await fetchWithTimeout(
      pageUrl,
      { headers: { "User-Agent": UA_DESKTOP, Cookie: cookie } },
      5000
    );
    if (r.status !== 200) return { jsToken: "", bdstoken: "" };
    const html = await r.text();
    const jsM =
      html.match(/fn%28%22([A-F0-9]{32,128})%22%29/i) ||
      html.match(/jsToken\s*=\s*["']([^"']+)["']/i);
    const bdsM = html.match(/["']bdstoken["']\s*:\s*["']([^"']+)["']/i);
    return {
      jsToken: jsM ? jsM[1] : "",
      bdstoken: bdsM ? bdsM[1] : ""
    };
  } catch {
    return { jsToken: "", bdstoken: "" };
  }
}

async function resolveDlink(data, surl, cookie) {
  if (data.picked && typeof data.picked.dlink === "string" && data.picked.dlink.startsWith("http")) {
    return data.picked.dlink;
  }

  const dom = data.domain || "dm.terabox.app";
  const activeCookie = data.cookie || cookie;
  const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
  const fidStr = `[${data.picked.fs_id}]`;

  const metaUrl =
    `https://${dom}/api/filemetas?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&dlink=1&fsids=${encodeURIComponent(fidStr)}`;

  const [metaRes, tokens] = await Promise.all([
    getJson(metaUrl, activeCookie, referer, 5000),
    fetchShareTokens(dom, surl, activeCookie)
  ]);

  logLine(`DLINK metaRes: errno=${metaRes?.errno} jsToken=${Boolean(tokens.jsToken)}`);
  if (metaRes && metaRes.errno === 0 && Array.isArray(metaRes.info) && metaRes.info[0]?.dlink) {
    return metaRes.info[0].dlink;
  }

  const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
  let postUrl =
    `https://${dom}/share/download?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
    `&jsToken=${encodeURIComponent(tokens.jsToken)}&dp-logid=${dp}`;
  if (tokens.bdstoken) postUrl += `&bdstoken=${encodeURIComponent(tokens.bdstoken)}`;

  const postRes = await postFormJson(
    postUrl,
    {
      encrypt: "0",
      product: "share",
      uk: String(data.uk),
      primaryid: String(data.shareid),
      fid_list: fidStr,
      sign: String(data.sign || ""),
      timestamp: String(data.timestamp || "")
    },
    activeCookie,
    referer,
    5000
  );

  logLine(`DLINK postRes: errno=${postRes?.errno} msg=${postRes?.errmsg || ""}`);
  if (postRes && postRes.errno === 0) {
    if (typeof postRes.dlink === "string" && postRes.dlink.startsWith("http")) return postRes.dlink;
    if (Array.isArray(postRes.list) && postRes.list[0] && typeof postRes.list[0].dlink === "string") {
      return postRes.list[0].dlink;
    }
  }

  return "";
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  resolveDlink
};