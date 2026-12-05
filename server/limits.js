'use strict';
// Bounded in-process abuse protection; production edge limits can be stricter.
module.exports = function limit(max, windowMs, totalMax = max * 10) {
  const clients = new Map();
  let ends = 0, total = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= ends) { clients.clear(); total = 0; ends = now + windowMs; }
    const key = req.ip;
    const used = clients.get(key) || 0;
    if (used >= max || total >= totalMax || (!clients.has(key) && clients.size >= 1000)) {
      res.set('Retry-After', String(Math.ceil((ends - now) / 1000)));
      return res.status(429).json({ ok: false, error: 'محاولات كثيرة؛ انتظر قليلًا ثم حاول مرة أخرى.' });
    }
    clients.set(key, used + 1); total += 1;
    next();
  };
};
