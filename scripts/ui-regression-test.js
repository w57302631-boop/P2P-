'use strict';
const fs = require('fs');
const html = fs.readFileSync('index.html', 'utf8');
const checks = [
  ['source labels', /ПОКУПКА · /.test(html) && /ПРОДАЖА · /.test(html)],
  ['offer identifiers', /ID покупки/.test(html) && /ID продажи/.test(html)],
  ['limits and balances', /Лимит покупки/.test(html) && /Остаток продажи/.test(html)],
  ['counterparty statistics', /Рейтинг \/ исполнение покупки/.test(html)],
  ['net calculation detail', /Чистый результат/.test(html) && /Комиссии в расчёте/.test(html)],
  ['generic bank caution', /BANK — общее обозначение/.test(html)],
  ['stale snapshot warning', /Данные старше минуты/.test(html)],
  ['health diagnostic', /async function checkServer/.test(html) && /healthEndpoint/.test(html)],
  ['external data escaping', /esc\(b\.id\)/.test(html) && /esc\(s\.id\)/.test(html)],
  ['no demo market quotes in production UI', !/const demoOffers=/.test(html) && !/function demoFor\(/.test(html)],
  ['partial source status', /Частичные данные/.test(html)],
  ['single partial-source notification', (html.match(/Часть бирж недоступна/g) || []).length === 1],
  ['Android WebView requires configured backend', /location\.hostname!==\'appassets\.androidplatform\.net\'/.test(html)]
,
  ['custom backend requires HTTPS', html.includes("!/^https:\\/\\//i.test(u)") && html.includes('Адрес должен начинаться с https://')],
  ['optional API token is stored and sent as Bearer', html.includes('id="apiToken"') && html.includes("localStorage.getItem('p2p_api_token')") && html.includes("Authorization:'Bearer '+accessToken")],
  ['spot mode exposes explicit exchange, asset, amount and taker fee', html.includes('id="scanMode"') && html.includes('id="spotExchange"') && html.includes('id="spotStartAsset"') && html.includes('id="spotAmount"') && html.includes('id="spotFee"') && html.includes('id="spotMinProfit"')],
  ['spot mode calls protected route endpoint', html.includes("u.pathname='/spot-routes'") && html.includes("u.pathname='/offers'") && html.includes('async function scanSpot') && html.includes('feePct'))
];
for (const [name, ok] of checks) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name);
  if (!ok) process.exitCode = 1;
}
if (process.exitCode) throw new Error('UI regression checks failed');
console.log('UI REGRESSION PASS');
