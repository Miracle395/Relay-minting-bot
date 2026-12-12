const { send } = require('../lib/core.js');
module.exports = (req, res) => send(res, 200, { t: Date.now() });
