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

function withBdclnd(cookie, randsk) {
  if (!randsk) return cookie || "";
  const base = String(cookie || "")
    .replace(/(^|;)\s*BDCLND=[^;]*/gi, (m, g1) => (g1 ? g1 : ""))
    .replace(/^\s*;+\s*/, "")
    .replace(/\s*;+\s*$/, "")
    .trim();
  return base ? base + "; BDCLND=" + randsk : "BDCLND=" + randsk;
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

const jsTokenCache = new Map();
const JS_TOKEN_TTL = 5 * 60 * 1000;

function jsTokenWire(raw) {
  if (!raw) return "";
  const t = String(raw).trim();
  if (!t) return "";
  let m = t.match(/fn%28%22([^"%]{8,200})%22%29/i);
  if (!m) m = t.match(/fn\\?\((?:\\?["']|&quot;|%22)\s*([^"'&\\%]{8,200})/i);
  if (!m) m = t.match(/^([A-Za-z0-9_-]{8,200})$/);
  if (!m) return "";
  return `fn%28%22${m[1]}%22%29`;
}

async function fetchShareTokens(dom, surl, cookie) {
  const cacheKey = dom + "|" + surl;
  const cached = jsTokenCache.get(cacheKey);
  if (cached && Date.now() - cached.at < JS_TOKEN_TTL) return cached.tokens;

  const bare = String(surl || "").replace(/^1/, "");
  const pages = [...new Set([
    `https://${dom}/sharing/link?surl=${encodeURIComponent(surl)}`,
    `https://${dom}/sharing/link?surl=${encodeURIComponent("1" + bare)}`,
    `https://${dom}/wap/share/filelist?surl=${encodeURIComponent(surl)}`
  ])];

  const grab = async (pageUrl) => {
    try {
      const r = await fetchWithTimeout(
        pageUrl,
        { headers: { "User-Agent": UA_DESKTOP, Cookie: cookie }, redirect: "follow" },
        6000
      );
      if (r.status !== 200) return null;
      const html = await r.text();
      const m =
        html.match(/fn%28%22([^"%]{16,200})%22%29/i) ||
        html.match(/fn\((?:&quot;|["'])\s*([^"'&]{16,200})/i) ||
        html.match(/["']?jsToken["']?\s*[:=]\s*["']([^"']{16,300})["']/i);
      const bdsM = html.match(/["']bdstoken["']\s*:\s*["']([^"']+)["']/i);
      if (!m && !bdsM) return null;
      return {
        jsToken: jsTokenWire(m ? m[1] : ""),
        bdstoken: bdsM ? bdsM[1] : ""
      };
    } catch {
      return null;
    }
  };

  const results = await Promise.all(pages.map(grab));
  const tokens = results.find((t) => t && (t.jsToken || t.bdstoken)) || { jsToken: "", bdstoken: "" };
  logLine(`jsToken=${tokens.jsToken ? "ok" : "miss"} bdstoken=${Boolean(tokens.bdstoken)} @${dom}`);

  if (tokens.jsToken) jsTokenCache.set(cacheKey, { tokens, at: Date.now() });
  return tokens;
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
    cookie = withBdclnd(cookie, v.randsk);
  }

  let winner;
  try {
    winner = await Promise.any(domains.map((dom) => queryShortUrlInfo(dom, surl, cookie)));
  } catch (aggErr) {
    const firstMsg = aggErr?.errors?.[0]?.message || "shorturlinfo fail";
    return { data: null, err: `TeraBox error (${firstMsg}) — share invalid ya cookie expire hai` };
  }

  const { domain, info } = winner;
  const shareid = String(info.shareid);
  const uk = String(info.uk);

  if (info.randsk && !cookie.includes("BDCLND=")) {
    cookie = withBdclnd(cookie, info.randsk);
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

  const hasDirect = typeof picked.dlink === "string" && picked.dlink.startsWith("http");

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
      list: srcList || [],
      randsk: info.randsk || null,
      _tokensPromise: hasDirect ? null : fetchShareTokens(domain, surl, cookie)
    },
    err: null
  };
}

function isVerifyBlocked(res) {
  if (!res) return false;
  if (res.errno === 400310 || res.errno === 400810) return true;
  return String(res.errmsg || "").includes("verify_v2");
}

async function saveToAccountDlink(data, surl, activeCookie, opts) {
  const dom = data.domain || "dm.terabox.app";
  const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
  const sekey = data.randsk ? decodeURIComponent(String(data.randsk)) : "";
  if (!sekey) {
    logLine("SAVE2ACCT skip: randsk nahi mila");
    return null;
  }

  const doms = [...new Set([dom, "dm.1024tera.com", "dm.terabox.app", "www.terabox.app", "www.1024terabox.com"])];
  let selfUk = null;
  let acctDom = dom;
  for (const d of doms) {
    const home = await getJson(
      `https://${d}/api/home/info?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0&needinfo=1`,
      activeCookie,
      referer,
      6000
    );
    if (home && home.data && home.data.uk) {
      selfUk = String(home.data.uk);
      acctDom = d;
      break;
    }
  }
  if (!selfUk) {
    logLine("SAVE2ACCT home/info fail sab domains pe");
    return null;
  }

  const savePath = opts.savePath || "/FromTeraBox";
  const tr = await postFormJson(
    `https://${acctDom}/share/transfer?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0`,
    {
      sekey,
      shareid: String(data.shareid),
      from: String(data.uk),
      to: selfUk,
      fid_list: `[${data.picked.fs_id}]`,
      path: savePath
    },
    activeCookie,
    referer,
    8000
  );
  logLine(`SAVE2ACCT transfer errno=${tr && tr.errno} msg=${(tr && tr.errmsg) || ""}`);
  if (!tr || tr.errno !== 0) return null;

  const name = String(data.picked.server_filename || "");
  const cand = tr.info && tr.info[0];
  const candPath = cand && ((cand.to && cand.to.path) || cand.path || "");
  let savedPath = "";
  if (candPath && name && candPath.endsWith("/" + name)) savedPath = candPath;
  else if (candPath) savedPath = candPath + "/" + name;
  else savedPath = savePath + "/" + name;
  const target = encodeURIComponent(JSON.stringify([savedPath]));
  const fm = await getJson(
    `https://${acctDom}/api/filemetas?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&dlink=1&origin=dlna&target=${target}`,
    activeCookie,
    referer,
    8000
  );
  const it = fm && Array.isArray(fm.info) && fm.info[0];
  const dlink = it && typeof it.dlink === "string" && it.dlink.startsWith("http") ? it.dlink : null;
  logLine(`SAVE2ACCT filemetas errno=${fm && fm.errno} dlink=${dlink ? "ok" : "miss"}`);

  if (opts.deleteAfter !== false && savedPath) {
    const del = await postFormJson(
      `https://${acctDom}/api/filemanager?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0&op=delete`,
      { filelist: JSON.stringify([savedPath]) },
      activeCookie,
      referer,
      6000
    );
    logLine(`SAVE2ACCT cleanup errno=${del && del.errno}`);
  }
  return dlink;
}

async function resolveDlink(data, surl, cookie, opts = {}) {
  if (data.picked && typeof data.picked.dlink === "string" && data.picked.dlink.startsWith("http")) {
    return data.picked.dlink;
  }

  const dom = data.domain || "dm.terabox.app";
  const activeCookie = data.cookie || cookie;
  const referer = `https://${dom}/wap/share/filelist?surl=${surl}`;
  const fidStr = `[${data.picked.fs_id}]`;

  let tokens = null;
  try {
    if (data._tokensPromise) tokens = await data._tokensPromise;
  } catch {}
  if (!tokens || typeof tokens !== "object") {
    tokens = await fetchShareTokens(dom, surl, activeCookie);
  }
  if (!tokens || typeof tokens !== "object") tokens = { jsToken: "", bdstoken: "" };

  const verifyParam = opts.verifyParamName || "verify_v2";

  async function tryFilemetas(tk) {
    const q = tk.jsToken ? `&jsToken=${tk.jsToken}` : "";
    const metaUrl =
      `https://${dom}/api/filemetas?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&dlink=1&fsids=${encodeURIComponent(fidStr)}${q}`;
    return getJson(metaUrl, activeCookie, referer, 5000);
  }

  async function tryPostDownload(tk) {
    const dp = Math.floor(400000000000000000 + Math.random() * 500000000000000000);
    let postUrl =
      `https://${dom}/share/download?app_id=${APP_ID}&web=1&channel=dubox&clienttype=0` +
      `&jsToken=${tk.jsToken}&dp-logid=${dp}`;
    if (tk.bdstoken) postUrl += `&bdstoken=${encodeURIComponent(tk.bdstoken)}`;
    if (opts.verifyToken) postUrl += `&${verifyParam}=${encodeURIComponent(opts.verifyToken)}`;

    const form = {
      encrypt: "0",
      product: "share",
      uk: String(data.uk),
      primaryid: String(data.shareid),
      fid_list: fidStr,
      sign: String(data.sign || ""),
      timestamp: String(data.timestamp || "")
    };
    if (opts.verifyToken) form[verifyParam] = String(opts.verifyToken);
    return postFormJson(postUrl, form, activeCookie, referer, 5000);
  }

  function dlinkOf(res) {
    if (!res || res.errno !== 0) return null;
    if (typeof res.dlink === "string" && res.dlink.startsWith("http")) return res.dlink;
    if (Array.isArray(res.list) && res.list[0] && typeof res.list[0].dlink === "string") {
      return res.list[0].dlink;
    }
    if (Array.isArray(res.info) && res.info[0] && typeof res.info[0].dlink === "string") {
      return res.info[0].dlink;
    }
    return null;
  }

  let postRes = null;
  let metaRes = null;
  let dlink = null;
  for (let attempt = 0; attempt < 2 && !dlink; attempt++) {
    if (attempt === 1) {
      jsTokenCache.delete(dom + "|" + surl);
      tokens = await fetchShareTokens(dom, surl, activeCookie);
      if (!tokens || typeof tokens !== "object") tokens = { jsToken: "", bdstoken: "" };
    }
    const [pR, mR] = await Promise.all([tryPostDownload(tokens), tryFilemetas(tokens)]);
    postRes = pR;
    metaRes = mR;
    dlink = dlinkOf(pR) || dlinkOf(mR);
    if (!(pR && (pR.errno === 4000023 || pR.errno === 450016))) break;
  }

  logLine(
    `DLINK post errno=${postRes && postRes.errno} msg=${(postRes && postRes.errmsg) || ""} | meta errno=${metaRes && metaRes.errno} | ${dlink ? "dlink mila" : "dlink fail"}`
  );

  if (!dlink && (isVerifyBlocked(postRes) || isVerifyBlocked(metaRes))) {
    logLine(
      "DLINK BLOCKED: TeraBox verify_v2 (slider captcha risk-control session/account pe hai) — browser me ek baar slider solve karke fresh cookie lagao, ya opts.verifyToken / opts.saveToAccount use karo"
    );
    if (opts.saveToAccount) {
      const sd = await saveToAccountDlink(data, surl, activeCookie, opts);
      if (sd) return sd;
      logLine("DLINK saveToAccount fallback bhi blocked/fail");
    }
    return "";
  }

  if (!dlink && opts.saveToAccount) {
    const sd = await saveToAccountDlink(data, surl, activeCookie, opts);
    if (sd) return sd;
  }

  return dlink || "";
}

module.exports = {
  getJson,
  getTextWithFinalUrl,
  resolveShare,
  resolveDlink
};