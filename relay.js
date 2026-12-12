// relay.js — OpenSea ask relay. Zero dependencies, Node 18+.
// Runs on another host so its asks leave from a different IP than the main server.
//
// ENV (set on the relay host):
//   RELAY_SECRET  required  shared secret; the main server sends it in the x-relay-secret header
//   RELAY_KEYS    required  comma-separated OpenSea API keys this relay may use (keep them separate from the main server's keys)
//   PORT          optional  default 8080 (Render/Railway set it for you; Hugging Face Spaces use 7860)
//   WARM_N        optional  sockets pre-opened to OpenSea whenever the main server syncs the clock (default 6)
//
// Endpoints:
//   GET  /time   -> { t: <relay clock ms> }  (main server uses it to correct clock offset and to keep sockets warm)
//   POST /ask    -> header x-relay-secret; body { slug, minter, quantity, startMs, deadlineMs }
//                   fires POST /drops/{slug}/mint at startMs, retrying 409/429/5xx every 8ms until 200 or deadline,
//                   and answers { status, text, ms, left, tries, key, t } with OpenSea's reply.

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const SECRET = String(process.env.RELAY_SECRET || '');
const KEYS = [...new Set(String(process.env.RELAY_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean))];
const WARM_N = Math.max(1, Math.min(32, Number(process.env.WARM_N) || 6));
const OS_ORIGIN = new URL(process.env.RELAY_OS_ORIGIN || 'https://api.opensea.io');
const OS_BASE = '/api/v2';
const GAP_MS = 8;
const ASK_TIMEOUT_MS = 1800;
const MAX_JOBS = 64;
const TERMINAL_422 = /SUPPLY_EXHAUSTED|MINT_LIMIT_EXCEED|cannot mint any more|has reached its limit/i;

if (!SECRET) { console.error('RELAY_SECRET is not set — refusing to start (the relay would be open to anyone).'); process.exit(1); }
if (!KEYS.length) { console.error('RELAY_KEYS is empty — nothing to ask with.'); process.exit(1); }

const mod = OS_ORIGIN.protocol === 'https:' ? https : http;
const agent = new mod.Agent({ keepAlive: true, maxSockets: 128, maxFreeSockets: 64 });
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// One HTTP/1.1 request on the warm keep-alive pool. Never rejects: network trouble comes back as status 0.
function osReq(method, path, headers, body, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const h = { 'user-agent': 'node', accept: 'application/json', ...headers };
    if (body) h['content-length'] = Buffer.byteLength(body);
    const req = mod.request({ protocol: OS_ORIGIN.protocol, hostname: OS_ORIGIN.hostname, port: OS_ORIGIN.port || undefined, path, method, headers: h, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => finish({ status: 0, text: String((e && e.message) || e) }));
    });
    const timer = setTimeout(() => { req.destroy(new Error('timeout')); finish({ status: 0, text: 'timeout' }); }, timeoutMs);
    req.on('error', (e) => finish({ status: 0, text: String((e && e.message) || e) }));
    if (body) req.write(body);
    req.end();
  });
}

// Pre-open n sockets to OpenSea so the first real ask does not pay a TLS handshake.
function warm(n) {
  for (let i = 0; i < n; i++) osReq('GET', '/', {}, null, 3000).catch(() => {});
}

// Key rotation: least recently used key first, never the key just used for this job, skip keys that returned 401.
const lastUse = new Map(KEYS.map((k) => [k, 0]));
const deadUntil = new Map();
function pickKey(avoid) {
  const now = Date.now();
  let best = null;
  for (const k of KEYS) {
    if ((deadUntil.get(k) || 0) > now) continue;
    if (k === avoid && KEYS.length > 1) continue;
    if (best === null || lastUse.get(k) < lastUse.get(best)) best = k;
  }
  if (best === null) best = KEYS[0];
  lastUse.set(best, now);
  return best;
}

async function waitUntil(t) {
  await sleep(t - Date.now() - 1);
  while (Date.now() < t) { /* spin the last millisecond */ }
}

let activeJobs = 0;
async function runAsk(job) {
  const path = `${OS_BASE}/drops/${encodeURIComponent(job.slug)}/mint`;
  const body = JSON.stringify({ minter: job.minter, quantity: job.quantity });
  let tries = 0;
  let avoid = null;
  let last = { status: 0, text: 'no attempt', ms: 0, left: 0, tries: 0, key: '-' };
  warm(1);
  await waitUntil(job.startMs);
  for (;;) {
    if (job.cancelled) return last;
    tries++;
    const key = pickKey(avoid);
    avoid = key;
    const s = Date.now();
    const r = await osReq('POST', path, { 'x-api-key': key, 'content-type': 'application/json' }, body, ASK_TIMEOUT_MS);
    last = { status: r.status, text: r.text, ms: Date.now() - s, left: s - job.startMs, tries, key: key.slice(-4) };
    if (r.status === 200) return last;
    if (r.status === 401) deadUntil.set(key, Date.now() + 60 * 60_000);
    const retryable = r.status === 0 || r.status === 401 || r.status === 408 || r.status === 409 || r.status === 425 || r.status === 429 || r.status >= 500;
    if (!retryable || TERMINAL_422.test(r.text)) return last;
    if (Date.now() > job.deadlineMs) return last;
    await sleep(r.status === 429 ? 5 : GAP_MS);
  }
}

function sameSecret(got) {
  const a = Buffer.from(String(got || ''));
  const b = Buffer.from(SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function send(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/time') { warm(WARM_N); return send(res, 200, { t: Date.now() }); }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) return send(res, 200, { ok: true, keys: KEYS.length, jobs: activeJobs });
    if (req.method === 'GET' && req.url === '/ip') { // which public IP this relay's asks leave from
      try { const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(3000) }); return send(res, 200, { ip: (await r.text()).trim() }); }
      catch (e) { return send(res, 502, { error: String((e && e.message) || e) }); }
    }
    if (req.method === 'POST' && req.url === '/ask') {
      if (!sameSecret(req.headers['x-relay-secret'])) return send(res, 401, { error: 'unauthorized' });
      let j;
      try { j = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad body' }); }
      const now = Date.now();
      const ok = j && /^[A-Za-z0-9_-]{1,100}$/.test(String(j.slug)) && /^0x[0-9a-fA-F]{40}$/.test(String(j.minter))
        && Number.isInteger(j.quantity) && j.quantity >= 1 && j.quantity <= 50
        && Number.isFinite(j.startMs) && j.startMs > now - 60_000 && j.startMs < now + 120_000
        && Number.isFinite(j.deadlineMs) && j.deadlineMs >= j.startMs && j.deadlineMs <= j.startMs + 10_000;
      if (!ok) return send(res, 400, { error: 'invalid job' });
      if (activeJobs >= MAX_JOBS) return send(res, 429, { error: 'busy' });
      const job = { slug: String(j.slug), minter: String(j.minter), quantity: j.quantity, startMs: j.startMs, deadlineMs: j.deadlineMs, cancelled: false };
      res.on('close', () => { if (!res.writableEnded) job.cancelled = true; }); // caller gave up (it already has a winner)
      activeJobs++;
      try {
        const out = await runAsk(job);
        console.log(`ask ${job.minter.slice(0, 8)} ${job.slug.slice(0, 24)} -> ${out.status} ${out.ms}ms left=${out.left}ms tries=${out.tries} key=...${out.key}`);
        if (!res.writableEnded && !res.destroyed) send(res, 200, { ...out, t: Date.now() });
      } finally { activeJobs--; }
      return undefined;
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: String((e && e.message) || e) });
    return undefined;
  }
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.listen(PORT, () => { console.log(`relay up on :${PORT} · ${KEYS.length} keys · origin ${OS_ORIGIN.origin}`); warm(WARM_N); });
