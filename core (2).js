// lib/core.js — shared code for the Vercel version of the ask relay (no dependencies, Node 18+).
// Each wallet's ask arrives as its own function call. State does not survive between calls, so the main
// server sends a `slot` number (0, 1, 2 ... per wallet in a drop) and the key is picked from it: slot N uses key N.
// Give RELAY_KEYS at least as many keys as wallets you expect per drop so no two wallets share a key.
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const SECRET = String(process.env.RELAY_SECRET || '');
const KEYS = [...new Set(String(process.env.RELAY_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean))];
const OS_ORIGIN = new URL(process.env.RELAY_OS_ORIGIN || 'https://api.opensea.io'); // override only for local tests
const OS_BASE = '/api/v2';
const GAP_MS = 8;
const ASK_TIMEOUT_MS = 1800;
const TERMINAL_422 = /SUPPLY_EXHAUSTED|MINT_LIMIT_EXCEED|cannot mint any more|has reached its limit/i;

const mod = OS_ORIGIN.protocol === 'https:' ? https : http;
const agent = new mod.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8 });
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function configured() { return Boolean(SECRET) && KEYS.length > 0; }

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

function warm(n) { for (let i = 0; i < n; i++) osReq('GET', '/', {}, null, 3000).catch(() => {}); }

async function waitUntil(t) {
  await sleep(t - Date.now() - 1);
  while (Date.now() < t) { /* spin the last millisecond */ }
}

async function runAsk(job, slot) {
  const path = `${OS_BASE}/drops/${encodeURIComponent(job.slug)}/mint`;
  const body = JSON.stringify({ minter: job.minter, quantity: job.quantity });
  let tries = 0;
  const hist = {}; // how many times OpenSea answered each status (0 = no answer / timeout), so a failure says what it was
  let first = null; // the first answer that was not a 200
  let last = { status: 0, text: 'no attempt', ms: 0, left: 0, tries: 0, key: '-', hist, first };
  warm(2); // open the connection to OpenSea during the wait so the first ask skips the handshake
  await waitUntil(job.startMs);
  for (;;) {
    if (job.cancelled) return last;
    tries++;
    const key = KEYS[(slot + tries - 1) % KEYS.length];
    const s = Date.now();
    // an attempt must not outlive the deadline, or the answer would reach the bot after it stopped listening
    const r = await osReq('POST', path, { 'x-api-key': key, 'content-type': 'application/json' }, body, Math.max(300, Math.min(ASK_TIMEOUT_MS, job.deadlineMs - s + 50)));
    hist[r.status] = (hist[r.status] || 0) + 1;
    if (r.status !== 200 && !first) first = { status: r.status, at: Date.now() - job.startMs, text: String(r.text || '').replace(/\s+/g, ' ').slice(0, 100) };
    last = { status: r.status, text: r.text, ms: Date.now() - s, left: s - job.startMs, tries, key: key.slice(-4), hist, first };
    if (r.status === 200) return last;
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
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.setHeader('content-length', Buffer.byteLength(s));
  res.setHeader('cache-control', 'no-store');
  res.setHeader('connection', 'keep-alive');
  res.end(s);
}

// Vercel may have parsed the body already; otherwise read the stream.
async function readJson(req, limit = 4096) {
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (typeof b === 'string') return JSON.parse(b);
  if (Buffer.isBuffer(b)) return JSON.parse(b.toString('utf8'));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function validJob(j, now) {
  return j && /^[A-Za-z0-9_-]{1,100}$/.test(String(j.slug)) && /^0x[0-9a-fA-F]{40}$/.test(String(j.minter))
    && Number.isInteger(j.quantity) && j.quantity >= 1 && j.quantity <= 50
    && Number.isFinite(j.startMs) && j.startMs > now - 60_000 && j.startMs < now + 120_000
    && Number.isFinite(j.deadlineMs) && j.deadlineMs >= j.startMs && j.deadlineMs <= j.startMs + 10_000;
}

module.exports = { KEYS, configured, runAsk, sameSecret, send, readJson, validJob };
