const { send } = require('../lib/core.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = async (req, res) => {
  try {
    // ?hold=900 keeps the call open that long, so parallel calls cannot reuse one instance (used by /burst)
    let hold = 0;
    try { hold = Number((req.query && req.query.hold) || new URL(req.url, 'http://x').searchParams.get('hold')) || 0; } catch { /* no query */ }
    if (hold > 0) await sleep(Math.min(hold, 1500));
    const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(3000) });
    send(res, 200, { ip: (await r.text()).trim() });
  } catch (e) { send(res, 502, { error: String((e && e.message) || e) }); }
};
