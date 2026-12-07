#!/usr/bin/env python3

"""
YouTeraPlay - TeraBox Direct CDN HLS Player           Your Videos, Your Player.
"""

import json                                           import os
import re
import time
import secrets
import mimetypes
import threading

from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urljoin, urlparse

import requests
from dotenv import load_dotenv

# Load local .env
load_dotenv()


# ============================================================
# CONFIG
# ============================================================

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

APP_ID = "250528"

UA_DESKTOP = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/122.0.0.0 Safari/537.36"
)

UA_MOBILE = (
    "Mozilla/5.0 (Linux; Android 13) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0 Mobile Safari/537.36"
)

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))

COOKIE_RAW = os.environ.get("TERABOX_COOKIE", "")
PUBLIC_BASE = os.environ.get("PUBLIC_BASE", "").rstrip("/")

PLAYLIST_TTL = int(os.environ.get("PLAYLIST_TTL", "2700"))

CONNECT_TIMEOUT = 8
API_TIMEOUT = 12
STREAM_TIMEOUT = 25

HLS_QUALITIES = [
    "M3U8_AUTO_480",
    "M3U8_AUTO_360"
]


# ============================================================
# CACHE
# ============================================================

# token -> (created_time, playlist)
playlist_cache = {}

# token -> (created_time, payload)
token_store = {}

cache_lock = threading.Lock()


def log_line(msg):
    print(
        f"[{time.strftime('%H:%M:%S')}] {msg}",
        flush=True
    )


def cookie_header():

    c = COOKIE_RAW.replace("\r", " ").replace("\n", " ").strip()

    if c.lower().startswith("cookie:"):
        c = c[7:].strip()

    return c.strip('"').strip()


# ============================================================
# TERA BOX CORE
# ============================================================

def enc(v):
    return quote(str(v), safe="")


def surl_of(url):

    parsed = urlparse(url)

    path = parsed.path
    segs = [s for s in path.split("/") if s]

    if "s" in segs:

        i = segs.index("s")

        if i + 1 < len(segs):
            return segs[i + 1].strip()

    qs = parse_qs(parsed.query)

    return (qs.get("surl") or [None])[0]


def valid_share_url(url):

    try:

        parsed = urlparse(url)

        if parsed.scheme not in ("http", "https"):
            return False

        host = (parsed.hostname or "").lower()

        allowed = (
            "terabox.com",
            "terabox.app",
            "1024terabox.com"
        )

        return any(
            host == domain or host.endswith("." + domain)
            for domain in allowed
        )

    except Exception:
        return False


def _abs(base_url, loc):
    return urljoin(base_url, loc)


def share_page_domain(sess, share_url, cookie):

    url = share_url.strip()

    try:

        for _ in range(10):

            r = sess.get(
                url,
                headers={
                    "User-Agent": UA_MOBILE,
                    "Cookie": cookie
                },
                timeout=(CONNECT_TIMEOUT, API_TIMEOUT),
                allow_redirects=False
            )

            if r.status_code in (301, 302, 303, 307, 308):

                loc = r.headers.get("Location", "")

                if not loc:
                    return None

                url = (
                    loc if loc.startswith("http")
                    else _abs(url, loc)
                )

                continue

            if r.status_code == 200:
                return urlparse(url).netloc

            log_line(
                f"share page HTTP {r.status_code}"
            )

            return None

    except Exception as e:

        log_line(
            f"share page fail: {type(e).__name__}"
        )

    return None


def get_json(sess, url, cookie, ua=UA_MOBILE):

    try:

        r = sess.get(
            url,
            headers={
                "User-Agent": ua,
                "Cookie": cookie,
                "Accept": "application/json, text/plain, */*"
            },
            timeout=(CONNECT_TIMEOUT, API_TIMEOUT)
        )

        if r.status_code != 200:

            log_line(
                f"api HTTP {r.status_code}"
            )

            return None

        return r.json()

    except Exception as e:

        log_line(
            f"api fail: {type(e).__name__}"
        )

        return None


def get_text(sess, url, cookie, referer):

    try:

        r = sess.get(
            url,
            headers={
                "User-Agent": UA_DESKTOP,
                "Cookie": cookie,
                "Referer": referer
            },
            timeout=(CONNECT_TIMEOUT, STREAM_TIMEOUT)
        )

        if r.status_code != 200:

            log_line(
                f"streaming HTTP {r.status_code}"
            )

            return None

        return r.text

    except Exception as e:

        log_line(
            f"streaming fail: {type(e).__name__}"
        )

        return None


def pick_file(items, name_filter=None, fs_id=None):

    files = []

    for o in items or []:

        if not isinstance(o, dict):
            continue

        if str(o.get("isdir", "0")) == "1":
            continue

        files.append(o)

    if fs_id:

        for o in files:

            if str(o.get("fs_id")) == str(fs_id):
                return o

        return None

    if name_filter:

        nf = name_filter.lower()

        matches = [
            o for o in files
            if nf in str(
                o.get("server_filename", "")
            ).lower()
        ]

        if matches:
            files = matches

    best_v = None
    best_v_size = -1

    best = None
    best_size = -1

    for o in files:

        size = int(o.get("size") or 0)

        if size > best_size:

            best_size = size
            best = o

        if (
            str(o.get("category")) == "1"
            and size > best_v_size
        ):

            best_v_size = size
            best_v = o

    return best_v or best


SHARE_LIST_BASES = [
    "https://www.terabox.app",
    "https://dm.terabox.app",
    "https://www.terabox.com",
    "https://dm.1024tera.com"
]


def share_list_once(
    sess,
    base,
    surl_variant,
    shareid,
    uk,
    dir_path,
    cookie
):

    url = (
        base
        + "/share/list?app_id=" + APP_ID
        + "&web=1&channel=dubox&clienttype=0"
        + "&shorturl=" + enc(surl_variant)
        + "&shareid=" + enc(shareid)
        + "&uk=" + enc(uk)
        + "&dir=" + enc(dir_path)
        + "&origin=dlna"
    )

    lst = get_json(
        sess,
        url,
        cookie,
        UA_DESKTOP
    )

    if not lst:
        return None

    if lst.get("errno") != 0:

        log_line(
            f"share/list error @{base}: "
            f"errno={lst.get('errno')}"
        )

        return None

    return lst.get("list") or []


def list_folder_files(
    sess,
    shareid,
    uk,
    surl,
    dir_path,
    cookie,
    depth=0,
    max_depth=3
):

    variants = []

    for v in (surl[1:], surl):

        if v and v not in variants:
            variants.append(v)

    for base in SHARE_LIST_BASES:

        for sv in variants:

            items = share_list_once(
                sess,
                base,
                sv,
                shareid,
                uk,
                dir_path,
                cookie
            )

            if items:

                files = [
                    o for o in items
                    if isinstance(o, dict)
                    and str(o.get("isdir", "0")) != "1"
                ]

                folders = [
                    o for o in items
                    if isinstance(o, dict)
                    and str(o.get("isdir")) == "1"
                ]

                if (
                    not files
                    and folders
                    and depth < max_depth
                ):

                    inner = list_folder_files(
                        sess,
                        shareid,
                        uk,
                        surl,
                        str(folders[0].get("path") or ""),
                        cookie,
                        depth + 1,
                        max_depth
                    )

                    if inner:
                        return inner

                log_line(
                    f"share/list OK @{base}: "
                    f"{len(items)} items"
                )

                return items

            time.sleep(0.2)

    log_line(
        "share/list failed on all domains"
    )

    return None


def resolve(
    sess,
    share_url,
    cookie,
    name_filter=None,
    fs_id=None,
    pwd=None
):

    surl = surl_of(share_url)

    if not surl:

        return None, (
            "Share URL se surl nahi nikla"
        )

    frag = urlparse(share_url).fragment or ""

    pwd = pwd or (
        parse_qs(
            urlparse(share_url).query
        ).get("pwd") or [None]
    )[0]

    if not pwd:

        m = re.search(
            r"pwd=([^&\s]+)",
            frag
        )

        pwd = m.group(1) if m else None

    if pwd:

        verify_url = (
            "https://www.terabox.com/share/verify"
            "?app_id=" + APP_ID
            + "&web=1&channel=dubox&clienttype=web"
            + "&surl=" + enc(surl)
            + "&pwd=" + enc(pwd)
        )

        v = get_json(
            sess,
            verify_url,
            cookie,
            UA_DESKTOP
        )

        if (
            not v
            or v.get("errno") != 0
            or not v.get("randsk")
        ):

            return None, (
                "Share password verify nahi hua"
            )

        cookie = (
            (cookie + "; " if cookie else "")
            + "BDCLND=" + v["randsk"]
        )

    domain = share_page_domain(
        sess,
        share_url,
        cookie
    )

    log_line(
        f"final domain: {domain}"
    )

    bases = []

    for d in (
        f"https://{domain}" if domain else None,
        "https://www.terabox.app",
        "https://dm.terabox.app",
        "https://www.terabox.com",
        "https://dm.1024tera.com"
    ):

        if d and d not in bases:
            bases.append(d)

    last_err = "shorturlinfo fail"

    for base in bases:

        info_url = (
            base
            + "/api/shorturlinfo?app_id=" + APP_ID
            + "&web=1&channel=dubox&clienttype=0"
            + "&shorturl=" + enc(surl)
            + "&root=1&jsToken="
        )

        info = get_json(
            sess,
            info_url,
            cookie,
            UA_DESKTOP
        )

        if not info:

            last_err = (
                f"shorturlinfo network fail ({base})"
            )

            continue

        if info.get("errno") != 0:

            last_err = (
                f"shorturlinfo errno={info.get('errno')} "
                "— share invalid ya cookie/IP risk-flagged hai"
            )

            continue

        shareid = str(info.get("shareid") or "")
        uk = str(info.get("uk") or "")

        if not shareid or not uk:

            last_err = "shareid/uk missing"

            continue

        if (
            info.get("randsk")
            and "BDCLND=" not in cookie
        ):

            cookie = (
                cookie.rstrip("; ")
                + "; BDCLND="
                + str(info["randsk"])
            )

        picked = pick_file(
            info.get("list"),
            name_filter,
            fs_id
        )

        src_list = info.get("list")

        if picked is None:

            folders = [
                o for o in (info.get("list") or [])
                if isinstance(o, dict)
                and str(o.get("isdir")) == "1"
            ]

            if folders:

                inner = list_folder_files(
                    sess,
                    shareid,
                    uk,
                    surl,
                    str(folders[0].get("path") or ""),
                    cookie
                )

                if inner:

                    picked = pick_file(
                        inner,
                        name_filter,
                        fs_id
                    )

                    if picked is not None:
                        src_list = inner

        if picked is None:

            return None, (
                "Share me koi file nahi mili. "
                "/files endpoint se list dekho"
            )

        return {
            "domain": domain or urlparse(base).netloc,
            "shareid": shareid,
            "uk": uk,
            "sign": info.get("sign"),
            "timestamp": info.get("timestamp"),
            "picked": picked,
            "list": src_list or []
        }, None

    return None, last_err


# ============================================================
# STREAMING URL
# ============================================================

def streaming_url(
    domain,
    quality,
    shareid,
    uk,
    sign,
    ts,
    fs_id
):

    import random

    dp = random.randint(
        400000000000000000,
        999999999999999999
    )

    u = (
        f"https://{domain}/share/streaming"
        f"?app_id={APP_ID}"
        f"&web=1&channel=dubox"
        f"&clienttype=0"
        f"&uk={enc(uk)}"
        f"&shareid={enc(shareid)}"
        f"&fid={enc(fs_id)}"
        f"&type={quality}"
        f"&esl=1&isplayer=1&ehps=1"
        f"&jsToken=&dp-logid={dp}"
    )

    if sign:
        u += "&sign=" + enc(sign)

    if ts:
        u += "&timestamp=" + enc(ts)

    return u


def is_full_playlist(text):

    if not text.startswith("#EXTM3U"):
        return False

    dur = 0.0

    for line in text.splitlines():

        if line.startswith("#EXTINF:"):

            try:

                dur += float(
                    line[8:].split(",")[0].strip()
                )

            except ValueError:
                pass

    return dur > 35.0


def playlist_meta(text):

    segs = [
        l for l in text.splitlines()
        if l.strip() and not l.startswith("#")
    ]

    dur = 0.0

    for line in text.splitlines():

        if line.startswith("#EXTINF:"):

            try:

                dur += float(
                    line[8:].split(",")[0].strip()
                )

            except ValueError:
                pass

    return len(segs), round(dur)


def fetch_playlist(
    sess,
    r,
    surl,
    cookie,
    q_pref=None,
    domains=None
):

    order = HLS_QUALITIES

    if q_pref:

        q = f"M3U8_AUTO_{q_pref}"

        if q in HLS_QUALITIES:

            order = (
                [q]
                + [
                    x for x in HLS_QUALITIES
                    if x != q
                ]
            )

    doms = domains or [r["domain"]]

    for dom in doms:

        referer = (
            f"https://{dom}/wap/share/filelist?surl={surl}"
        )

        for quality in order:

            url = streaming_url(
                dom,
                quality,
                r["shareid"],
                r["uk"],
                r["sign"],
                r["timestamp"],
                r["picked"]["fs_id"]
            )

            body = get_text(
                sess,
                url,
                cookie,
                referer
            )

            if body and is_full_playlist(body):

                n, d = playlist_meta(body)

                log_line(
                    f"HLS {quality} @{dom}: "
                    f"{n} segments, {d}s"
                )

                return quality, body

            log_line(
                f"HLS {quality} @{dom}: "
                "playlist unavailable"
            )

            time.sleep(0.3)

    return None, (
        "Koi bhi quality/domain ka full playlist nahi mila. "
        "Video transcode unavailable ho sakta hai ya "
        "cookie/IP risk-flagged ho sakta hai."
    )


# ============================================================
# OPAQUE PLAYLIST TOKENS
# ============================================================

def make_token(payload):

    token = secrets.token_urlsafe(32)

    with cache_lock:

        token_store[token] = (
            time.time(),
            payload
        )

    return token


def normalize_token(token):

    token = (token or "").strip()

    if token.endswith(".m3u8"):
        token = token[:-5]

    return token


def verify_token(token):

    token = normalize_token(token)

    with cache_lock:

        item = token_store.get(token)

        if not item:
            return None

        created, payload = item

        if time.time() - created > PLAYLIST_TTL:

            token_store.pop(token, None)
            playlist_cache.pop(token, None)

            return None

        return payload


# ============================================================
# BASE URL
# ============================================================

def base_url_of(handler):

    if PUBLIC_BASE:
        return PUBLIC_BASE

    host = (
        handler.headers.get("X-Forwarded-Host")
        or handler.headers.get("Host")
        or f"localhost:{PORT}"
    )

    proto = (
        handler.headers.get("X-Forwarded-Proto")
        or "http"
    )

    return f"{proto}://{host}"


# ============================================================
# HTTP HANDLER
# ============================================================

class Handler(BaseHTTPRequestHandler):

    protocol_version = "HTTP/1.1"

    server_version = "YouTeraPlay/1.0"

    def log_message(self, fmt, *args):
        pass

    def send_json(self, obj, code=200):

        body = json.dumps(
            obj,
            ensure_ascii=False
        ).encode()

        self.send_response(code)

        self.send_header(
            "Content-Type",
            "application/json; charset=utf-8"
        )

        self.send_header(
            "Content-Length",
            str(len(body))
        )

        self.send_header(
            "Access-Control-Allow-Origin",
            "*"
        )

        self.end_headers()

        self.wfile.write(body)

    def send_text(
        self,
        text,
        content_type,
        code=200
    ):

        body = text.encode()

        self.send_response(code)

        self.send_header(
            "Content-Type",
            content_type
        )

        self.send_header(
            "Content-Length",
            str(len(body))
        )

        self.send_header(
            "Access-Control-Allow-Origin",
            "*"
        )

        self.end_headers()

        self.wfile.write(body)

    def qparams(self):

        return {
            k: v[0]
            for k, v in parse_qs(
                urlparse(self.path).query
            ).items()
        }

    # --------------------------------------------------------
    # STATIC WEBSITE FILES
    # --------------------------------------------------------

    def serve_static(self, file_path):

        try:

            root = STATIC_DIR.resolve()

            requested = (
                root / file_path
            ).resolve()

            try:
                requested.relative_to(root)

            except ValueError:

                return self.send_json(
                    {
                        "ok": False,
                        "error": "Invalid path"
                    },
                    403
                )

            if not requested.is_file():

                return self.send_json(
                    {
                        "ok": False,
                        "error": "File not found"
                    },
                    404
                )

            content_type = (
                mimetypes.guess_type(
                    str(requested)
                )[0]
                or "application/octet-stream"
            )

            body = requested.read_bytes()

            self.send_response(200)

            self.send_header(
                "Content-Type",
                content_type
            )

            self.send_header(
                "Content-Length",
                str(len(body))
            )

            self.end_headers()

            self.wfile.write(body)

        except Exception:

            self.send_json(
                {
                    "ok": False,
                    "error": "Unable to serve file"
                },
                500
            )

    # --------------------------------------------------------
    # PLAYLIST BUILDER
    # --------------------------------------------------------

    def build_playlist(
        self,
        url,
        pwd,
        name_filter,
        fs_id,
        q_pref
    ):

        cookie = cookie_header()

        if not cookie:

            raise ValueError(
                "TERABOX_COOKIE set nahi hai. "
                "Server environment check karo."
            )

        sess = requests.Session()

        r, err = resolve(
            sess,
            url,
            cookie,
            name_filter,
            fs_id,
            pwd
        )

        if not r:
            raise ValueError(err)

        surl = surl_of(url)

        doms = []

        for d in (
            r["domain"],
            "dm.terabox.app",
            "dm.1024tera.com"
        ):

            if d and d not in doms:
                doms.append(d)

        doms.sort(
            key=lambda d: (
                0 if d.startswith("dm.") else 1
            )
        )

        quality, text = fetch_playlist(
            sess,
            r,
            surl,
            cookie,
            q_pref,
            doms
        )

        if not quality:

            log_line(
                "Playlist failed. Retrying after 25 seconds."
            )

            time.sleep(25)

            r2, err2 = resolve(
                sess,
                url,
                cookie,
                name_filter,
                fs_id,
                pwd
            )

            if r2:

                quality, text = fetch_playlist(
                    sess,
                    r2,
                    surl,
                    cookie,
                    q_pref,
                    doms
                )

        if not quality:
            raise ValueError(text)

        name = str(
            r["picked"].get(
                "server_filename",
                "video"
            )
        )

        size = int(
            r["picked"].get("size") or 0
        )

        return quality, text, {
            "file": name,
            "size": size
        }

    # --------------------------------------------------------
    # GET
    # --------------------------------------------------------

    def do_GET(self):

        path = urlparse(self.path).path

        q = self.qparams()

        if path == "/":

            return self.serve_static(
                "index.html"
            )

        if path.startswith("/static/"):

            return self.serve_static(
                path[len("/static/"):]
            )

        if path == "/health":

            with cache_lock:
                cached = len(playlist_cache)

            return self.send_json({
                "ok": True,
                "cookie_set": bool(cookie_header()),
                "cached_playlists": cached
            })

        if path == "/files":

            return self.route_files(q)

        if path == "/create":

            return self.route_create(q)

        if path == "/fast_stream":

            return self.route_fast_stream(q)

        return self.send_json(
            {
                "ok": False,
                "error": "unknown endpoint"
            },
            404
        )

    # --------------------------------------------------------
    # POST
    # --------------------------------------------------------

    def do_POST(self):

        if urlparse(self.path).path != "/create":

            return self.send_json(
                {
                    "ok": False,
                    "error": "POST sirf /create"
                },
                404
            )

        try:

            n = int(
                self.headers.get("Content-Length") or 0
            )

            if n <= 0 or n > 16384:

                return self.send_json(
                    {
                        "ok": False,
                        "error": "Invalid request size"
                    },
                    400
                )

            raw = self.rfile.read(n).decode()

            if raw.strip().startswith("{"):

                data = json.loads(raw)

            else:

                data = {
                    k: v[0]
                    for k, v in parse_qs(raw).items()
                }

            if not isinstance(data, dict):

                return self.send_json(
                    {
                        "ok": False,
                        "error": "Invalid JSON body"
                    },
                    400
                )

        except Exception:

            return self.send_json(
                {
                    "ok": False,
                    "error": "Invalid POST body"
                },
                400
            )

        return self.route_create(data)

    # --------------------------------------------------------
    # HEAD
    # --------------------------------------------------------

    def do_HEAD(self):

        path = urlparse(self.path).path

        if path != "/fast_stream":

            self.send_response(405)
            self.send_header("Content-Length", "0")
            self.end_headers()

            return

        q = self.qparams()

        raw_token = normalize_token(
            q.get("token", "")
        )

        payload = verify_token(raw_token)

        if not payload:

            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()

            return

        text = self.get_playlist_text(
            raw_token,
            payload
        )

        if text is None:

            self.send_response(502)
            self.send_header("Content-Length", "0")
            self.end_headers()

            return

        body = text.encode()

        self.send_response(200)

        self.send_header(
            "Content-Type",
            "application/vnd.apple.mpegurl"
        )

        self.send_header(
            "Content-Length",
            str(len(body))
        )

        self.end_headers()

    # --------------------------------------------------------
    # FILE LIST
    # --------------------------------------------------------

    def route_files(self, q):

        url = (q.get("url") or "").strip()

        if not url:

            return self.send_json(
                {
                    "ok": False,
                    "error": "url parameter required"
                },
                400
            )

        if not valid_share_url(url):

            return self.send_json(
                {
                    "ok": False,
                    "error": "Invalid TeraBox URL"
                },
                400
            )

        cookie = cookie_header()

        if not cookie:

            return self.send_json(
                {
                    "ok": False,
                    "error": "TeraBox cookie missing"
                },
                400
            )

        sess = requests.Session()

        r, err = resolve(
            sess,
            url,
            cookie
        )

        if not r:

            return self.send_json(
                {
                    "ok": False,
                    "error": err
                },
                400
            )

        files = []

        for o in r.get("list") or []:

            if (
                not isinstance(o, dict)
                or str(o.get("isdir", "0")) == "1"
            ):
                continue

            files.append({
                "name": str(
                    o.get("server_filename", "")
                ),
                "fs_id": str(
                    o.get("fs_id", "")
                ),
                "size_mb": round(
                    int(o.get("size") or 0) / 1048576,
                    1
                ),
                "video": (
                    str(o.get("category")) == "1"
                )
            })

        files.sort(
            key=lambda f: f["size_mb"],
            reverse=True
        )

        return self.send_json({
            "ok": True,
            "domain": r["domain"],
            "count": len(files),
            "default_pick": str(
                r["picked"].get("server_filename")
            ),
            "files": files
        })

    # --------------------------------------------------------
    # CREATE PLAYLIST
    # --------------------------------------------------------

    def route_create(self, p):

        url = (p.get("url") or "").strip()

        pwd = (p.get("pwd") or "").strip()

        name_filter = (
            (p.get("file") or "").strip() or None
        )

        fs_id = (
            (p.get("fs_id") or "").strip() or None
        )

        q_pref = (
            (p.get("q") or "").strip() or None
        )

        if not url:

            return self.send_json(
                {
                    "ok": False,
                    "error": "TeraBox URL required"
                },
                400
            )

        if not valid_share_url(url):

            return self.send_json(
                {
                    "ok": False,
                    "error": "Invalid TeraBox share URL"
                },
                400
            )

        if not surl_of(url):

            return self.send_json(
                {
                    "ok": False,
                    "error": "Invalid share URL"
                },
                400
            )

        if q_pref and q_pref not in ("480", "360"):

            return self.send_json(
                {
                    "ok": False,
                    "error": "Supported quality: 480 or 360"
                },
                400
            )

        t0 = time.time()

        try:

            quality, text, meta = self.build_playlist(
                url,
                pwd,
                name_filter,
                fs_id,
                q_pref
            )

        except ValueError as e:

            return self.send_json(
                {
                    "ok": False,
                    "error": str(e)
                },
                400
            )

        except Exception as e:

            log_line(
                f"CREATE error: {type(e).__name__}"
            )

            return self.send_json(
                {
                    "ok": False,
                    "error": "Unable to resolve this link"
                },
                500
            )

        n, dur = playlist_meta(text)

        payload = {
            "u": url,
            "p": pwd,
            "f": name_filter or "",
            "i": fs_id or "",
            "q": q_pref or ""
        }

        token = make_token(payload)

        with cache_lock:

            playlist_cache[token] = (
                time.time(),
                text
            )

        base = base_url_of(self)

        play_url = (
            f"{base}/fast_stream"
            f"?token={token}.m3u8"
        )

        elapsed = round(
            time.time() - t0,
            1
        )

        log_line(
            f"CREATE OK: {meta['file'][:50]} "
            f"quality={quality} "
            f"segments={n} "
            f"duration={dur}s "
            f"time={elapsed}s"
        )

        return self.send_json({
            "ok": True,
            "play_url": play_url,
            "token": f"{token}.m3u8",
            "file": meta["file"],
            "size_mb": round(
                meta["size"] / 1048576,
                1
            ),
            "quality": quality,
            "segments": n,
            "duration_s": dur,
            "resolve_seconds": elapsed
        })

    # --------------------------------------------------------
    # GET CACHED OR REFRESHED PLAYLIST
    # --------------------------------------------------------

    def get_playlist_text(self, token, payload):

        with cache_lock:

            hit = playlist_cache.get(token)

            if (
                hit
                and time.time() - hit[0] < PLAYLIST_TTL
            ):

                return hit[1]

        try:

            quality, text, meta = self.build_playlist(
                payload["u"],
                payload.get("p", ""),
                payload.get("f") or None,
                payload.get("i") or None,
                payload.get("q") or None
            )

        except Exception as e:

            log_line(
                f"fast_stream resolve fail: "
                f"{type(e).__name__}"
            )

            return None

        with cache_lock:

            playlist_cache[token] = (
                time.time(),
                text
            )

        return text

    # --------------------------------------------------------
    # FAST STREAM
    # --------------------------------------------------------

    def route_fast_stream(self, q):

        raw_token = normalize_token(
            q.get("token", "")
        )

        payload = verify_token(raw_token)

        if not payload:

            return self.send_json(
                {
                    "ok": False,
                    "error": "Invalid or expired token. Create a new link."
                },
                403
            )

        text = self.get_playlist_text(
            raw_token,
            payload
        )

        if text is None:

            return self.send_json(
                {
                    "ok": False,
                    "error": "Playlist fetch failed. Create a fresh link."
                },
                502
            )

        log_line(
            f"fast_stream served: {len(text) // 1024} KB"
        )

        return self.send_text(
            text,
            "application/vnd.apple.mpegurl"
        )


# ============================================================
# SERVER
# ============================================================

def cleanup_cache():

    while True:

        time.sleep(300)

        now = time.time()

        with cache_lock:

            expired = [
                token
                for token, item in token_store.items()
                if now - item[0] > PLAYLIST_TTL
            ]

            for token in expired:

                token_store.pop(token, None)
                playlist_cache.pop(token, None)

            log_line(
                f"Cache cleanup: {len(expired)} expired"
            )


def main():

    if not cookie_header():

        log_line(
            "WARNING: TERABOX_COOKIE missing"
        )

    if not STATIC_DIR.exists():

        log_line(
            "WARNING: static directory missing"
        )

    if not (STATIC_DIR / "index.html").is_file():

        log_line(
            "WARNING: static/index.html missing"
        )

    cleanup_thread = threading.Thread(
        target=cleanup_cache,
        daemon=True
    )

    cleanup_thread.start()

    srv = ThreadingHTTPServer(
        (HOST, PORT),
        Handler
    )

    srv.daemon_threads = True

    log_line(
        f"YouTeraPlay running on "
        f"http://{HOST}:{PORT}"
    )

    try:

        srv.serve_forever()

    except KeyboardInterrupt:

        log_line("Server stopping...")

    finally:

        srv.server_close()


if __name__ == "__main__":

    main()