'use strict';
// Live integration test for the production HTTP adapter pipeline.
// Uses public read-only P2P endpoints; never places orders or uses credentials.
const { spawn } = require('node:child_process');
const port = 18765;
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, PORT: String(port), SOURCES: 'bybit,okx,htx', CACHE_TTL_MS: '0' },
  stdio: ['ignore', 'pipe', 'pipe']
});
let stderr = '';
child.stderr.on('data', b => { stderr += b.toString(); });
child.stdout.on('data', b => process.stdout.write(b));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(path) {
  const r = await fetch(base + path, { signal: AbortSignal.timeout(15000) });
  const body = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${JSON.stringify(body)}`);
  return body;
}
async function main() {
  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      if (child.exitCode !== null) throw new Error('Server exited early: ' + stderr);
      try { const h = await get('/health'); ready = h.ok === true; if (ready) break; } catch {}
      await sleep(500);
    }
    if (!ready) throw new Error('Server did not become ready: ' + stderr);
    const result = await get('/offers?token=USDT&fiat=RUB');
    if (!result.ok || !Array.isArray(result.offers) || !Array.isArray(result.sources)) {
      throw new Error('Invalid /offers response envelope');
    }
    const bySource = Object.fromEntries(result.sources.map(x => [x.source, x]));
    for (const source of ['bybit', 'okx', 'htx']) {
      const s = bySource[source];
      if (!s || !s.ok || !Number.isInteger(s.count) || s.count < 1) {
        throw new Error(source + ' adapter failed: ' + JSON.stringify(s || null));
      }
    }
    const bad = result.offers.filter(o =>
      !o.id || ![0,1].includes(o.side) ||
      !Number.isFinite(o.price) || o.price <= 0 ||
      !Number.isFinite(o.qty) || o.qty <= 0 ||
      !Number.isFinite(o.min) || o.min < 0 ||
      !Number.isFinite(o.max) || o.max <= 0 || o.max < o.min ||
      !Array.isArray(o.pay) || o.pay.some(p => typeof p !== 'string' || p === '[OBJECT OBJECT]')
    );
    if (bad.length) throw new Error('Invalid normalized offers: ' + bad.length + '; sample=' + JSON.stringify(bad.slice(0,2)));
    for (const source of ['bybit', 'okx', 'htx']) {
      const rows = result.offers.filter(o => o.source === source);
      if (!rows.length) throw new Error(source + ' returned no normalized offers');
      const payCount = rows.filter(o => o.pay.length).length;
      console.log(JSON.stringify({ test: 'adapter', source, offers: rows.length, withPaymentMethods: payCount, buySide: rows.filter(o=>o.side===1).length, sellSide: rows.filter(o=>o.side===0).length }));
    }
    console.log('INTEGRATION PASS: live /offers endpoint normalized all three sources.');
  } finally {
    child.kill('SIGTERM');
  }
}
main().catch(e => { console.error('INTEGRATION FAIL:', e.message); process.exitCode = 1; });
