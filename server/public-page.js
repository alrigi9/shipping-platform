'use strict';
const fs = require('node:fs');
const path = require('node:path');
const experience = require('./experience');
const template = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const placeholder = '<div class="promo-strip hidden" id="promo-strip"><div id="promoContent"></div><button type="button" class="promo-close" id="promo-close" aria-label="إغلاق الإعلان">×</button></div>';
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Render public pricing before first paint. Only the page shell is cached;
// each response uses current settings, prices and the publication schedule.
function render() {
  const offer = experience.offer();
  const content = offer.enabled
    ? `<strong>${escape(offer.title)}</strong>${offer.couriers.map(c => `<span>${escape(c.name)} — ${c.priceSar.toFixed(2)} ريال${c.includedKg?` حتى ${escape(c.includedKg)} كغ`:""}</span>`).join('')}<details><summary>شروط العرض</summary><p>${escape(offer.terms)}</p></details>`
    : '';
  return template.replace(placeholder, `<div class="promo-strip${offer.enabled ? '' : ' hidden'}" id="promo-strip" data-rendered="true"><div id="promoContent">${content}</div><button type="button" class="promo-close" id="promo-close" aria-label="إغلاق الإعلان">×</button></div>`);
}

function send(req, res) {
  res.set('Cache-Control', 'no-store').type('html').send(render());
}
module.exports = {render, send};
