const { send } = require('../lib/core.js');
module.exports = async (req, res) => {
  try {
    const r = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(3000) });
    send(res, 200, { ip: (await r.text()).trim() });
  } catch (e) { send(res, 502, { error: String((e && e.message) || e) }); }
};
