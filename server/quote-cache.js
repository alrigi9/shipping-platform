'use strict';
// In-memory cache of successful GET /api/quote responses, keyed by route.
// Used ONLY as a fallback: when a live Torod quote fails, the last good
// quote for the exact route is served (marked stale) instead of an error.
// A route that never quoted successfully has nothing to serve, so this
// cannot fix a deterministically failing route (e.g. a broken pickup).
// Errors are never cached. Entries expire after TTL_MS.
const TTL_MS = 5 * 60 * 1000;
const store = new Map();
function key(fromId, toId, weight) { return Number(fromId) + ':' + Number(toId) + ':' + Number(weight); }
function get(fromId, toId, weight) {
  const entry = store.get(key(fromId, toId, weight));
  if (!entry) return null;
  if (Date.now() - entry.storedAt > TTL_MS) { store.delete(key(fromId, toId, weight)); return null; }
  return entry.body;
}
function set(fromId, toId, weight, body) {
  if (store.size > 500) store.clear();
  store.set(key(fromId, toId, weight), { body, storedAt: Date.now() });
}
function clear() { store.clear(); }
module.exports = { get, set, clear, TTL_MS };
