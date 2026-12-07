'use strict';
const compression = require('compression');
const {constants} = require('node:zlib');
const catalogs = new Set(['/api/cities', '/api/districts', '/api/experience/content']);

function filter(req, res) {
  const pathname = req.originalUrl.split('?')[0].toLowerCase();
  // Compress the public page, assets and catalogs only. Account, payment,
  // address lookup and admin responses retain their existing behavior.
  return ['GET', 'HEAD'].includes(req.method)
    && res.statusCode === 200
    && !req.headers.range
    && (!(pathname === '/api' || pathname.startsWith('/api/')) || catalogs.has(pathname))
    && compression.filter(req, res);
}

module.exports = compression({
  filter,
  threshold: 1024,
  level: 4,
  brotli: {params: {[constants.BROTLI_PARAM_QUALITY]: 4}},
});
module.exports.filter = filter;
