'use strict';
// Read-only spot market integration checks. No account keys or trading actions.
const { fetchSpotBook, SUPPORTED_SPOT_EXCHANGES } = require('../spot-adapters');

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
      if (/HTTP 403:[\\s\\S]*block access from your country/i.test(error.message)) {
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
}

main().catch(error => {
  console.error('SPOT INTEGRATION FAIL:', error.message);
  process.exitCode = 1;
});
