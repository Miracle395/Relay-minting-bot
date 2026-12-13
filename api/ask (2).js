const { configured, runAsk, sameSecret, send, readJson, validJob } = require('../lib/core.js');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    if (!configured()) return send(res, 500, { error: 'RELAY_SECRET or RELAY_KEYS missing' });
    if (!sameSecret(req.headers['x-relay-secret'])) return send(res, 401, { error: 'unauthorized' });
    let j;
    try { j = await readJson(req); } catch { return send(res, 400, { error: 'bad body' }); }
    if (!validJob(j, Date.now())) return send(res, 400, { error: 'invalid job' });
    const slot = Number.isInteger(j.slot) && j.slot >= 0 ? j.slot : 0;
    const job = { slug: String(j.slug), minter: String(j.minter), quantity: j.quantity, startMs: j.startMs, deadlineMs: j.deadlineMs, cancelled: false };
    res.on('close', () => { if (!res.writableEnded) job.cancelled = true; }); // caller already has a winner
    const out = await runAsk(job, slot);
    console.log(`ask ${job.minter.slice(0, 8)} ${job.slug.slice(0, 24)} -> ${out.status} ${out.ms}ms left=${out.left}ms tries=${out.tries} key=...${out.key} hist=${JSON.stringify(out.hist)} first=${JSON.stringify(out.first)}`);
    if (!res.writableEnded && !res.destroyed) send(res, 200, { ...out, t: Date.now() });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: String((e && e.message) || e) });
  }
};
