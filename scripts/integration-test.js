'use strict';
// Live integration tests for each production adapter using read-only public endpoints.
const { spawn } = require('node:child_process');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function testSource(source, fiat, port) {
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), SOURCES: source, CACHE_TTL_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', b => { stderr += b.toString(); });
  child.stdout.on('data', b => process.stdout.write(b));
  async function get(path) {
    const r = await fetch(base + path, { signal: AbortSignal.timeout(15000) });
    const body = await r.json();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${JSON.stringify(body)}`);
    return body;
  }
  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      if (child.exitCode !== null) throw new Error('Server exited early: ' + stderr);
      try { const h = await get('/health'); ready = h.ok === true; if (ready) break; } catch {}
      await sleep(500);
    }
    if (!ready) throw new Error('Server did not become ready: ' + stderr);
    const [result, duplicate] = await Promise.all([get(`/offers?token=USDT&fiat=${fiat}`), get(`/offers?token=USDT&fiat=${fiat}`)]);
    if (!duplicate.coalesced) throw new Error(source + ' concurrent identical requests were not coalesced');
    const status = result.sources?.find(x => x.source === source);
    if (!result.ok || !status?.ok || !Number.isInteger(status.count) || status.count < 1) {
      throw new Error(source + ' adapter returned no normalized offers: ' + JSON.stringify(status || result));
    }
    const rows = result.offers.filter(o => o.source === source);
    if (rows.length !== status.count) throw new Error(source + ' count mismatch: source=' + status.count + ', normalized=' + rows.length);
    const bad = rows.filter(o =>
      !o.id || ![0,1].includes(o.side) ||
      !Number.isFinite(o.price) || o.price <= 0 ||
      !Number.isFinite(o.qty) || o.qty <= 0 ||
      !Number.isFinite(o.min) || o.min < 0 ||
      !Number.isFinite(o.max) || o.max <= 0 || o.max < o.min ||
      !Array.isArray(o.pay) || o.pay.some(p => typeof p !== 'string' || p === '[OBJECT OBJECT]')
    );
    if (bad.length) throw new Error(source + ' invalid normalized offers: ' + bad.length + '; sample=' + JSON.stringify(bad.slice(0,2)));
    console.log(JSON.stringify({
      test: 'adapter', source, fiat, offers: rows.length,
      withPaymentMethods: rows.filter(o => o.pay.length).length,
      buySide: rows.filter(o => o.side === 0).length,
      sellSide: rows.filter(o => o.side === 1).length,
      paymentExamples: [...new Set(rows.flatMap(o => o.pay))].slice(0, 8)
    }));
  } finally {
    child.kill('SIGTERM');
  }
}
async function main() {
  // HTX is currently configured with RUB by default; Bybit and OKX are tested with EUR.
  await testSource('bybit', 'EUR', 18765);
  await testSource('okx', 'EUR', 18766);
  await testSource('htx', 'RUB', 18767);
  console.log('INTEGRATION PASS: all three production adapters returned normalized live offers.');
}
main().catch(e => { console.error('INTEGRATION FAIL:', e.message); process.exitCode = 1; });
