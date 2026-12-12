'use strict';
// Saudi city/district catalog, cached from the ShipChat server.
// The bot resolves city/district NAMES the customer types to the IDs the
// server requires; IDs are never guessed and never come from the AI.
// Name matching mirrors the server's normalization (torod.js): Arabic
// letters normalized, spaces/hyphens removed, case-insensitive.

function normalizeName(value) {
  return String(value || '')
    .replace(/^\s*(?:حي|مدينة)\s+/, '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\s\-]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[ً-ٰٟـ]/g, '');
}

function scoreMatch(wantNorm, candidateNorm) {
  if (!wantNorm || !candidateNorm) return -1;
  if (candidateNorm === wantNorm) return 100;
  if (candidateNorm.startsWith(wantNorm)) return 80;
  if (candidateNorm.includes(wantNorm)) return 60;
  if (wantNorm.includes(candidateNorm) && candidateNorm.length >= 3) return 40;
  return -1;
}

class Catalog {
  constructor(client, { ttlMs = 6 * 3_600_000 } = {}) {
    this.client = client;
    this.ttlMs = ttlMs;
    this.cities = null;
    this.citiesAt = 0;
    this.districts = new Map(); // cityId -> {items, at}
  }

  async loadCities({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.cities && now - this.citiesAt < this.ttlMs) return this.cities;
    const res = await this.client.getCities();
    if (res.loading) throw new Error('قائمة المدن تجهز الآن؛ حاول بعد لحظات.');
    const data = res.data || [];
    this.cities = data;
    this.citiesAt = now;
    return data;
  }

  async loadDistricts(cityId, { force = false } = {}) {
    const now = Date.now();
    const cached = this.districts.get(Number(cityId));
    if (!force && cached && now - cached.at < this.ttlMs) return cached.items;
    const res = await this.client.getDistricts(cityId);
    if (res.loading) throw new Error('قائمة الأحياء تجهز الآن؛ حاول بعد لحظات.');
    const items = res.data || [];
    this.districts.set(Number(cityId), { items, at: now });
    return items;
  }

  // Best matches for a typed name among items with `name`/`name_en`.
  // Returns up to `limit` items, best score first. An exact match wins
  // alone; otherwise close matches are offered as buttons.
  findMatches(items, query, limit = 8) {
    const want = normalizeName(query);
    if (!want) return (items || []).slice(0, limit);
    const scored = [];
    for (const item of items || []) {
      const names = [item.name, item.name_en].filter(Boolean);
      let best = -1;
      for (const n of names) best = Math.max(best, scoreMatch(want, normalizeName(n)));
      if (best >= 0) scored.push({ item, score: best });
    }
    scored.sort((a, b) => b.score - a.score || String(a.item.name).localeCompare(String(b.item.name), 'ar'));
    const exact = scored.filter((s) => s.score === 100);
    if (exact.length) return exact.slice(0, limit).map((s) => s.item);
    return scored.slice(0, limit).map((s) => s.item);
  }

  // The one catalog item whose name (Arabic or English) normalizes
  // exactly to the query — the only match confident enough to accept a
  // customer-typed value without asking. Null when there is no exact
  // match or more than one candidate (duplicate rows are ambiguous).
  exactMatch(items, query) {
    const want = normalizeName(query);
    if (!want) return null;
    const hits = (items || []).filter(item => item.name && Number(item.id) > 0 &&
      [item.name, item.name_en].some(n => n && normalizeName(n) === want));
    return hits.length === 1 ? hits[0] : null;
  }

  async resolveCityExact(name) {
    return this.exactMatch(await this.loadCities(), name);
  }

  async resolveDistrictExact(cityId, name) {
    return this.exactMatch(await this.loadDistricts(cityId), name);
  }

  async resolveCity(name) {
    const cities = await this.loadCities();
    return this.findMatches(cities, name, 8);
  }

  async searchCities(query) {
    const aliases = { jiddah: 'jeddah', mecca: 'makkah', medina: 'madinah' };
    return this.findMatches(await this.loadCities(), aliases[normalizeName(query)] || query, Infinity);
  }

  async searchDistricts(cityId, query) {
    return this.findMatches(await this.loadDistricts(cityId), query, Infinity);
  }

  async resolveDistrict(cityId, name) {
    const districts = await this.loadDistricts(cityId);
    return this.findMatches(districts, name, 8);
  }

  cityById(id) {
    if (!this.cities) return null;
    return this.cities.find((c) => Number(c.id) === Number(id) || Number(c.cities_id) === Number(id)) || null;
  }
}

module.exports = { Catalog, normalizeName, scoreMatch };
