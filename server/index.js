'use strict';
require('dotenv').config?.();
const app = require('./app');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

app.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`Shipping platform running on http://${HOST}:${PORT} (mode: ${process.env.APP_MODE || 'test'})`);
});

// Warm the Torod city catalog in the background on boot, so the first
// visitor's city search is instant instead of waiting for the cold catalog
// load (4,000+ cities, paginated per region). A failed warm-up is ignored:
// the catalog still loads on demand when a visitor opens the form.
require('./torod').getCities().catch(() => {});

// Backfill the pre-discount price (21 SAR) onto sale rules created before
// the was-price field existed, so their discount badge can render.
try { require('./pricing').migrateSaleWasPrices(); } catch {}

require('./lifecycle').startWorker();

const analyticsCleanup=setInterval(()=>{try{require('./analytics').cleanup(true);}catch{console.error('[analytics] Retention cleanup failed');}},3600000);analyticsCleanup.unref();

let shopCleanupRunning=false;const shopCleanup=setInterval(async()=>{if(shopCleanupRunning)return;shopCleanupRunning=true;try{await require('./shop').tick();}catch{console.error('[shop] Reservation check deferred');}finally{shopCleanupRunning=false;}},60000);shopCleanup.unref();
