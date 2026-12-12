'use strict';
const assert = require('node:assert/strict');
const { convertAtBook, findCycles } = require('../crypto-route-engine');

const now = Date.now();
const book = (exchange, base, quote, bids, asks, id) => ({
  id: id || exchange + ':' + base + '-' + quote,
  exchange, base, quote, bids, asks, timestamp: now
});

const btcUsdt = book('bybit', 'BTC', 'USDT', [[99, 5], [98, 20]], [[100, 5], [101, 20]]);
const buy = convertAtBook(btcUsdt, 'USDT', 'BTC', 600, 0.001);
assert.equal(buy.complete, true, 'quote-to-base conversion should consume all quote input');
assert.ok(buy.outputAmount > 0 && buy.outputAmount < buy.grossOutput, 'fee must reduce received base asset');
assert.equal(buy.levelsUsed, 2, 'buy execution must walk multiple ask levels');
assert.ok(Math.abs(buy.inputUsed - 600) < 1e-8, 'buy execution must use the full quote amount');

const sell = convertAtBook(btcUsdt, 'BTC', 'USDT', 6, 0.001);
assert.equal(sell.complete, true, 'base-to-quote conversion should consume all base input');
assert.ok(Math.abs(sell.grossOutput - 593) < 1e-8, 'sell execution must walk bid depth');
assert.ok(sell.outputAmount < sell.grossOutput, 'sell fee must reduce quote proceeds');

const crossed = book('bybit', 'BTC', 'USDT', [[101, 1]], [[100, 1]]);
assert.equal(convertAtBook(crossed, 'USDT', 'BTC', 100, 0), null, 'crossed books must be rejected');

const shallow = book('bybit', 'BTC', 'USDT', [[99, 1]], [[100, 1]]);
const partial = convertAtBook(shallow, 'USDT', 'BTC', 500, 0);
assert.equal(partial.complete, false, 'insufficient order-book depth must not be treated as a full fill');
assert.ok(partial.unfilledInput > 0, 'partial fill must expose the unfilled input');

const triangleBooks = [
  book('bybit', 'BTC', 'USDT', [[99, 100]], [[100, 100]]),
  book('bybit', 'ETH', 'BTC', [[0.049, 10000]], [[0.05, 10000]]),
  book('bybit', 'ETH', 'USDT', [[5.2, 10000]], [[5.25, 10000]])
];
const cycles = findCycles({
  books: triangleBooks,
  startAsset: 'USDT',
  inputAmount: 1000,
  feeRates: { bybit: 0.001 },
  maxHops: 3,
  now,
  maxBookAgeMs: 1000
});
assert.equal(cycles.length, 1, 'one valid triangle cycle should be found');
assert.equal(cycles[0].legs.length, 3, 'triangle route must have three conversions');
assert.equal(cycles[0].legs[0].from, 'USDT');
assert.equal(cycles[0].legs[2].to, 'USDT');
assert.ok(cycles[0].profit > 0, 'synthetic profitable triangle should remain profitable after fees');

assert.deepEqual(findCycles({
  books: triangleBooks, startAsset: 'USDT', inputAmount: 1000,
  feeRates: {}, maxHops: 3, now, maxBookAgeMs: 1000
}), [], 'missing exchange fee must not silently default to zero');

const staleBooks = triangleBooks.map(x => ({ ...x, timestamp: now - 10000 }));
assert.deepEqual(findCycles({
  books: staleBooks, startAsset: 'USDT', inputAmount: 1000,
  feeRates: { bybit: 0.001 }, maxHops: 3, now, maxBookAgeMs: 1000
}), [], 'stale books must be excluded');

const mixedVenue = triangleBooks.concat([
  book('okx', 'BTC', 'USDT', [[99, 100]], [[100, 100]]),
  book('okx', 'ETH', 'BTC', [[0.049, 10000]], [[0.05, 10000]])
]);
const venueCycles = findCycles({
  books: mixedVenue, startAsset: 'USDT', inputAmount: 1000,
  feeRates: { bybit: 0.001, okx: 0.001 }, maxHops: 3, now, maxBookAgeMs: 1000
});
assert.ok(venueCycles.every(x => x.legs.every(leg => leg.exchange === x.exchange)), 'route must never mix exchanges without an explicit transfer edge');

assert.throws(() => convertAtBook(btcUsdt, 'USDT', 'BTC', 1, -0.1), /feeRate/);
assert.throws(() => findCycles({ startAsset: 'USDT', inputAmount: 0 }), /inputAmount/);
console.log('CRYPTO ROUTE ENGINE PASS: depth walking, fee haircut, incomplete fills, freshness, explicit fees and same-exchange cycles.');
