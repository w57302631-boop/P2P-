'use strict';
// Read-only spot market integration checks. No account keys or trading actions.
const { fetchSpotBook, SUPPORTED_SPOT_EXCHANGES } = require('../spot-adapters');
const { spawn } = require('node:child_process');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const results = [];
  const regionBlocked = [];
  for (const exchange of SUPPORTED_SPOT_EXCHANGES) {
    console.log('Checking spot order book:', exchange);
    try {
      const book = await fetchSpotBook(exchange, 'BTC', 'USDT');
      if (!book || book.exchange !== exchange || book.base !== 'BTC' || book.quote !== 'USDT') {
        throw new Error(exchange + ' returned an invalid normalized spot book');
      }
      if (!book.bids.length || !book.asks.length || !Number.isFinite(book.timestamp)) {
        throw new Error(exchange + ' returned an incomplete spot book');
      }
      if (book.bids[0][0] >= book.asks[0][0]) {
        throw new Error(exchange + ' returned a crossed top of book');
      }
      results.push({
        exchange,
        symbol: book.symbol,
        bidLevels: book.bids.length,
        askLevels: book.asks.length,
        timestampSource: book.timestampSource || 'exchange',
        spreadPct: (book.asks[0][0] / book.bids[0][0] - 1) * 100
      });
    } catch (error) {
      if (/HTTP 403:[\s\S]*block access from your country/i.test(error.message)) {
        regionBlocked.push(exchange);
        console.log('SPOT INTEGRATION SKIP: ' + exchange + ' is geo-blocked from this CI runner.');
        continue;
      }
      throw error;
    }
  }
  if (results.length < 3) throw new Error('Fewer than three exchanges returned spot books; passed=' + results.length + ', geoBlocked=' + regionBlocked.join(','));
  for (const result of results) console.log(JSON.stringify({ test: 'spot-orderbook', ...result }));
  console.log('SPOT INTEGRATION PASS: ' + results.length + '/4 exchanges returned normalized BTC-USDT spot books; geo-blocked=' + (regionBlocked.join(',') || 'none') + '.');
  await testProtectedSpotRouteEndpoint();
}

async function testProtectedSpotRouteEndpoint() {
  const port = 18768, base = 'http://127.0.0.1:' + port;
  const token = 'spot-route-integration-token';
  const child = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), SOURCES: 'none', API_TOKEN: token, RATE_LIMIT_MAX_REQUESTS: '10' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      if (child.exitCode !== null) throw new Error('Spot route server exited: ' + stderr);
      try { const health = await (await fetch(base + '/health')).json(); if (health.ok) { ready = true; break; } } catch {}
      await sleep(250);
    }
    if (!ready) throw new Error('Spot route server did not start: ' + stderr);
    const response = await fetch(base + '/spot-routes?exchange=okx&startAsset=USDT&amount=1000&feePct=0.1&minProfit=0', {
      headers: { Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error('Protected /spot-routes failed: HTTP ' + response.status + ' ' + JSON.stringify(data));
    if (!Array.isArray(data.books) || data.books.length !== 3 || !Array.isArray(data.routes) || !Number.isFinite(data.snapshotSkewMs) || data.snapshotSkewMs > 3000) {
      throw new Error('Spot route endpoint returned an incomplete response');
    }
    console.log(JSON.stringify({ test: 'spot-route-endpoint', exchange: data.exchange, books: data.books.length, routes: data.routes.length }));
  } finally {
    child.kill('SIGTERM');
  }
}


main().catch(error => {
  console.error('SPOT INTEGRATION FAIL:', error.message);
  process.exitCode = 1;
});
