'use strict';

const DEPTH = 50;
const TIMEOUT_MS = 8000;
const SUPPORTED_SPOT_EXCHANGES = ['bybit', 'okx', 'htx', 'mexc'];
const BYBIT_SPOT_API_BASE = String(process.env.BYBIT_SPOT_API_BASE || 'https://api.bybit.eu').replace(/\\/+$/, '');

async function requestJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; P2PMonitorSpot/1.0)',
        'Accept': 'application/json'
      }
    });
    const body = await response.text();
    if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + body.slice(0, 120));
    try { return JSON.parse(body); }
    catch { throw new Error('Биржа вернула некорректный JSON'); }
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Тайм-аут spot-стакана (' + TIMEOUT_MS + ' мс)');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeLevels(levels, descending) {
  if (!Array.isArray(levels)) return [];
  return levels.map(level => {
    if (!Array.isArray(level) || level.length < 2) return null;
    const price = Number(level[0]), quantity = Number(level[1]);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) return null;
    return [price, quantity];
  }).filter(Boolean).sort((a, b) => descending ? b[0] - a[0] : a[0] - b[0]);
}

function normalizeSpotBook({ exchange, base, quote, bids, asks, timestamp, timestampSource, updateId }) {
  const normalizedBids = normalizeLevels(bids, true);
  const normalizedAsks = normalizeLevels(asks, false);
  const ts = Number(timestamp);
  if (!normalizedBids.length || !normalizedAsks.length) throw new Error('В стакане отсутствуют bids или asks');
  if (!Number.isFinite(ts) || ts <= 0) throw new Error('В стакане отсутствует корректная временная метка');
  if (normalizedBids[0][0] >= normalizedAsks[0][0]) throw new Error('Пересечённый стакан отклонён как ненадёжный снимок');
  return {
    id: exchange + ':' + base + '-' + quote,
    exchange,
    base,
    quote,
    symbol: base + '-' + quote,
    bids: normalizedBids,
    asks: normalizedAsks,
    timestamp: ts,
    timestampSource: timestampSource || 'exchange',
    updateId: updateId == null ? null : String(updateId)
  };
}

async function fetchSpotBook(exchangeInput, baseInput, quoteInput) {
  const exchange = String(exchangeInput || '').trim().toLowerCase();
  const base = String(baseInput || '').trim().toUpperCase();
  const quote = String(quoteInput || '').trim().toUpperCase();
  if (!SUPPORTED_SPOT_EXCHANGES.includes(exchange)) throw new Error('Неподдерживаемая spot-биржа');
  if (!/^[A-Z0-9]{2,12}$/.test(base) || !/^[A-Z0-9]{2,12}$/.test(quote) || base === quote) {
    throw new Error('Некорректная торговая пара');
  }

  if (exchange === 'bybit') {
    const params = new URLSearchParams({ category: 'spot', symbol: base + quote, limit: String(DEPTH) });
    const json = await requestJson(BYBIT_SPOT_API_BASE + '/v5/market/orderbook?' + params);
    if (json.retCode !== 0 || !json.result) throw new Error('Bybit: ' + (json.retMsg || 'неожиданный ответ'));
    return normalizeSpotBook({
      exchange, base, quote, bids: json.result.b, asks: json.result.a,
      timestamp: json.result.ts || json.time, updateId: json.result.u
    });
  }

  if (exchange === 'okx') {
    const params = new URLSearchParams({ instId: base + '-' + quote, sz: String(DEPTH) });
    const json = await requestJson('https://www.okx.com/api/v5/market/books?' + params);
    if (json.code !== '0' || !Array.isArray(json.data) || !json.data[0]) throw new Error('OKX: ' + (json.msg || 'неожиданный ответ'));
    const row = json.data[0];
    return normalizeSpotBook({
      exchange, base, quote, bids: row.bids, asks: row.asks,
      timestamp: row.ts, updateId: row.seqId
    });
  }

  if (exchange === 'htx') {
    const params = new URLSearchParams({ symbol: (base + quote).toLowerCase(), type: 'step0' });
    const json = await requestJson('https://api.huobi.pro/market/depth?' + params);
    if (json.status !== 'ok' || !json.tick) throw new Error('HTX: ' + (json['err-msg'] || 'неожиданный ответ'));
    return normalizeSpotBook({
      exchange, base, quote, bids: json.tick.bids, asks: json.tick.asks,
      timestamp: json.tick.ts || json.ts, updateId: json.tick.version
    });
  }

  const params = new URLSearchParams({ symbol: base + quote, limit: String(DEPTH) });
  const json = await requestJson('https://api.mexc.com/api/v3/depth?' + params);
  if (!Array.isArray(json.bids) || !Array.isArray(json.asks)) throw new Error('MEXC: неожиданный формат стакана');
  return normalizeSpotBook({
    exchange, base, quote, bids: json.bids, asks: json.asks,
    timestamp: Date.now(), timestampSource: 'received', updateId: json.lastUpdateId
  });
}

module.exports = { SUPPORTED_SPOT_EXCHANGES, normalizeSpotBook, fetchSpotBook };
