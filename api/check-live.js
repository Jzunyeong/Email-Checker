// api/check.js — Gmail Live Checker API (v3: auto-rotate proxy)
// Cara pakai:
//   1. Isi daftar proxy (satu per baris: ip:port) di proxies.txt sebelah file ini,
//      ATAU env var PROXIES="ip:port,ip:port"
//   2. Lokal:  node check.js email@gmail.com
//   3. Vercel: deploy folder ini, POST /api/check-live {"emails":[...]}
//
// Port umum: 1080/5678/3629 = SOCKS5, 3128/8080/8181/9080/55443 = HTTP.
// Proxy tanpa auth dulu yang didukung. Yang jalan otomatis di-cache, yang mati diskip.

const fs = require('fs');
const path = require('path');
const net = require('net');

const CONFIG = {
    URL: 'https://gmailchecklive.com/index.php',
    TOKEN: '82eb92f6',
    // ⚠️ AMBIL ULANG dari browser kalau expired (F12 → Application → Cookies → copy semua)
    COOKIE: 'hcdn=AQEAuNvmYARhs8j6xj3M-Jf1WZK3vtiWtvZEqpg6FAK-WCbepAtrAAAAAAAMAQDg80EGT2GPHCpxDcHYqP28AAAAeH0v3D9pqHy-VDI5OWQOZA; PHPSESSID=rta1piovt23e8tacovurj8enff; _ga=GA1.1.751171683.1795923589; _ga_4CH9LQHME3=GS2.1.s1795923588$o1$g1$t1795925218$j60$l0$h0',
    CREATOR: 'Jjoooozyy',
    CHUNK_SIZE: 100,
    TIMEOUT_MS: 15000,
    MAX_PROXY_TRIES: 30, // berapa proxy maks dicoba per chunk
};

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
];

// ---------- Proxy pool ----------
let proxyList = null;
function loadProxies() {
    if (proxyList) return proxyList;
    let raw = '';
    if (process.env.PROXIES) raw = process.env.PROXIES;
    else {
        try { raw = fs.readFileSync(path.join(__dirname, 'proxies.txt'), 'utf8'); }
        catch (e) { console.log('[proxy] proxies.txt tidak ketemu, pakai direct'); }
    }
    proxyList = raw.split('\n').map(l => l.trim()).filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(l));
    console.log(`[proxy] ${proxyList.length} proxy dimuat`);
    return proxyList;
}

const dispatcherCache = new Map(); // "ip:port:scheme" -> dispatcher
const deadProxies = new Set();

function makeSocks5Dispatcher(host, port) {
    const { Agent } = require('undici');
    return new Agent({
        connect: (opts, cb) => {
            const sock = net.connect(port, host);
            let stage = 0;
            sock.setTimeout(CONFIG.TIMEOUT_MS, () => sock.destroy(new Error('socks timeout')));
            sock.on('connect', () => sock.write(Buffer.from([0x05, 0x01, 0x00])));
            sock.on('data', (data) => {
                if (stage === 0) {
                    if (data.length < 2 || data[0] !== 0x05) { sock.destroy(new Error('not socks5')); return; }
                    stage = 1;
                    const hb = Buffer.from(opts.hostname);
                    const tp = Number(opts.port);
                    sock.write(Buffer.concat([
                        Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]),
                        hb,
                        Buffer.from([(tp >> 8) & 0xff, tp & 0xff]),
                    ]));
                } else if (stage === 1) {
                    stage = 2;
                    sock.removeAllListeners('data');
                    if (data[1] !== 0x00) { sock.destroy(new Error('socks connect refused: ' + data[1])); return; }
                    cb(null, sock); // undici yang urus TLS ke target dari sini
                }
            });
            sock.on('error', (e) => { if (stage < 2) cb(e); });
        },
    });
}

function getDispatcher(entry) {
    // entry: null (direct) atau {host, port, scheme}
    if (!entry) return null;
    const key = `${entry.host}:${entry.port}:${entry.scheme}`;
    if (!dispatcherCache.has(key)) {
        if (entry.scheme === 'socks5') {
            dispatcherCache.set(key, makeSocks5Dispatcher(entry.host, entry.port));
        } else {
            const { ProxyAgent } = require('undici');
            dispatcherCache.set(key, new ProxyAgent(`http://${entry.host}:${entry.port}`));
        }
    }
    return dispatcherCache.get(key);
}

function nextProxy() {
    const list = loadProxies().filter(p => !deadProxies.has(p));
    if (list.length === 0) return null;
    const pick = list[Math.floor(Math.random() * list.length)];
    const [host, port] = pick.split(':');
    // tebak scheme dari port, coba dua-duanya kalau ragu
    const p = Number(port);
    const scheme = (p === 1080 || p === 5678 || p === 3629 || p === 1081 || p === 1082 || p === 11080) ? 'socks5' : 'http';
    return { host, port: p, scheme, key: pick };
}

// ---------- Helper ----------
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseEmailLine(line) {
    const m = String(line).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    return m ? { email: m[0] } : null;
}

function parseServerBody(text) {
    text = text.trim();
    if (!text) return null;
    try { return JSON.parse(text); } catch (_) {}
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (_) {}
    }
    return null;
}

function buildHeaders(ua) {
    return {
        'Cookie': CONFIG.COOKIE,
        'User-Agent': ua,
        'Origin': 'https://gmailchecklive.com',
        'Referer': CONFIG.URL,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
    };
}

// satu percobaan request via 1 jalur (direct/proxy)
async function attempt(chunk, attemptIdx, proxyEntry) {
    const form = new FormData();
    form.append('emails', chunk.join('\n'));
    form.append('original_lines', chunk.join('\n'));
    form.append('_t', CONFIG.TOKEN);
    form.append('chunk_id', `chunk_${attemptIdx + 1}`);
    form.append('chunk_total', '1');

    const ua = USER_AGENTS[attemptIdx % USER_AGENTS.length];
    const disp = getDispatcher(proxyEntry);

    const res = await fetch(CONFIG.URL, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(CONFIG.TIMEOUT_MS),
        ...(disp ? { dispatcher: disp } : {}),
        headers: buildHeaders(ua),
    });
    const bodyText = await res.text();
    return { status: res.status, bodyText };
}

async function sendChunk(chunk, chunkIndex) {
    const via = (p) => p ? `${p.host}:${p.port}(${p.scheme})` : 'direct';
    let lastErr = null;

    for (let i = 0; i < CONFIG.MAX_PROXY_TRIES; i++) {
        const proxy = nextProxy();
        try {
            const { status, bodyText } = await attempt(chunk, i, proxy);
            console.log(`[try ${i + 1}] via ${via(proxy)} -> ${status}`);

            if (status === 200) {
                const data = parseServerBody(bodyText);
                if (!data) {
                    lastErr = { error: 'PARSE_ERROR', body_hint: bodyText.slice(0, 200) };
                    if (proxy) deadProxies.add(proxy.key);
                    continue;
                }
                if (data.success && data.results) {
                    const results = [];
                    let live = 0, dead = 0;
                    for (const [email, status2] of Object.entries(data.results)) {
                        const originalLine = chunk.find(l => {
                            const p = parseEmailLine(l);
                            return p && p.email === email;
                        }) || email;
                        results.push({ email, status: status2 ? 'Active' : 'Dead', full_line: originalLine });
                        status2 ? live++ : dead++;
                    }
                    return { success: true, results, live, dead, via: via(proxy) };
                }
                lastErr = { error: data.error || 'UNKNOWN' };
                continue;
            }

            if (status === 429) { await sleep(1500); continue; }

            // 403/503/dll: proxy ini kena flag atau cookie mati
            lastErr = { error: 'HTTP_ERROR', status, body_hint: bodyText.slice(0, 200) };
            if (proxy) deadProxies.add(proxy.key);
            if (status === 401 || status === 403) {
                // kalau direct 403, lanjut ke proxy; kalau proxy 403, tandai mati
            }
        } catch (e) {
            console.log(`[try ${i + 1}] via ${via(proxy)} -> GAGAL: ${e.message || e}`);
            if (proxy) deadProxies.add(proxy.key);
            lastErr = { error: 'NETWORK_ERROR', detail: String(e.message || e) };
        }
    }
    return { success: false, errorCount: chunk.length, ...lastErr };
}

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    if (req.method !== 'POST') {
        return res.status(405).json({ creator: CONFIG.CREATOR, success: false, error: 'Use POST. Body JSON: {"emails":["a@gmail.com"]}' });
    }

    let emails = [];
    if (req.body && Array.isArray(req.body.emails)) emails = req.body.emails;
    else if (req.body && typeof req.body.emails === 'string') emails = req.body.emails.split(/[\n,]/);

    emails = emails.map(e => String(e).trim()).filter(Boolean);
    if (emails.length === 0) {
        return res.status(400).json({ creator: CONFIG.CREATOR, success: false, error: 'No emails provided' });
    }

    const chunks = [];
    for (let i = 0; i < emails.length; i += CONFIG.CHUNK_SIZE) chunks.push(emails.slice(i, i + CONFIG.CHUNK_SIZE));

    const allResults = [];
    const failedChunks = [];
    let totalLive = 0, totalDead = 0, totalError = 0;

    for (let i = 0; i < chunks.length; i++) {
        const r = await sendChunk(chunks[i], i);
        if (r.success) {
            totalLive += r.live;
            totalDead += r.dead;
            allResults.push(...r.results);
            console.log(`[ok] chunk ${i + 1} via ${r.via} | live:${r.live} dead:${r.dead}`);
        } else {
            totalError += r.errorCount;
            const { errorCount, ...rest } = r;
            failedChunks.push({ chunk: i + 1, ...rest });
        }
    }

    return res.status(200).json({
        creator: CONFIG.CREATOR,
        success: failedChunks.length === 0,
        total: emails.length,
        live: totalLive,
        dead: totalDead,
        errors: totalError,
        failed_chunks: failedChunks,
        results: allResults,
    });
};

// --- mode CLI: node check.js email1@gmail.com email2@gmail.com ---
if (require.main === module) {
    (async () => {
        const mockReq = { method: 'POST', body: { emails: process.argv.slice(2) } };
        const mockRes = {
            setHeader: () => {},
            status: () => ({ json: (j) => console.log(JSON.stringify(j, null, 2)) }),
        };
        await module.exports(mockReq, mockRes);
        process.exit(0);
    })();
}
