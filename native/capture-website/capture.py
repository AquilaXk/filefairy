#!/usr/bin/env python3
"""Website capture driver: loads one page in Qt WebEngine (Chromium) and writes it as a PDF, a PNG or a JPEG.

The worker runs this program as a separate sandboxed process inside an isolated network namespace (src/lib/capture/website-capture.ts).
It reads one JSON request file (argv[1]) and prints one JSON line on standard output. When given `proxySocket` (an AF_UNIX gate
socket across the network namespace boundary), this program brings loopback up inside the isolated namespace and relays an ephemeral
local 127.0.0.1 TCP listener to `proxySocket`, so the browser has no host network access and every request goes to the SSRF-checking
gate (`capture-gate.ts`). `proxyPort` remains supported for standalone local checks; browser-side restrictions additionally limit URLs to
http/https/data/about/blob, block file access, popups, downloads, device permissions, plug-ins, direct WebRTC UDP, and persistent state.

Request fields: url, format (pdf|png|jpg), proxySocket|proxyPort, timeoutMs, waitUntil (load|idle), delayMs, viewport {width, height, scale},
fullPage, quality, userAgent, pdf {paper|width+height (mm), landscape, margin (mm), printBackground, scale}, output (file name).
Result fields: ok, output, finalUrl, title, blocked (URLs the browser refused), or ok=false with code and detail.
"""
import errno
import fcntl
import json
import math
import os
import re
import selectors
import socket
import struct
import sys
import threading

from urllib.parse import unquote, urlsplit

OFFLINE_HTML_MODE = 'offline_html'
MAX_OFFLINE_HTML_BYTES = 16 * 1024 * 1024
MAX_OFFLINE_PDF_BYTES = 256 * 1024 * 1024
OFFLINE_ALLOWED_SCHEMES = ('data', 'about')
OFFLINE_ALLOWED_DATA_PREFIXES = (
    'data:image/',
    'data:font/',
    'data:text/css',
    'data:application/font-',
    'data:application/x-font-',
    'data:application/vnd.ms-fontobject',
    'data:application/octet-stream',
)

MAX_FULL_PAGE_HEIGHT = 16384
MAX_DELAY_MS = 30000
MAX_MARGIN_MM = 50.0
MAX_CAPTURE_HEADERS = 32
MAX_CAPTURE_COOKIES = 32
FORBIDDEN_HEADER_NAMES = frozenset((
    'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
    'te', 'upgrade', 'trailer', 'proxy-authorization', 'proxy-authenticate',
    'proxy-connection', 'cookie', 'set-cookie', 'origin', 'referer',
    'x-real-ip', 'authorization',
))
FORBIDDEN_HEADER_PREFIXES = ('proxy-', 'sec-', 'x-forwarded-')
COOKIE_BANNER_DISMISS_SCRIPT = (
    '(function(){'
    'var sels=['
    '"#onetrust-accept-btn-handler",'
    '"#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",'
    '"#didomi-notice-agree-button",'
    '"button[data-testid=\\"cookie-policy-dialog-accept-button\\"]",'
    '"button[aria-label*=\\"accept\\" i][aria-label*=\\"cookie\\" i]"'
    '];'
    'for(var i=0;i<sels.length;i++){try{var el=document.querySelector(sels[i]);if(el&&el.click)el.click();}catch(e){}}'
    'var hide=["#onetrust-banner-sdk","#CybotCookiebotDialog","#didomi-host",".cookie-banner",".cookie-consent","#cookie-notice"];'
    'for(var j=0;j<hide.length;j++){try{document.querySelectorAll(hide[j]).forEach(function(n){n.style.setProperty("display","none","important");});}catch(e){}}'
    '})();'
)


CSS_DISALLOWED_RE = re.compile(
    r'@(?:import|namespace)\b|\b(?:expression|image-set|-webkit-image-set|cross-fade|element|src)\s*\(|(?:-moz-binding|behavior)\s*:',
    re.IGNORECASE,
)
CSS_URL_HEAD_RE = re.compile(r'(?:^|[^A-Za-z0-9_-])url\s*\(', re.IGNORECASE)
CSS_SAFE_DATA_IMAGE_RE = re.compile(
    r'^data:image/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$',
    re.IGNORECASE,
)


def is_safe_add_css(raw_css):
    if not isinstance(raw_css, str) or not raw_css or len(raw_css) > 32768:
        return False
    if '\x00' in raw_css or '\\' in raw_css:
        return False
    out = []
    i = 0
    n = len(raw_css)
    while i < n:
        ch = raw_css[i]
        if ch in ('"', "'"):
            end = raw_css.find(ch, i + 1)
            if end == -1:
                return False
            out.append(raw_css[i:end + 1])
            i = end + 1
            continue
        if ch == '/' and i + 1 < n and raw_css[i + 1] == '*':
            end = raw_css.find('*/', i + 2)
            if end == -1:
                return False
            out.append(' ')
            i = end + 2
            continue
        out.append(ch)
        i += 1
    stripped = ''.join(out)
    if CSS_DISALLOWED_RE.search(stripped):
        return False
    for match in CSS_URL_HEAD_RE.finditer(stripped):
        pos = match.end()
        while pos < len(stripped) and stripped[pos].isspace():
            pos += 1
        if pos >= len(stripped):
            return False
        quote = stripped[pos]
        if quote in ('"', "'"):
            close_q = stripped.find(quote, pos + 1)
            if close_q == -1:
                return False
            target = stripped[pos + 1:close_q].strip()
            after = close_q + 1
            while after < len(stripped) and stripped[after].isspace():
                after += 1
            if after >= len(stripped) or stripped[after] != ')':
                return False
        else:
            close_p = stripped.find(')', pos)
            if close_p == -1:
                return False
            target = stripped[pos:close_p].strip()
            if any(c in target for c in '"\'() \t\r\n'):
                return False
        if not CSS_SAFE_DATA_IMAGE_RE.match(target):
            return False
    return True


def normalized_origin(raw_url):
    parsed = urlsplit(str(raw_url or ''))
    scheme = (parsed.scheme or '').lower()
    host = (parsed.hostname or '').lower()
    if scheme not in ('http', 'https') or not host:
        return None
    port = parsed.port
    if port is None:
        port = 443 if scheme == 'https' else 80
    return (scheme, host, port)


def same_origin(url_a, url_b):
    origin_a = normalized_origin(url_a)
    origin_b = normalized_origin(url_b)
    return origin_a is not None and origin_a == origin_b


def sanitize_capture_headers(raw_headers):
    if not isinstance(raw_headers, dict):
        return []
    safe = []
    for name, value in raw_headers.items():
        if len(safe) >= MAX_CAPTURE_HEADERS:
            break
        if not isinstance(name, str) or not isinstance(value, str):
            continue
        low = name.strip().lower()
        if not low or low in FORBIDDEN_HEADER_NAMES or any(low.startswith(p) for p in FORBIDDEN_HEADER_PREFIXES):
            continue
        if any(ch in name for ch in '\r\n\x00:') or any(ch in value for ch in '\r\n\x00'):
            continue
        if any(ord(ch) > 0xff for ch in name) or any(ord(ch) > 0xff for ch in value):
            continue
        safe.append((name.strip(), value))
    return safe


def sanitize_capture_cookies(raw_cookies, target_url):
    origin = normalized_origin(target_url)
    if origin is None or not isinstance(raw_cookies, list):
        return []
    scheme, target_host, _port = origin
    safe = []
    for item in raw_cookies:
        if len(safe) >= MAX_CAPTURE_COOKIES:
            break
        if not isinstance(item, dict):
            continue
        name = item.get('name')
        value = item.get('value')
        if not isinstance(name, str) or not name or not isinstance(value, str):
            continue
        if any(ch in name for ch in '\r\n\x00; =') or any(ch in value for ch in '\r\n\x00;'):
            continue
        domain = item.get('domain')
        if domain is not None:
            if not isinstance(domain, str) or domain.startswith('.') or domain.strip().lower() != target_host:
                continue
        path_val = item.get('path', '/')
        if not isinstance(path_val, str) or not path_val.startswith('/') or any(ch in path_val for ch in '\r\n\x00;'):
            path_val = '/'
        raw_same_site = item.get('sameSite')
        same_site = raw_same_site if raw_same_site in ('Strict', 'Lax', 'None') else 'Lax'
        secure = True if scheme == 'https' else bool(item.get('secure', False))
        safe.append({
            'name': name,
            'value': value,
            'domain': target_host,
            'hostOnly': True,
            'path': path_val,
            'secure': secure,
            'httpOnly': bool(item.get('httpOnly', False)),
            'sameSite': same_site,
        })
    return safe


def build_css_media_script(css_media):
    if css_media not in ('screen', 'print'):
        return None
    other = 'print' if css_media == 'screen' else 'screen'
    return (
        '(function(){'
        'var want=' + json.dumps(css_media) + ',drop=' + json.dumps(other) + ';'
        'function rewriteMediaText(t){'
        'if(!t)return t;'
        'var low=t.trim().toLowerCase();'
        'if(low===drop)return "not all";'
        'if(low===want)return "all";'
        'var parts=t.split(",").map(function(p){'
        'var s=p.trim();var l=s.toLowerCase();'
        'if(l===drop||l.indexOf(drop+" ")===0||l.indexOf("only "+drop)===0)return "not all";'
        'if(l===want)return "all";'
        'if(l.indexOf("only "+want+" ")===0)return "all "+s.slice(("only "+want+" ").length);'
        'if(l.indexOf(want+" ")===0)return "all "+s.slice((want+" ").length);'
        'return s;'
        '});'
        'return parts.join(", ");'
        '}'
        'document.querySelectorAll("link[rel=stylesheet][media],style[media]").forEach(function(el){'
        'var m=el.getAttribute("media");if(m){el.setAttribute("media",rewriteMediaText(m));}'
        '});'
        'for(var i=0;i<document.styleSheets.length;i++){'
        'var ss=document.styleSheets[i];'
        'try{'
        'if(ss.media&&ss.media.mediaText){ss.media.mediaText=rewriteMediaText(ss.media.mediaText);}'
        'var rules=ss.cssRules||[];'
        'for(var j=0;j<rules.length;j++){'
        'var r=rules[j];'
        'if(r.type===4&&r.media&&r.media.mediaText){r.media.mediaText=rewriteMediaText(r.media.mediaText);}'
        '}'
        '}catch(e){}'
        '}'
        '})();'
    )


def extract_pdf_margins_mm(pdf_spec):
    if not isinstance(pdf_spec, dict):
        return (10.0, 10.0, 10.0, 10.0)
    base = max(0.0, min(parse_guarded_float(pdf_spec.get('margin'), 10.0), MAX_MARGIN_MM))
    top = max(0.0, min(parse_guarded_float(pdf_spec.get('marginTop'), base), MAX_MARGIN_MM))
    right = max(0.0, min(parse_guarded_float(pdf_spec.get('marginRight'), base), MAX_MARGIN_MM))
    bottom = max(0.0, min(parse_guarded_float(pdf_spec.get('marginBottom'), base), MAX_MARGIN_MM))
    left = max(0.0, min(parse_guarded_float(pdf_spec.get('marginLeft'), base), MAX_MARGIN_MM))
    return (left, top, right, bottom)
IDLE_QUIET_MS = 500
SETTLE_MS = 300
DEFAULT_TIMEOUT_MS = 30000
MAX_UNIX_SOCKET_PATH_BYTES = 107 if sys.platform.startswith('linux') else 103
MAX_RELAY_CONNECTIONS = 128
RELAY_BUFFER_BYTES = 65536
RELAY_HIGH_WATER_BYTES = 262144
RELAY_DISCARD_LIMIT_BYTES = 2 * 1024 * 1024
IFF_UP = 0x1
SIOCGIFFLAGS = 0x8913
SIOCSIFFLAGS = 0x8914
MM_PER_INCH = 25.4
PAPERS = {'A3': 'A3', 'A4': 'A4', 'A5': 'A5', 'Letter': 'Letter', 'Legal': 'Legal', 'Tabloid': 'Tabloid'}
ALLOWED_SCHEMES = ('http', 'https', 'data', 'about', 'blob')
PAGE_HEIGHT_SCRIPT = (
    'Math.max('
    'document.documentElement ? Number(document.documentElement.scrollHeight) || 0 : 0, '
    'document.body ? Number(document.body.scrollHeight) || 0 : 0'
    ')'
)

CHROMIUM_FLAGS = [
    '--no-sandbox',  # the process runs inside the worker's own sandbox; Chromium's needs namespaces that sandbox does not give it
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-domain-reliability',
    '--dns-prefetch-disable',
    '--mute-audio',
    '--no-first-run',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--force-webrtc-ip-handling-policy',
]


def emit(result):
    sys.stdout.write(json.dumps(result) + '\n')
    sys.stdout.flush()


def fail(code, detail):
    emit({'ok': False, 'code': code, 'detail': str(detail)[:300]})
    return 0


def parse_guarded_int(value, fallback):
    if value is None or isinstance(value, bool):
        return fallback
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) else fallback
    if isinstance(value, str):
        text = value.strip()
        if not text or '_' in text:
            return fallback
        try:
            numeric = float(text)
        except (TypeError, ValueError, OverflowError):
            return fallback
        return int(numeric) if math.isfinite(numeric) else fallback
    return fallback


def parse_guarded_float(value, fallback):
    if value is None or isinstance(value, bool):
        return fallback
    if isinstance(value, (int, float)):
        numeric = float(value)
        return numeric if math.isfinite(numeric) else fallback
    if isinstance(value, str):
        text = value.strip()
        if not text or '_' in text:
            return fallback
        try:
            numeric = float(text)
        except (TypeError, ValueError, OverflowError):
            return fallback
        return numeric if math.isfinite(numeric) else fallback
    return fallback


def parse_page_height(value, fallback, maximum=MAX_FULL_PAGE_HEIGHT):
    parsed = parse_guarded_int(value, fallback)
    if parsed <= 0:
        return fallback
    return min(parsed, maximum)


def validate_proxy_socket(value):
    if not isinstance(value, str) or not value.strip() or '\x00' in value or not os.path.isabs(value):
        raise ValueError('proxySocket must be a non-empty absolute path without NUL bytes')
    if len(value.encode('utf-8')) > MAX_UNIX_SOCKET_PATH_BYTES:
        raise ValueError('proxySocket exceeds POSIX AF_UNIX path limit')
    return value


def ensure_loopback_up():
    if not sys.platform.startswith('linux'):
        return
    ctl = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        ifreq = fcntl.ioctl(ctl.fileno(), SIOCGIFFLAGS, struct.pack('16sH22x', b'lo', 0))
        flags = struct.unpack('16sH22x', ifreq)[1]
        if not (flags & IFF_UP):
            fcntl.ioctl(ctl.fileno(), SIOCSIFFLAGS, struct.pack('16sH22x', b'lo', flags | IFF_UP))
    finally:
        ctl.close()


class _RelayPair:
    def __init__(self, client, unix_sock, unix_connected):
        self.client = client
        self.unix = unix_sock
        self.unix_connected = unix_connected
        self.to_unix = bytearray()
        self.to_client = bytearray()
        self.client_eof = False
        self.unix_eof = False
        self.client_wr_closed = False
        self.unix_wr_closed = False
        self.discarded_client_bytes = 0
        self.closed = False


class GateRelay:
    """Single-threaded non-blocking loopback-to-AF_UNIX relay for an isolated network namespace."""

    def __init__(self, socket_path):
        self._socket_path = validate_proxy_socket(socket_path)
        self._selector = None
        self._server = None
        self._wake_r = None
        self._wake_w = None
        self._registered = {}
        self._conns = set()
        self._stop = False
        self._thread = None
        try:
            self._selector = selectors.DefaultSelector()
            self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self._server.bind(('127.0.0.1', 0))
            self._server.listen(MAX_RELAY_CONNECTIONS)
            self._server.setblocking(False)
            self.port = self._server.getsockname()[1]
            self._wake_r, self._wake_w = socket.socketpair()
            self._wake_r.setblocking(False)
            self._wake_w.setblocking(False)
        except Exception:
            for sock in (self._server, self._wake_r, self._wake_w):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
            if self._selector is not None:
                try:
                    self._selector.close()
                except OSError:
                    pass
            raise

    def start(self):
        self._set_events(self._server, selectors.EVENT_READ, ('accept', None))
        self._set_events(self._wake_r, selectors.EVENT_READ, ('wake', None))
        self._thread = threading.Thread(target=self._run, name='capture-gate-relay', daemon=True)
        self._thread.start()
        return self

    def _set_events(self, sock, events, data):
        try:
            fd = sock.fileno()
        except OSError:
            return
        if fd < 0:
            return
        if events == 0:
            if fd in self._registered:
                try:
                    self._selector.unregister(sock)
                except (KeyError, ValueError, OSError):
                    pass
                self._registered.pop(fd, None)
            return
        if fd in self._registered:
            if self._registered[fd] != events:
                self._selector.modify(sock, events, data)
                self._registered[fd] = events
        else:
            self._selector.register(sock, events, data)
            self._registered[fd] = events

    def _close_pair(self, pair):
        if pair.closed:
            return
        pair.closed = True
        self._conns.discard(pair)
        for sock in (pair.client, pair.unix):
            try:
                fd = sock.fileno()
            except OSError:
                fd = -1
            if fd >= 0 and fd in self._registered:
                try:
                    self._selector.unregister(sock)
                except (KeyError, ValueError, OSError):
                    pass
                self._registered.pop(fd, None)
            try:
                sock.close()
            except OSError:
                pass

    def _sync_events(self, pair):
        if pair.closed:
            return
        if pair.client_eof and not pair.to_unix and not pair.unix_wr_closed and pair.unix_connected:
            try:
                pair.unix.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            pair.unix_wr_closed = True
        if pair.unix_eof and not pair.to_client and not pair.client_wr_closed:
            try:
                pair.client.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            pair.client_wr_closed = True
        if pair.client_eof and pair.unix_eof and not pair.to_unix and not pair.to_client:
            self._close_pair(pair)
            return
        client_events = 0
        if not pair.client_eof and (pair.unix_wr_closed or len(pair.to_unix) < RELAY_HIGH_WATER_BYTES):
            client_events |= selectors.EVENT_READ
        if pair.to_client:
            client_events |= selectors.EVENT_WRITE
        unix_events = 0
        if not pair.unix_connected:
            unix_events |= selectors.EVENT_WRITE
        else:
            if not pair.unix_eof and len(pair.to_client) < RELAY_HIGH_WATER_BYTES:
                unix_events |= selectors.EVENT_READ
            if not pair.unix_wr_closed and pair.to_unix:
                unix_events |= selectors.EVENT_WRITE
        if client_events == 0 and unix_events == 0:
            self._close_pair(pair)
            return
        self._set_events(pair.client, client_events, ('pair', (pair, True)))
        self._set_events(pair.unix, unix_events, ('pair', (pair, False)))

    def _accept(self):
        while True:
            try:
                client, _ = self._server.accept()
            except BlockingIOError:
                break
            except OSError:
                break
            if len(self._conns) >= MAX_RELAY_CONNECTIONS:
                try:
                    client.close()
                except OSError:
                    pass
                continue
            unix_sock = None
            try:
                client.setblocking(False)
                try:
                    client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
                unix_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                unix_sock.setblocking(False)
                rc = unix_sock.connect_ex(self._socket_path)
            except OSError:
                for sock in (client, unix_sock):
                    if sock is not None:
                        try:
                            sock.close()
                        except OSError:
                            pass
                continue
            if rc != 0 and rc not in (errno.EINPROGRESS, errno.EAGAIN, errno.EWOULDBLOCK):
                for sock in (client, unix_sock):
                    try:
                        sock.close()
                    except OSError:
                        pass
                continue
            pair = _RelayPair(client, unix_sock, rc == 0)
            self._conns.add(pair)
            self._sync_events(pair)

    def _handle_pair(self, pair, is_client, mask):
        if pair.closed:
            return
        if not is_client and (mask & selectors.EVENT_WRITE) and not pair.unix_connected:
            try:
                err = pair.unix.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            except OSError:
                self._close_pair(pair)
                return
            if err != 0:
                self._close_pair(pair)
                return
            pair.unix_connected = True
        if mask & selectors.EVENT_READ:
            sock = pair.client if is_client else pair.unix
            outbuf = pair.to_unix if is_client else pair.to_client
            try:
                chunk = sock.recv(RELAY_BUFFER_BYTES)
            except BlockingIOError:
                chunk = None
            except OSError:
                if not is_client:
                    # Peer closed with unread request bytes (e.g. ECONNRESET on Linux): flush any buffered
                    # response, propagate SHUT_WR, and drain trailing client bytes cleanly instead of resetting.
                    pair.unix_eof = True
                    pair.unix_wr_closed = True
                    pair.to_unix.clear()
                    chunk = None
                else:
                    self._close_pair(pair)
                    return
            if chunk == b'':
                if is_client:
                    pair.client_eof = True
                else:
                    pair.unix_eof = True
            elif chunk:
                if is_client and pair.unix_wr_closed:
                    pair.discarded_client_bytes += len(chunk)
                    if pair.discarded_client_bytes >= RELAY_DISCARD_LIMIT_BYTES:
                        pair.client_eof = True
                else:
                    outbuf.extend(chunk)
        if mask & selectors.EVENT_WRITE:
            if is_client and pair.to_client:
                try:
                    sent = pair.client.send(memoryview(pair.to_client))
                    if sent > 0:
                        del pair.to_client[:sent]
                except BlockingIOError:
                    pass
                except OSError:
                    self._close_pair(pair)
                    return
            elif not is_client and pair.unix_connected and not pair.unix_wr_closed and pair.to_unix:
                try:
                    sent = pair.unix.send(memoryview(pair.to_unix))
                    if sent > 0:
                        del pair.to_unix[:sent]
                except BlockingIOError:
                    pass
                except OSError:
                    # Keep reading and flushing any early response (e.g. 403 Refused) before tearing down the client socket.
                    pair.unix_wr_closed = True
                    pair.to_unix.clear()
        self._sync_events(pair)

    def _run(self):
        while not self._stop:
            try:
                ready = self._selector.select()
            except OSError:
                break
            for key, mask in ready:
                kind, payload = key.data
                if kind == 'wake':
                    try:
                        self._wake_r.recv(64)
                    except OSError:
                        pass
                    break
                if kind == 'accept':
                    self._accept()
                else:
                    pair, is_client = payload
                    self._handle_pair(pair, is_client, mask)

    def close(self):
        if self._stop:
            return
        self._stop = True
        try:
            self._wake_w.send(b'x')
        except OSError:
            pass
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        for pair in list(self._conns):
            self._close_pair(pair)
        for sock in (self._server, self._wake_r, self._wake_w):
            try:
                fd = sock.fileno()
                if fd >= 0 and fd in self._registered:
                    self._selector.unregister(sock)
                    self._registered.pop(fd, None)
            except (KeyError, ValueError, OSError):
                pass
            try:
                sock.close()
            except OSError:
                pass
        try:
            self._selector.close()
        except OSError:
            pass


def chromium_flags(request):
    port = parse_guarded_int(request.get('proxyPort'), 0)
    if port < 1 or port > 65535:
        raise ValueError('proxyPort must be between 1 and 65535')
    flags = list(CHROMIUM_FLAGS)
    flags.append('--proxy-server=http://127.0.0.1:%d' % port)
    # Chromium does not send loopback and link-local destinations to a proxy unless this rule says so; the gate must see them too.
    flags.append('--proxy-bypass-list=<-loopback>')
    # Every name goes to the proxy, which resolves it; the browser resolves nothing of its own.
    flags.append('--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"')
    return ' '.join(flags)


def offline_chromium_flags():
    """Chromium switches for strict offline local HTML rendering: no proxy exemption and every DNS lookup fails closed."""
    flags = list(CHROMIUM_FLAGS)
    flags.append('--host-resolver-rules="MAP * ~NOTFOUND"')
    return ' '.join(flags)


def resolve_offline_input_file(out_dir, raw_input_file):
    """Validates and resolves the single staged local HTML file inside out_dir (no traversal, symlinks, or oversize)."""
    if not isinstance(raw_input_file, str) or not raw_input_file or '\x00' in raw_input_file:
        raise ValueError('inputFile must be a non-empty filename without NUL bytes')
    if '/' in raw_input_file or '\\' in raw_input_file or raw_input_file in ('.', '..'):
        raise ValueError('inputFile must be a plain basename inside the sandbox directory')
    real_out = os.path.realpath(out_dir)
    candidate = os.path.join(real_out, raw_input_file)
    if os.path.islink(candidate):
        raise ValueError('inputFile must not be a symbolic link')
    if not os.path.isfile(candidate):
        raise ValueError('inputFile does not exist or is not a regular file')
    real_candidate = os.path.realpath(candidate)
    if os.path.dirname(real_candidate) != real_out:
        raise ValueError('inputFile escapes the sandbox directory')
    if os.path.getsize(real_candidate) > MAX_OFFLINE_HTML_BYTES:
        raise ValueError('inputFile exceeds MAX_OFFLINE_HTML_BYTES')
    return real_candidate


def canonical_file_url_path(raw_url):
    """Extracts the canonical local filesystem path from a file:// URL, or None if malformed or non-local."""
    if not isinstance(raw_url, str) or not raw_url or '\x00' in raw_url:
        return None
    parsed = urlsplit(raw_url)
    if (parsed.scheme or '').lower() != 'file':
        return None
    if parsed.netloc not in ('', 'localhost'):
        return None
    if parsed.query or parsed.fragment:
        return None
    decoded = unquote(parsed.path or '')
    if not decoded or '\x00' in decoded or not os.path.isabs(decoded):
        return None
    parts = decoded.split('/')
    if '..' in parts:
        return None
    return os.path.realpath(decoded)


def is_offline_request_allowed(raw_url, allowed_file_path, is_main_frame_document=False):
    """Strict offline URL filter: blocks all network schemes and all file:// paths except the single staged main document."""
    if not isinstance(raw_url, str) or not raw_url or '\x00' in raw_url:
        return False
    parsed = urlsplit(raw_url)
    scheme = (parsed.scheme or '').lower()
    if scheme == 'about':
        return raw_url.strip().lower() == 'about:blank'
    if scheme == 'data':
        lowered = raw_url.lstrip().lower()
        return any(lowered.startswith(prefix) for prefix in OFFLINE_ALLOWED_DATA_PREFIXES)
    if scheme == 'file':
        if not is_main_frame_document or not allowed_file_path:
            return False
        resolved = canonical_file_url_path(raw_url)
        return resolved is not None and resolved == os.path.realpath(allowed_file_path)
    return False


def _print_qt_version():
    try:
        from PyQt6 import QtCore, QtWebEngineCore
    except ImportError as error:
        sys.stderr.write('Qt WebEngine unavailable: %s\n' % error)
        sys.stderr.flush()
        return 1
    version_fn = getattr(QtWebEngineCore, 'qWebEngineChromiumVersion', None)
    version = version_fn() if callable(version_fn) else None
    if isinstance(version, str) and version.strip():
        sys.stdout.write('Chromium %s\n' % version.strip())
    else:
        sys.stdout.write('QtWebEngine %s\n' % getattr(QtCore, 'QT_VERSION_STR', '0.0.0'))
    sys.stdout.flush()
    return 0


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == '--version':
        return _print_qt_version()
    with open(sys.argv[1], 'r', encoding='utf-8') as handle:
        request = json.load(handle)
    if not isinstance(request, dict):
        raise ValueError('capture request must be a JSON object')
    if request.get('mode') == OFFLINE_HTML_MODE:
        out_dir = os.path.dirname(os.path.abspath(sys.argv[1]))
        staged_file = resolve_offline_input_file(out_dir, request.get('inputFile'))
        return _run_browser(request, None, offline_input_path=staged_file)
    relay = None
    try:
        flag_request = request
        if 'proxySocket' in request and request['proxySocket'] is not None:
            sock_path = validate_proxy_socket(request['proxySocket'])
            ensure_loopback_up()
            relay = GateRelay(sock_path).start()
            flag_request = {'proxyPort': relay.port}
        return _run_browser(request, flag_request)
    finally:
        if relay is not None:
            relay.close()


def _run_browser(request, flag_request, offline_input_path=None):
    is_offline = offline_input_path is not None
    os.environ['QT_QPA_PLATFORM'] = 'offscreen'
    os.environ['QTWEBENGINE_CHROMIUM_FLAGS'] = offline_chromium_flags() if is_offline else chromium_flags(flag_request)
    os.environ.setdefault('QTWEBENGINE_DISABLE_SANDBOX', '1')

    try:
        from PyQt6.QtCore import QMarginsF, QSizeF, QTimer, QUrl
        from PyQt6.QtGui import QPageLayout, QPageSize
        from PyQt6.QtNetwork import QNetworkCookie
        from PyQt6.QtWebEngineCore import (
            QWebEnginePage,
            QWebEngineProfile,
            QWebEngineScript,
            QWebEngineSettings,
            QWebEngineUrlRequestInfo,
            QWebEngineUrlRequestInterceptor,
        )
        from PyQt6.QtWidgets import QApplication
    except ImportError as error:
        return fail('engine_unavailable', 'Qt WebEngine (Chromium) is not installed: %s' % error)

    app = QApplication([sys.argv[0]])
    blocked = []
    state = {'requests': 0, 'last_request_ms': 0, 'done': False}
    clock = {'t': 0}
    target_url_str = '' if is_offline else str(request['url'])
    origin_headers = [] if is_offline else sanitize_capture_headers(request.get('headers'))
    origin_cookies = [] if is_offline else sanitize_capture_cookies(request.get('cookies'), target_url_str)
    main_frame_type = getattr(getattr(QWebEngineUrlRequestInfo, 'ResourceType', None), 'ResourceTypeMainFrame', None)

    class Interceptor(QWebEngineUrlRequestInterceptor):
        def interceptRequest(self, info):
            url = info.requestUrl()
            state['requests'] += 1
            state['last_request_ms'] = clock['t']
            if is_offline:
                is_main_frame = main_frame_type is not None and info.resourceType() == main_frame_type
                if not is_offline_request_allowed(url.toString(), offline_input_path, is_main_frame_document=is_main_frame):
                    info.block(True)
                    if len(blocked) < 50:
                        blocked.append(url.toString()[:200])
                return
            if url.scheme().lower() not in ALLOWED_SCHEMES:
                info.block(True)
                if len(blocked) < 50:
                    blocked.append(url.toString()[:200])
                return
            if origin_headers and same_origin(url.toString(), target_url_str):
                first_party = info.firstPartyUrl().toString() if hasattr(info, 'firstPartyUrl') else ''
                if not first_party or same_origin(first_party, target_url_str):
                    for hdr_name, hdr_value in origin_headers:
                        info.setHttpHeader(hdr_name.encode('latin-1'), hdr_value.encode('latin-1'))

    class OfflinePage(QWebEnginePage):
        def acceptNavigationRequest(self, url, nav_type, isMainFrame):
            if not isMainFrame or not is_offline_request_allowed(url.toString(), offline_input_path, is_main_frame_document=True):
                if len(blocked) < 50:
                    blocked.append(url.toString()[:200])
                return False
            return True

    profile = QWebEngineProfile()  # off the record: no cookies, cache or storage on disk
    profile.setPersistentCookiesPolicy(QWebEngineProfile.PersistentCookiesPolicy.NoPersistentCookies)
    profile.setHttpCacheType(QWebEngineProfile.HttpCacheType.MemoryHttpCache)
    if not is_offline and request.get('userAgent'):
        profile.setHttpUserAgent(str(request['userAgent'])[:300])
    if origin_cookies:
        cookie_store = profile.cookieStore()
        target_qurl = QUrl(target_url_str)
        same_site_enum = getattr(QNetworkCookie, 'SameSite', None)
        for item in origin_cookies:
            cookie = QNetworkCookie(item['name'].encode('utf-8'), item['value'].encode('utf-8'))
            # Leave domain unset so Qt binds a host-only cookie to target_qurl (never matching subdomains).
            cookie.setDomain('')
            cookie.setPath(item['path'])
            cookie.setSecure(item['secure'])
            cookie.setHttpOnly(item['httpOnly'])
            if same_site_enum is not None and hasattr(cookie, 'setSameSitePolicy'):
                policy_map = {
                    'Strict': getattr(same_site_enum, 'Strict', None),
                    'Lax': getattr(same_site_enum, 'Lax', None),
                    'None': getattr(same_site_enum, 'None_', getattr(same_site_enum, 'None', None)),
                }
                policy = policy_map.get(item.get('sameSite'))
                if policy is not None:
                    cookie.setSameSitePolicy(policy)
            cookie_store.setCookie(cookie, target_qurl)
    interceptor = Interceptor()
    profile.setUrlRequestInterceptor(interceptor)
    profile.downloadRequested.connect(lambda item: item.cancel())

    page = OfflinePage(profile) if is_offline else QWebEnginePage(profile)
    attribute = QWebEngineSettings.WebAttribute
    settings = page.settings()
    raw_pdf = request.get('pdf')
    pdf_spec = raw_pdf if isinstance(raw_pdf, dict) else {}
    js_enabled = bool(request.get('javascriptEnabled', False)) if is_offline else True
    web_attributes = [
        ('JavascriptCanOpenWindows', False),
        ('JavascriptCanAccessClipboard', False),
        ('PluginsEnabled', False),
        ('LocalContentCanAccessFileUrls', False),
        ('LocalContentCanAccessRemoteUrls', False),
        ('WebRTCPublicInterfacesOnly', True),
        ('ScreenCaptureEnabled', False),
        ('DnsPrefetchEnabled', False),
        ('ErrorPageEnabled', False),
        ('PdfViewerEnabled', False),
        ('PrintElementBackgrounds', bool(pdf_spec.get('printBackground', True))),
    ]
    if is_offline:
        web_attributes.extend((
            ('JavascriptEnabled', js_enabled),
            ('LocalStorageEnabled', False),
            ('HyperlinkAuditingEnabled', False),
            ('AutoLoadIconsForPage', False),
            ('WebGLEnabled', False),
            ('AllowRunningInsecureContent', False),
        ))
    for name, value in web_attributes:
        member = getattr(attribute, name, None)
        if member is not None:
            settings.setAttribute(member, value)
    denied = getattr(QWebEnginePage, 'PermissionPolicy', None)
    if hasattr(page, 'featurePermissionRequested') and denied is not None:
        page.featurePermissionRequested.connect(
            lambda url, feature: page.setFeaturePermission(url, feature, denied.PermissionDeniedByUser)
        )
    if hasattr(page, 'authenticationRequired'):
        page.authenticationRequired.connect(lambda url, auth: None)

    timeout_ms = max(1000, min(parse_guarded_int(request.get('timeoutMs'), DEFAULT_TIMEOUT_MS), 120000))
    result = {}

    def finish(value):
        if state['done']:
            return
        state['done'] = True
        result.update(value)
        app.quit()

    ticker = QTimer()
    ticker.setInterval(50)
    ticker.timeout.connect(lambda: clock.__setitem__('t', clock['t'] + 50))
    ticker.start()

    deadline = QTimer()
    deadline.setSingleShot(True)
    deadline.timeout.connect(lambda: finish({'ok': False, 'code': 'timeout', 'detail': 'The page did not finish loading in time.'}))
    deadline.start(timeout_ms)

    out_dir = os.path.dirname(os.path.abspath(sys.argv[1]))
    fmt = request.get('format')
    if fmt not in ('pdf', 'png', 'jpg'):
        raise ValueError('Unsupported capture format')
    raw_output = request.get('output')
    output_name = os.path.basename(raw_output) if isinstance(raw_output, str) and raw_output else ''
    if not output_name or output_name in ('.', '..'):
        output_name = 'capture.' + fmt
    output_path = os.path.join(out_dir, output_name)

    def report(extra):
        info = {'ok': True, 'output': os.path.basename(output_path), 'finalUrl': page.url().toString()[:2000], 'title': page.title()[:300], 'blocked': blocked}
        info.update(extra)
        finish(info)

    max_output_bytes = max(1024, min(parse_guarded_int(request.get('maxOutputBytes'), MAX_OFFLINE_PDF_BYTES), MAX_OFFLINE_PDF_BYTES))

    def done_pdf_check(payload):
        if len(payload) > max_output_bytes:
            finish({'ok': False, 'code': 'output_too_large', 'detail': 'The rendered PDF exceeded the maximum output byte limit.'})
            return False
        if not payload.startswith(b'%PDF-'):
            finish({'ok': False, 'code': 'capture_failed', 'detail': 'The browser wrote no PDF.'})
            return False
        return True

    def write_pdf():
        pdf_width = parse_guarded_float(pdf_spec.get('width'), 0.0)
        pdf_height = parse_guarded_float(pdf_spec.get('height'), 0.0)
        if pdf_width > 0.0 and pdf_height > 0.0:
            size = QPageSize(QSizeF(pdf_width, pdf_height), QPageSize.Unit.Millimeter)
        else:
            paper_name = pdf_spec.get('paper') if isinstance(pdf_spec.get('paper'), str) else 'A4'
            size = QPageSize(getattr(QPageSize.PageSizeId, PAPERS.get(paper_name, 'A4')))
        margin_left, margin_top, margin_right, margin_bottom = extract_pdf_margins_mm(pdf_spec)
        orientation = QPageLayout.Orientation.Landscape if pdf_spec.get('landscape') else QPageLayout.Orientation.Portrait
        layout = QPageLayout(
            size,
            orientation,
            QMarginsF(margin_left, margin_top, margin_right, margin_bottom),
            QPageLayout.Unit.Millimeter,
        )
        page.setZoomFactor(max(0.1, min(parse_guarded_float(pdf_spec.get('scale'), 1.0), 2.0)))

        def done(data):
            if state['done']:
                return
            payload = bytes(data)
            if not done_pdf_check(payload):
                return
            with open(output_path, 'wb') as handle:
                handle.write(payload)
            report({})

        page.printToPdf(done, layout)

    def write_picture():
        from PyQt6.QtWebEngineWidgets import QWebEngineView

        raw_viewport = request.get('viewport')
        viewport = raw_viewport if isinstance(raw_viewport, dict) else {}
        width = max(200, min(parse_guarded_int(viewport.get('width'), 1280), 3840))
        height = max(200, min(parse_guarded_int(viewport.get('height'), 800), MAX_FULL_PAGE_HEIGHT))
        view = QWebEngineView()
        view.setPage(page)
        view.resize(width, height)
        view.show()

        def grab(total_height):
            if state['done']:
                return
            target_height = max(height, parse_page_height(total_height, height))
            view.resize(width, target_height)

            def snap():
                if state['done']:
                    return
                pixmap = view.grab()
                quality = max(1, min(parse_guarded_int(request.get('quality'), 85), 100))
                if pixmap.isNull() or not pixmap.save(output_path, 'PNG' if fmt == 'png' else 'JPG', quality):
                    finish({'ok': False, 'code': 'capture_failed', 'detail': 'The browser drew no picture.'})
                    return
                report({'width': pixmap.width(), 'height': pixmap.height()})

            QTimer.singleShot(SETTLE_MS, snap)

        if request.get('fullPage'):
            page.runJavaScript(PAGE_HEIGHT_SCRIPT, QWebEngineScript.ScriptWorldId.ApplicationWorld, grab)
        else:
            grab(height)

    def capture():
        if state['done']:
            return
        (write_pdf if fmt == 'pdf' else write_picture)()

    def apply_page_hooks_then_capture(delay):
        if state['done']:
            return
        scripts = []
        raw_css = request.get('addCss')
        if is_safe_add_css(raw_css):
            scripts.append(
                '(function(){var s=document.createElement("style");s.textContent=' +
                json.dumps(raw_css[:32768]) +
                ';(document.head||document.documentElement).appendChild(s);})();'
            )
        media_script = build_css_media_script(request.get('cssMediaType'))
        if media_script:
            scripts.append(media_script)
        if request.get('closeCookieBanners'):
            scripts.append(COOKIE_BANNER_DISMISS_SCRIPT)

        def proceed():
            if state['done']:
                return
            selector = request.get('waitForElement')
            if isinstance(selector, str) and selector.strip():
                wait_for_selector(selector.strip()[:512], delay)
            else:
                QTimer.singleShot(delay, capture)

        if scripts:
            page.runJavaScript('\n'.join(scripts), QWebEngineScript.ScriptWorldId.ApplicationWorld, lambda _res: proceed())
        else:
            proceed()

    def wait_for_selector(selector, delay):
        poll = QTimer()
        poll.setInterval(100)
        check_js = '(function(){try{return Boolean(document.querySelector(' + json.dumps(selector) + '));}catch(e){return false;}})()'

        def check():
            if state['done']:
                poll.stop()
                return
            page.runJavaScript(
                check_js,
                QWebEngineScript.ScriptWorldId.ApplicationWorld,
                lambda found: (poll.stop(), QTimer.singleShot(delay, capture)) if found and not state['done'] else None,
            )

        poll.timeout.connect(check)
        poll.start()
        state['selector_timer'] = poll

    def after_load(ok):
        if state['done']:
            return
        if not ok:
            finish({'ok': False, 'code': 'load_failed', 'detail': 'The page could not be loaded.'})
            return
        delay = max(0, min(parse_guarded_int(request.get('delayMs'), 0), MAX_DELAY_MS))
        if is_offline and not js_enabled:
            QTimer.singleShot(delay, capture)
            return
        if request.get('waitUntil') == 'idle':
            wait_idle(delay)
        else:
            apply_page_hooks_then_capture(delay)

    def wait_idle(delay):
        quiet = QTimer()
        quiet.setInterval(100)

        def check():
            if state['done']:
                quiet.stop()
                return
            if clock['t'] - state['last_request_ms'] >= IDLE_QUIET_MS:
                quiet.stop()
                apply_page_hooks_then_capture(delay)

        quiet.timeout.connect(check)
        quiet.start()
        state['idle_timer'] = quiet

    page.loadFinished.connect(after_load)
    page.setUrl(QUrl.fromLocalFile(offline_input_path) if is_offline else QUrl(str(request['url'])))
    app.exec()
    emit(result if result else {'ok': False, 'code': 'capture_failed', 'detail': 'The browser ended without a result.'})
    sys.stdout.flush()


if __name__ == '__main__':
    exit_code = 0
    try:
        rc = main()
        if isinstance(rc, int):
            exit_code = rc
    except Exception as error:  # noqa: BLE001 - the worker needs one JSON line whatever happened
        fail('capture_failed', '%s: %s' % (type(error).__name__, error))
        sys.stdout.flush()
    os._exit(exit_code)
