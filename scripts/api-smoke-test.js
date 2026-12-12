'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const port = 18789;
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), SOURCES: 'none', RATE_LIMIT_MAX_REQUESTS: '5', API_TOKEN: 'smoke-test-token' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const base = 'http://127.0.0.1:' + port;
  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const response = await fetch(base + '/health');
        if (response.ok) { ready = true; break; }
      } catch {}
      await sleep(250);
    }
    assert.ok(ready, 'server did not start: ' + stderr);
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'p2p-monitor');
    const invalid = await fetch(base + '/offers?token=USDT%2F..&fiat=EUR', { headers: { Authorization: 'Bearer smoke-test-token' } });
    assert.equal(invalid.status, 400, 'invalid token must be rejected');
    const missing = await fetch(base + '/missing');
    assert.equal(missing.status, 404);
    const method = await fetch(base + '/health', { method: 'POST' });
    assert.equal(method.status, 405);
    const preflight = await fetch(base + '/offers', { method: 'OPTIONS', headers: { Origin: 'https://appassets.androidplatform.net', 'Access-Control-Request-Headers': 'authorization' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://appassets.androidplatform.net');
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/i);
    const blockedOrigin = await fetch(base + '/health', { headers: { Origin: 'https://untrusted.example' } });
    assert.equal(blockedOrigin.status, 403, 'unlisted browser origins must be rejected');
    const unauthorizedOffer = await fetch(base + '/offers?token=USDT&fiat=EUR');
    assert.equal(unauthorizedOffer.status, 401, 'configured API token must be required');
    const unauthorizedSpot = await fetch(base + '/spot-books?exchange=bybit&symbols=BTC-USDT');
    assert.equal(unauthorizedSpot.status, 401, 'spot books must use the configured API token');
    const invalidSpot = await fetch(base + '/spot-books?exchange=unknown&symbols=BTC-USDT', { headers: { Authorization: 'Bearer smoke-test-token' } });
    assert.equal(invalidSpot.status, 400, 'unsupported spot exchange must be rejected');
    const unauthorizedSpotRoute = await fetch(base + '/spot-routes?exchange=bybit&startAsset=USDT&amount=1000&feePct=0.1');
    assert.equal(unauthorizedSpotRoute.status, 401, 'spot route calculation must require the configured API token');
    const invalidSpotRoute = await fetch(base + '/spot-routes?exchange=bybit&startAsset=USDT&amount=0&feePct=0.1', { headers: { Authorization: 'Bearer smoke-test-token' } });
    assert.equal(invalidSpotRoute.status, 400, 'invalid spot route amount must be rejected');
    const auth = { headers: { Authorization: 'Bearer smoke-test-token' } };
    const firstOffer = await fetch(base + '/offers?token=USDT&fiat=EUR', auth);
    const secondOffer = await fetch(base + '/offers?token=USDT&fiat=EUR', auth);
    const limitedOffer = await fetch(base + '/offers?token=USDT&fiat=EUR', auth);
    assert.equal(firstOffer.status, 503, 'unconfigured source should fail closed without external requests');
    assert.equal(secondOffer.status, 503, 'second request should remain below the limit');
    assert.equal(limitedOffer.status, 429, 'per-IP request limit must reject excess requests');
    assert.ok(Number(limitedOffer.headers.get('retry-after')) >= 1, 'rate limit must provide Retry-After');
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const body = await page.text();
    assert.match(body, /P2P Monitor/);
    console.log('API SMOKE PASS: health, validation, 404/405, CORS preflight and app shell.');
  } finally {
    child.kill('SIGTERM');
  }
})().catch(error => { console.error('API SMOKE FAIL:', error); process.exitCode = 1; });
