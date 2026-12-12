const { send, KEYS, configured } = require('../lib/core.js');
module.exports = (req, res) => send(res, 200, { ok: configured(), keys: KEYS.length, host: 'vercel' });
