const http = require('http');
const fs = require('fs');
const path = require('path');

// Load .env file if present (no external dependencies required)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (!process.env[key]) process.env[key] = val;
        }
    }
}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SECRETS_FILE = path.join(DATA_DIR, 'server-secrets.json');
const INDEX_FILE = path.join(__dirname, 'index.html');

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJsonSafe(filePath, data) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function getActiveGeminiKey() {
    const envKey = (process.env.GEMINI_API_KEY || '').trim();
    if (envKey) return envKey;
    const secrets = readJsonSafe(SECRETS_FILE, {});
    return (secrets.geminiApiKey || '').trim();
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function readRequestBody(req, maxBytes = 10 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error('Payload too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-3-flash-preview'];

async function callGeminiWithFallback(apiKey, rawBody) {
    let lastResult = { ok: false, status: 502, model: GEMINI_MODELS[0], text: JSON.stringify({ error: { message: 'Không thể kết nối Gemini API.' } }) };
    for (const model of GEMINI_MODELS) {
        try {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const upstream = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: rawBody
            });
            const dataText = await upstream.text();
            lastResult = { ok: upstream.ok, status: upstream.status, model, text: dataText };
            if (upstream.ok) {
                return lastResult;
            }
            if (upstream.status === 400 || upstream.status === 401 || upstream.status === 403) {
                return lastResult;
            }
        } catch (err) {
            lastResult = { ok: false, status: 502, model, text: JSON.stringify({ error: { message: err.message } }) };
        }
    }
    return lastResult;
}

const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        return res.end();
    }

    // 1. Serve index.html for both Student (/) and Admin (/admin) routes
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/admin')) {
        if (!fs.existsSync(INDEX_FILE)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('index.html not found');
        }
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return fs.createReadStream(INDEX_FILE).pipe(res);
    }

    // 2. Get shared config (never expose server-side geminiApiKey to students)
    if (req.method === 'GET' && pathname === '/api/ueh-dsa-config') {
        const cfg = readJsonSafe(CONFIG_FILE, null);
        const envScriptUrl = (process.env.APPS_SCRIPT_URL || '').trim();
        if (!cfg) {
            if (envScriptUrl) {
                return sendJson(res, 200, { config: { appsScriptUrl: envScriptUrl } });
            }
            return sendJson(res, 200, {});
        }
        const safeCfg = {
            ...cfg,
            geminiApiKey: '',
            appsScriptUrl: (cfg.appsScriptUrl || envScriptUrl || '').trim()
        };
        return sendJson(res, 200, { config: safeCfg });
    }

    // 3. Save shared config from Admin (and store geminiApiKey privately on server)
    if (req.method === 'POST' && pathname === '/api/ueh-dsa-config') {
        try {
            const raw = await readRequestBody(req);
            const incoming = JSON.parse(raw || '{}');
            const cfg = incoming && incoming.config ? incoming.config : incoming;
            if (!cfg || typeof cfg !== 'object') {
                return sendJson(res, 400, { error: 'Invalid config payload' });
            }

            const incomingKey = (cfg.geminiApiKey || '').trim();
            if (incomingKey) {
                const secrets = readJsonSafe(SECRETS_FILE, {});
                secrets.geminiApiKey = incomingKey;
                secrets.updatedAt = Date.now();
                writeJsonSafe(SECRETS_FILE, secrets);
            }

            const publicCfg = { ...cfg, geminiApiKey: '' };
            writeJsonSafe(CONFIG_FILE, publicCfg);
            return sendJson(res, 200, { ok: true, hasServerKey: !!getActiveGeminiKey() });
        } catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }

    // 4. Secure Gemini AI proxy (all users share the server's API key, with model fallback)
    if (req.method === 'POST' && pathname === '/api/gemini') {
        const apiKey = getActiveGeminiKey();
        if (!apiKey) {
            return sendJson(res, 503, { error: 'Server chưa cấu hình GEMINI_API_KEY.' });
        }
        try {
            const raw = await readRequestBody(req);
            const result = await callGeminiWithFallback(apiKey, raw);
            res.writeHead(result.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'X-Gemini-Model': result.model || ''
            });
            return res.end(result.text);
        } catch (err) {
            return sendJson(res, 502, { error: 'Lỗi kết nối Gemini API: ' + err.message });
        }
    }

    // 4B. Test Gemini API connectivity & key validity for Admin dashboard
    if (req.method === 'GET' && pathname === '/api/test-gemini') {
        const apiKey = getActiveGeminiKey();
        if (!apiKey) {
            return sendJson(res, 200, { ok: false, status: 503, error: 'Chưa cấu hình GEMINI_API_KEY trên Server.' });
        }
        const testPayload = JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'Trả lời ngắn: OK' }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 16 }
        });
        const result = await callGeminiWithFallback(apiKey, testPayload);
        if (result.ok) {
            return sendJson(res, 200, { ok: true, model: result.model });
        }
        let errMsg = `HTTP ${result.status}`;
        try {
            const parsed = JSON.parse(result.text);
            if (parsed?.error?.message) errMsg = parsed.error.message;
        } catch {}
        return sendJson(res, 200, { ok: false, status: result.status, model: result.model, error: errMsg });
    }

    // 5. Server & Data Status endpoint for Admin dashboard
    if (req.method === 'GET' && pathname === '/api/server-status') {
        const cfg = readJsonSafe(CONFIG_FILE, {});
        const mem = process.memoryUsage();
        return sendJson(res, 200, {
            online: true,
            uptimeSeconds: Math.floor(process.uptime()),
            hasGeminiKey: !!getActiveGeminiKey(),
            keySource: process.env.GEMINI_API_KEY ? '.env / Environment' : (readJsonSafe(SECRETS_FILE, {}).geminiApiKey ? 'Admin UI (server-secrets.json)' : 'Chưa cấu hình'),
            memoryMB: Math.round(mem.rss / 1024 / 1024),
            stats: {
                qaCount: Array.isArray(cfg.qaScenarios) ? cfg.qaScenarios.length : 0,
                docsCount: Array.isArray(cfg.uploadedDocs) ? cfg.uploadedDocs.length : 0,
                eventsCount: Array.isArray(cfg.annualEvents) ? cfg.annualEvents.length : 0,
                updatedAt: cfg._updatedAt || null
            }
        });
    }

    // 6. Download server data backup
    if (req.method === 'GET' && pathname === '/api/backup') {
        const cfg = readJsonSafe(CONFIG_FILE, {});
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="ueh-dsa-server-backup.json"'
        });
        return res.end(JSON.stringify(cfg, null, 2));
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
});

let activePort = PORT;

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && activePort < PORT + 10) {
        console.log(`[UEH DSA Server] Cổng ${activePort} đang bận, tự động chuyển sang cổng ${activePort + 1}...`);
        activePort += 1;
        setTimeout(() => server.listen(activePort), 150);
    } else {
        console.error('[UEH DSA Server] Lỗi khởi động:', err.message);
        process.exit(1);
    }
});

server.listen(activePort, () => {
    console.log(`[UEH DSA Server] Đang chạy tại http://localhost:${activePort}`);
    console.log(`[UEH DSA Server] Trạng thái Gemini Key: ${getActiveGeminiKey() ? 'Đã cấu hình' : 'Chưa cấu hình (đặt trong .env hoặc Admin UI)'}`);
});
