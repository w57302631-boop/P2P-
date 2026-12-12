'use strict';
const assert = require('node:assert/strict');
const { normalizeSpotBook, SUPPORTED_SPOT_EXCHANGES } = require('../spot-adapters');

assert.deepEqual(SUPPORTED_SPOT_EXCHANGES, ['bybit', 'okx', 'htx', 'mexc']);
const normalized = normalizeSpotBook({
  exchange: 'bybit', base: 'BTC', quote: 'USDT',
  bids: [['99', '1'], ['100', '2'], ['bad', '3']],
  asks: [['102', '1'], ['101', '2']],
  timestamp: Date.now()
});
assert.deepEqual(normalized.bids, [[100, 2], [99, 1]], 'bids must be numeric and sorted descending');
assert.deepEqual(normalized.asks, [[101, 2], [102, 1]], 'asks must be numeric and sorted ascending');
assert.equal(normalized.symbol, 'BTC-USDT');
assert.throws(() => normalizeSpotBook({
  exchange: 'bybit', base: 'BTC', quote: 'USDT',
  bids: [[101, 1]], asks: [[100, 1]], timestamp: Date.now()
}), /Пересечённый стакан/, 'crossed books must be rejected');
assert.throws(() => normalizeSpotBook({
  exchange: 'bybit', base: 'BTC', quote: 'USDT',
  bids: [], asks: [[102, 1]], timestamp: Date.now()
}), /отсутствуют bids или asks/);
console.log('SPOT ADAPTER UNIT PASS: normalization, sorting, timestamps and crossed-book rejection.');
