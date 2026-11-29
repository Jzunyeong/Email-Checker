// api/check.js — Gmail Live Checker API (fixed)
// Changelog:
// 1. Cookie lengkap (hcdn anti-bot token ikut dikirim)
// 2. Support response NDJSON (content-type: application/x-ndjson)
// 3. Error handler nunjukin status + potongan body asli
// 4. Proxy opsional via env PROXY_URL (bisa isi proxy gratisan)
// 5. Retry dengan jeda, user-agent berputar

const CONFIG = {
    URL: 'https://gmailchecklive.com/index.php',
    TOKEN: '82eb92f6',
    // ⚠️ AMBIL ULANG dari browser kalau expired (F12 → Application → Cookies)
    COOKIE: 'hcdn=AQEAuNvmYARhs8j6xj3M-Jf1WZK3vtiWtvZEqpg6FAK-WCbepAtrAAAAAAAMAQDg80EGT2GPHCpxDcHYqP28AAAAeH0v3D9pqHy-VDI5OWQOZA; PHPSESSID=rta1piovt23e8tacovurj8enff; _ga=GA1.1.751171683.1795923589; _ga_4CH9LQHME3=GS2.1.s1795923588$o1$g1$t1795925218$j60$l0$h0',
    CREATOR: 'Jjoooozyy',
    CHUNK_SIZE: 100,
    MAX_RETRIES: 3,
    TIMEOUT_MS: 20000,
};

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
];

// ---- Proxy opsional (undici dispatcher) ----
let dispatcher = undefined;
async function getDispatcher() {
    if (dispatcher !== undefined) return dispatcher;
    const proxyUrl = process.env.PROXY_URL;
    if (!proxyUrl) { dispatcher = null; return null; }
    try {
        const { ProxyAgent } = require('undici');
        dispatcher = new ProxyAgent(proxyUrl);
        console.log('[proxy] aktif:', proxyUrl.replace(/:\/\/.*@/, '://***@'));
    } catch (e) {
        console.log('[proxy] undici tidak ada, proxy diabaikan. Install: npm i undici');
        dispatcher = null;
    }
    return dispatcher;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function parseEmailLine(line) {
    const m = String(line).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    return m ? { email: m[0] } : null;
}

// Parse NDJSON atau JSON biasa
function parseServerBody(text) {
    text = text.trim();
    if (!text) return null;
    // coba JSON polos dulu
    try { return JSON.parse(text); } catch (_) {}
    // NDJSON: ambil line terakhir yang valid
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try { return JSON.parse(lines[i]); } catch (_) {}
    }
    return null;
}

async function sendChunk(chunk, chunkIndex, totalChunks) {
    for (let attempt = 1; attempt <= CONFIG.MAX_RETRIES; attempt++) {
        const form = new FormData();
        form.append('emails', chunk.join('\n'));
        form.append('original_lines', chunk.join('\n'));
        form.append('_t', CONFIG.TOKEN);
        form.append('chunk_id', `chunk_${chunkIndex + 1}`);
        form.append('chunk_total', totalChunks.toString());

        const ua = USER_AGENTS[(chunkIndex + attempt) % USER_AGENTS.length];

        try {
            const disp = await getDispatcher();
            const res = await fetch(CONFIG.URL, {
                method: 'POST',
                body: form,
                signal: AbortSignal.timeout(CONFIG.TIMEOUT_MS),
                ...(disp ? { dispatcher: disp } : {}),
                headers: {
                    'Cookie': CONFIG.COOKIE,
                    'User-Agent': ua,
                    'Origin': 'https://gmailchecklive.com',
                    'Referer': CONFIG.URL,
                    'Accept': '*/*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Sec-Fetch-Dest': 'empty',
                    'Sec-Fetch-Mode': 'cors',
                    'Sec-Fetch-Site': 'same-origin',
                },
            });

            const bodyText = await res.text();

            if (!res.ok) {
                if (res.status === 429) {
                    await sleep(2000 * attempt);
                    continue;
                }
                // 403/401 = cookie expired atau kena anti-bot → retry percuma, langsung lapor
                return {
                    success: false,
                    error: 'HTTP_ERROR',
                    status: res.status,
                    body_hint: bodyText.slice(0, 200), // ini kuncinya: lihat isi respons aslinya
                    errorCount: chunk.length,
                };
            }

            const data = parseServerBody(bodyText);
            if (!data) {
                return { success: false, error: 'PARSE_ERROR', body_hint: bodyText.slice(0, 200), errorCount: chunk.length };
            }

            if (data.success && data.results) {
                const results = [];
                let live = 0, dead = 0;
                for (const [email, status] of Object.entries(data.results)) {
                    const originalLine = chunk.find(l => {
                        const p = parseEmailLine(l);
                        return p && p.email === email;
                    }) || email;
                    results.push({ email, status: status ? 'Active' : 'Dead', full_line: originalLine });
                    status ? live++ : dead++;
                }
                return { success: true, results, live, dead };
            }
            return { success: false, error: data.error || 'UNKNOWN', errorCount: chunk.length };

        } catch (e) {
            if (attempt >= CONFIG.MAX_RETRIES) {
                return { success: false, error: 'NETWORK_ERROR', detail: String(e.message || e), errorCount: chunk.length };
            }
            await sleep(1500 * attempt);
        }
    }
    return { success: false, error: 'MAX_RETRIES_FAILED', errorCount: chunk.length };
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
        const r = await sendChunk(chunks[i], i, chunks.length);
        if (r.success) {
            totalLive += r.live;
            totalDead += r.dead;
            allResults.push(...r.results);
        } else {
            totalError += r.errorCount;
            failedChunks.push({ chunk: i + 1, ...r, errorCount: undefined });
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
            status: (c) => ({ json: (j) => console.log(JSON.stringify(j, null, 2)) }),
        };
        await module.exports(mockReq, mockRes);
    })();
}
