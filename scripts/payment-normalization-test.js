'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('server.js','utf8');
const normMatch = source.match(/const norm = m => \{[\s\S]*?\n\};/);
const bybitMatch = source.match(/function bybitPayment\(payment\) \{[\s\S]*?\n\}/);
assert.ok(normMatch && bybitMatch,'payment normalization functions must exist');
function load(map) {
  const context = { BYBIT_PAYMENT_MAP: map };
  vm.runInNewContext(normMatch[0]+'\n'+bybitMatch[0]+'\nthis.api={norm,bybitPayment};',context);
  return context.api;
}
const api = load({});
assert.equal(api.bybitPayment('752'),'BYBIT:752','unknown public Bybit IDs must remain opaque');
assert.equal(api.bybitPayment({paymentType:'65'}),'BYBIT:65','object IDs without labels must remain opaque');
assert.equal(api.bybitPayment({paymentConfig:{paymentName:'Bank Transfer'}}),'BANK','documented payment name must normalize');
assert.equal(api.bybitPayment({paymentName:'SEPA Instant'}),'SEPA INSTANT','specific SEPA variant must remain distinct');
assert.equal(api.norm('FASTER PAYMENTS'),'FASTER PAYMENTS','UK Faster Payments must not become SBP');
assert.equal(api.norm('SBP - FAST BANK TRANSFER'),'SBP','explicit SBP label must normalize');
const mapped = load({'752':'SEPA','__proto__':'SBP'});
assert.equal(mapped.bybitPayment('752'),'SEPA','an explicitly configured ID mapping must apply');
assert.equal(mapped.bybitPayment('__proto__'),'BYBIT:__proto__','prototype-like IDs must not trigger inherited mappings');
console.log('PAYMENT NORMALIZATION PASS: unknown Bybit IDs stay isolated; exact mappings and explicit labels work; payment aliases remain conservative.');
