'use strict';

const EPSILON = 1e-10;

function normalizeLevels(levels, descending) {
  if (!Array.isArray(levels)) return [];
  return levels.map(level => {
    if (!Array.isArray(level) || level.length < 2) return null;
    const price = Number(level[0]), quantity = Number(level[1]);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) return null;
    return [price, quantity];
  }).filter(Boolean).sort((a, b) => descending ? b[0] - a[0] : a[0] - b[0]);
}

function normalizeBook(book) {
  if (!book || typeof book !== 'object') return null;
  const exchange = String(book.exchange || '').trim().toLowerCase();
  const base = String(book.base || '').trim().toUpperCase();
  const quote = String(book.quote || '').trim().toUpperCase();
  const timestamp = Number(book.timestamp);
  if (!exchange || !base || !quote || base === quote || !Number.isFinite(timestamp)) return null;
  const bids = normalizeLevels(book.bids, true);
  const asks = normalizeLevels(book.asks, false);
  if (!bids.length || !asks.length || bids[0][0] >= asks[0][0]) return null;
  return { ...book, id: String(book.id || exchange + ':' + base + '-' + quote), exchange, base, quote, timestamp, bids, asks };
}

/**
 * Execute one conversion against one order-book snapshot.
 * For quote -> base, consume asks. For base -> quote, consume bids.
 * The taker fee is conservatively deducted from the output asset.
 */
function convertAtBook(bookInput, fromAsset, toAsset, inputAmount, feeRate = 0) {
  const book = normalizeBook(bookInput);
  const from = String(fromAsset || '').toUpperCase();
  const to = String(toAsset || '').toUpperCase();
  if (!book || !Number.isFinite(inputAmount) || inputAmount <= 0) return null;
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1) throw new Error('feeRate must be between 0 and 1');
  const buyBase = from === book.quote && to === book.base;
  const sellBase = from === book.base && to === book.quote;
  if (!buyBase && !sellBase) return null;

  let remaining = inputAmount, grossOutput = 0, levelsUsed = 0;
  const levels = buyBase ? book.asks : book.bids;
  for (const [price, quantity] of levels) {
    if (buyBase) {
      const spend = Math.min(remaining, price * quantity);
      if (spend <= 0) continue;
      grossOutput += spend / price;
      remaining -= spend;
    } else {
      const sold = Math.min(remaining, quantity);
      if (sold <= 0) continue;
      grossOutput += sold * price;
      remaining -= sold;
    }
    levelsUsed++;
    if (remaining <= Math.max(EPSILON, inputAmount * EPSILON)) {
      remaining = 0;
      break;
    }
  }

  const complete = remaining === 0;
  const feeAmount = grossOutput * feeRate;
  const outputAmount = grossOutput - feeAmount;
  return {
    complete,
    exchange: book.exchange,
    market: book.base + '-' + book.quote,
    from,
    to,
    inputAmount,
    inputUsed: inputAmount - remaining,
    unfilledInput: remaining,
    grossOutput,
    feeAmount,
    feeRate,
    outputAmount,
    vwap: buyBase ? (grossOutput > 0 ? inputAmount - remaining === 0 ? inputAmount / grossOutput : (inputAmount - remaining) / grossOutput : 0) : (inputAmount - remaining > 0 ? grossOutput / (inputAmount - remaining) : 0),
    levelsUsed,
    timestamp: book.timestamp
  };
}

/**
 * Find same-exchange triangular/multi-leg cycles that return to startAsset.
 * A fee rate must be explicitly supplied for each exchange; no fee is assumed.
 * Cross-exchange transfers are intentionally not modeled in this first version.
 */
function findCycles(options = {}) {
  const {
    books = [], startAsset, inputAmount, feeRates = {},
    maxHops = 3, minProfit = 0, maxBookAgeMs = 5000,
    now = Date.now(), maxResults = 50
  } = options;
  const start = String(startAsset || '').trim().toUpperCase();
  if (!start) throw new Error('startAsset is required');
  if (!Number.isFinite(inputAmount) || inputAmount <= 0) throw new Error('inputAmount must be greater than zero');
  if (!Number.isFinite(minProfit) || minProfit < 0) throw new Error('minProfit must be non-negative');
  if (!Number.isFinite(maxBookAgeMs) || maxBookAgeMs < 0) throw new Error('maxBookAgeMs must be non-negative');
  if (!Number.isFinite(now)) throw new Error('now must be a timestamp');

  const hops = Math.max(2, Math.min(4, Math.floor(Number(maxHops) || 3)));
  const limit = Math.max(1, Math.min(500, Math.floor(Number(maxResults) || 50)));
  const freshBooks = (Array.isArray(books) ? books : []).map(normalizeBook).filter(book =>
    book && book.timestamp <= now + 1000 && now - book.timestamp <= maxBookAgeMs
  );
  const cycles = [];

  for (const firstBook of freshBooks) {
    const exchange = firstBook.exchange;
    const feeRate = feeRates[exchange];
    if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1) continue;

    function walk(asset, amount, legs, visitedAssets, usedBooks) {
      if (legs.length >= hops) return;
      for (const book of freshBooks) {
        if (book.exchange !== exchange || usedBooks.has(book.id)) continue;
        let nextAsset = null;
        if (asset === book.quote) nextAsset = book.base;
        else if (asset === book.base) nextAsset = book.quote;
        if (!nextAsset) continue;
        if (nextAsset !== start && visitedAssets.has(nextAsset)) continue;

        const execution = convertAtBook(book, asset, nextAsset, amount, feeRate);
        if (!execution || !execution.complete || !(execution.outputAmount > 0)) continue;
        const leg = {
          exchange, market: execution.market, from: asset, to: nextAsset,
          inputAmount: amount, outputAmount: execution.outputAmount,
          grossOutput: execution.grossOutput, feeAmount: execution.feeAmount,
          feeRate, vwap: execution.vwap, levelsUsed: execution.levelsUsed,
          timestamp: execution.timestamp
        };
        const nextLegs = legs.concat(leg);
        const nextUsed = new Set(usedBooks); nextUsed.add(book.id);

        if (nextAsset === start && nextLegs.length >= 2) {
          const output = execution.outputAmount;
          const profit = output - inputAmount;
          if (profit >= minProfit) cycles.push({
            exchange, startAsset: start, inputAmount, outputAmount: output,
            profit, profitPct: profit / inputAmount * 100, legs: nextLegs
          });
        } else if (nextAsset !== start) {
          const nextVisited = new Set(visitedAssets); nextVisited.add(nextAsset);
          walk(nextAsset, execution.outputAmount, nextLegs, nextVisited, nextUsed);
        }
      }
    }

    walk(start, inputAmount, [], new Set([start]), new Set());
  }

  const unique = new Map();
  for (const cycle of cycles) {
    const key = cycle.exchange + '|' + cycle.legs.map(leg => leg.market + ':' + leg.from + '>' + leg.to).join('|');
    if (!unique.has(key) || unique.get(key).profit < cycle.profit) unique.set(key, cycle);
  }
  return [...unique.values()].sort((a, b) => b.profit - a.profit).slice(0, limit);
}

module.exports = { normalizeBook, convertAtBook, findCycles };
