// api/check.js — Gmail Live Checker API
// Deploy: taruh folder ini di Vercel → jadi endpoint POST /api/check

// ⚠️ DATA KAMU (ganti kalau expired / kena 401)
const CONFIG = {
    URL: 'https://gmailchecklive.com/index.php',
    TOKEN: '82eb92f6',
    COOKIE: 'PHPSESSID=rta1piovt23e8tacovurj8enff',
    USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    CREATOR: 'Jjoooozyy',
    CHUNK_SIZE: 100,
    MAX_RETRIES: 5,
};

function parseEmailLine(line) {
    const m = String(line).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    return m ? { email: m[0] } : null;
}

async function sendChunk(chunk, chunkIndex, totalChunks) {
    let response = null;
    let chunkSuccess = false;

    for (let chunkRetryCount = 1; chunkRetryCount <= CONFIG.MAX_RETRIES && !chunkSuccess; chunkRetryCount++) {
        const form = new FormData();
        form.append('emails', chunk.join('\n'));
        form.append('original_lines', chunk.join('\n'));
        form.append('_t', CONFIG.TOKEN);
        form.append('chunk_id', `chunk_${chunkIndex + 1}_retry_${chunkRetryCount}`);
        form.append('chunk_total', totalChunks.toString());
        form.append('retry_attempt', chunkRetryCount.toString());

        try {
            const res = await fetch(CONFIG.URL, {
                method: 'POST',
                body: form,
                headers: {
                    'Cookie': CONFIG.COOKIE,
                    'User-Agent': CONFIG.USER_AGENT,
                    'Origin': 'https://gmailchecklive.com',
                    'Referer': CONFIG.URL,
                },
            });

            if (res.ok) {
                response = res;
                chunkSuccess = true;
            } else if (res.status === 429 || res.status === 401) {
                continue; // retry
            } else {
                return { success: false, error: 'HTTP_ERROR', status: res.status, errorCount: chunk.length };
            }
        } catch (e) {
            if (chunkRetryCount >= CONFIG.MAX_RETRIES) {
                return { success: false, error: 'NETWORK_ERROR', errorCount: chunk.length };
            }
            continue;
        }
    }

    if (!chunkSuccess) return { success: false, error: 'MAX_RETRIES_FAILED', errorCount: chunk.length };

    let data;
    try {
        data = JSON.parse(await response.text());
    } catch (e) {
        return { success: false, error: 'JSON_PARSE_ERROR', errorCount: chunk.length };
    }

    if (data.success && data.results) {
        const results = [];
        let live = 0, dead = 0;
        Object.entries(data.results).forEach(([email, status]) => {
            const originalLine = chunk.find(l => {
                const p = parseEmailLine(l);
                return p && p.email === email;
            }) || email;
            results.push({ email, status: status ? 'Active' : 'Dead', full_line: originalLine });
            status ? live++ : dead++;
        });
        return { success: true, results, live, dead };
    }
    return { success: false, error: data.error || 'UNKNOWN', errorCount: chunk.length };
}

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    if (req.method !== 'POST') {
        return res.status(405).json({ creator: CONFIG.CREATOR, success: false, error: 'Use POST. Body JSON: {"emails":["a@gmail.com"]} atau form-field "emails" (pisah koma/newline)' });
    }

    // Ambil emails dari JSON body ATAU form field "emails"
    let emails = [];
    if (req.body && Array.isArray(req.body.emails)) {
        emails = req.body.emails;
    } else if (req.body && typeof req.body.emails === 'string') {
        emails = req.body.emails.split(/[\n,]/);
    }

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
            failedChunks.push({ chunk: i + 1, error: r.error });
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
