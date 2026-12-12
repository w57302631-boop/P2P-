// P2P Monitor — сервер данных. Node.js 18+, без npm-зависимостей.
// GET /offers?token=USDT&fiat=EUR; GET /health
'use strict';
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { fetchSpotBook, SUPPORTED_SPOT_EXCHANGES } = require('./spot-adapters');
const { findCycles } = require('./crypto-route-engine');
const PORT = Number(process.env.PORT || 8080);
const SOURCES = (process.env.SOURCES || 'bybit,okx,htx').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const TTL = Math.max(0, Number(process.env.CACHE_TTL_MS || 15000));
const TIMEOUT = Math.max(1000, Number(process.env.REQUEST_TIMEOUT_MS || 10000));
const cache = new Map();
const pending = new Map();
const MAX_CACHE_ENTRIES = 100;
const MAX_ACTIVE_MARKET_QUERIES = 4;
const RATE_LIMIT_WINDOW_MS = Math.max(1000, Number(process.env.RATE_LIMIT_WINDOW_MS || 60000));
const RATE_LIMIT_MAX_REQUESTS = Math.max(1, Number(process.env.RATE_LIMIT_MAX_REQUESTS || 30));
const API_TOKEN = process.env.API_TOKEN || '';
const CORS_ORIGINS = new Set((process.env.CORS_ORIGINS || 'https://appassets.androidplatform.net,http://localhost:8080,http://127.0.0.1:8080').split(',').map(x => x.trim()).filter(Boolean));
const requestCounts = new Map();
let rateLimitChecks = 0;
const UA = 'Mozilla/5.0 (compatible; P2PMonitor/1.1)';

const norm = m => {
  const u = String(m || '').normalize('NFKC').toUpperCase().trim();
  const compact = u.replace(/[\s._-]+/g, '');
  // Only collapse well-known generic labels. Do not equate different banks,
  // UK Faster Payments and Russian SBP, or SEPA variants without proof.
  if (['BANK', 'BANKTRANSFER', 'LOCALBANKTRANSFER'].includes(compact)) return 'BANK';
  if (['SEPA', 'SEPA_TRANSFER'].includes(u)) return 'SEPA';
  if (['SBP', 'СБП', 'СИСТЕМАБЫСТРЫХПЛАТЕЖЕЙ'].includes(compact) || (compact.startsWith('SBP') && compact.includes('FASTBANKTRANSFER'))) return 'SBP';
  return u;
};
async function request(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const r = await fetch(url, { ...options, signal: controller.signal, headers: { 'User-Agent': UA, ...(options.headers || {}) } });
    const body = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${body.slice(0,180)}`);
    let data; try { data = JSON.parse(body); } catch { throw new Error('Биржа вернула некорректный JSON'); }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Тайм-аут запроса (${TIMEOUT} мс)`);
    throw e;
  } finally { clearTimeout(timer); }
}
function validOffers(items, source) {
  if (!Array.isArray(items)) throw new Error('Неожиданный формат ответа биржи');
  return items.map(o => ({
    id: String(o.id || ''), side: Number(o.side), price: Number(o.price), qty: Number(o.qty),
    min: Number(o.min || 0), max: Number(o.max || 0),
    pay: [...new Set((Array.isArray(o.pay) ? o.pay : []).map(norm).filter(Boolean))],
    name: String(o.name || source), rate: Number(o.rate || 0), orders: Number(o.orders || 0), source
  })).filter(o => o.id && (o.side === 0 || o.side === 1) && Number.isFinite(o.price) && o.price > 0 && Number.isFinite(o.qty) && o.qty > 0 && Number.isFinite(o.min) && o.min >= 0 && Number.isFinite(o.max) && o.max > 0 && o.max >= o.min);
}
async function okx(token, fiat, side) {
  const q = new URLSearchParams({ quoteCurrency: fiat.toLowerCase(), baseCurrency: token.toLowerCase(), side, paymentMethod: 'all', userType: 'all', receivingAds: 'false' });
  const j = await request('https://www.okx.com/v3/c2c/tradingOrders/books?' + q);
  if (!j.data || !Array.isArray(j.data[side])) throw new Error('OKX: изменился формат ответа');
  return j.data[side].map(x => ({ id:'OKX-'+x.id, side:side==='sell'?1:0, price:+x.price, qty:+x.availableAmount, min:+x.quoteMinAmountPerOrder, max:+x.quoteMaxAmountPerOrder, pay:(x.paymentMethods||[]).map(norm), name:'OKX · '+x.nickName, rate:Math.round((+x.completedRate||0)*100), orders:+x.completedOrderQuantity||0 }));
}
let BYBIT_PAYMENT_MAP={};
try { BYBIT_PAYMENT_MAP=JSON.parse(process.env.BYBIT_PAYMENT_MAP||'{}'); } catch { console.warn('BYBIT_PAYMENT_MAP: неверный JSON; ID способов оплаты Bybit останутся отдельными'); }
function bybitPayment(payment) {
  if (payment && typeof payment === 'object') {
    const label = payment.paymentConfig?.paymentName || payment.paymentConfigVo?.paymentName || payment.paymentName || payment.name;
    if (typeof label === 'string' && label.trim()) return norm(label);
    const id = payment.paymentType ?? payment.id;
    const key = String(id ?? 'unknown');
    return Object.prototype.hasOwnProperty.call(BYBIT_PAYMENT_MAP,key) ? norm(BYBIT_PAYMENT_MAP[key]) : 'BYBIT:'+key;
  }
  const key = String(payment);
  return Object.prototype.hasOwnProperty.call(BYBIT_PAYMENT_MAP,key) ? norm(BYBIT_PAYMENT_MAP[key]) : 'BYBIT:'+key;
}
async function bybit(token, fiat, side) {
  const j = await request('https://api2.bybit.com/fiat/otc/item/online', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({userId:'',tokenId:token,currencyId:fiat,payment:[],side,size:'20',page:'1',amount:'',authMaker:false,canTrade:false}) });
  if (!j.result || !Array.isArray(j.result.items)) throw new Error('Bybit: изменился формат ответа');
  return j.result.items.map(x => ({ id:'BB-'+x.id, side:side==='1'?1:0, price:+x.price, qty:+x.lastQuantity, min:+x.minAmount, max:+x.maxAmount, pay:((Array.isArray(x.paymentTerms)&&x.paymentTerms.length)?x.paymentTerms:(x.payments||[])).map(bybitPayment), name:'Bybit · '+x.nickName, rate:+x.recentExecuteRate||0, orders:+x.recentOrderNum||0 }));
}
async function mexc(token, fiat, side) {
  const key=process.env.MEXC_API_KEY, secret=process.env.MEXC_API_SECRET;
  if (!key || !secret) throw new Error('MEXC пропущена: не заданы серверные ключи чтения');
  const q=new URLSearchParams({fiatUnit:fiat,coinId:token,side,page:'1',allowTrade:'false',timestamp:Date.now()});
  q.append('signature',crypto.createHmac('sha256',secret).update(q.toString()).digest('hex'));
  const j=await request('https://api.mexc.com/api/v3/fiat/market/ads/pagination?'+q,{headers:{'X-MEXC-APIKEY':key}});
  if (j.code !== 0 || !Array.isArray(j.data)) throw new Error('MEXC: '+(j.msg||'неожиданный ответ'));
  return j.data.map(x=>({id:'MEXC-'+x.advNo,side:side==='SELL'?1:0,price:+x.price,qty:+x.availableQuantity,min:+x.minSingleTransAmount,max:+x.maxSingleTransAmount,pay:String(x.payMethod||'').split(',').filter(Boolean).map(p=>'MEXC-'+p),name:'MEXC · '+(x.merchant&&x.merchant.nickName),rate:Math.round((+(x.merchantStatistics&&x.merchantStatistics.completeRate)||0)*100),orders:+(x.merchantStatistics&&x.merchantStatistics.doneLastMonthCount)||0}));
}
const HTX_COIN={BTC:1,USDT:2,ETH:3};
let HTX_FIAT={RUB:11};
try { HTX_FIAT={...HTX_FIAT,...JSON.parse(process.env.HTX_FIAT_IDS||'{}')}; } catch { console.warn('HTX_FIAT_IDS: неверный JSON; используются только RUB'); }
function htxPayment(payment) {
  if (typeof payment === 'string' || typeof payment === 'number') {
    const value = String(payment).trim();
    if (!value) return '';
    return /^\d+$/.test(value) ? 'HTX:' + value : norm(value);
  }
  if (!payment || typeof payment !== 'object') return '';
  const label = payment.name || payment.paymentName || payment.payMethodName;
  if (typeof label === 'string' && label.trim()) return norm(label);
  const id = payment.payMethodId ?? payment.paymentType ?? payment.id;
  return id == null ? '' : 'HTX:' + String(id);
}
async function htx(token,fiat,tradeType) {
  if (!HTX_COIN[token]) throw new Error(`HTX: актив ${token} не настроен`);
  if (!HTX_FIAT[fiat]) throw new Error(`HTX: фиат ${fiat} не настроен. Укажи его ID в HTX_FIAT_IDS или отключи HTX через SOURCES`);
  const q=new URLSearchParams({coinId:HTX_COIN[token],currency:HTX_FIAT[fiat],tradeType,currPage:1,payMethod:0,acceptOrder:0,blockType:'general',online:1,range:0,onlyTradable:'false',isFollowed:'false'});
  const j=await request('https://www.htx.com/-/x/otc/v1/data/trade-market?'+q);
  if (!Array.isArray(j.data)) throw new Error('HTX: изменился формат ответа');
  return j.data.map(x=>({id:'HTX-'+x.id,side:tradeType==='sell'?1:0,price:+x.price,qty:+x.tradeCount,min:+x.minTradeLimit,max:+x.maxTradeLimit,pay:(x.payMethods||[]).map(htxPayment).filter(Boolean),name:'HTX · '+x.userName,rate:Math.round(+x.orderCompleteRate||0),orders:+x.tradeMonthTimes||0}));
}
const adapters={
  bybit:async(t,f)=>[...(await bybit(t,f,'1')),...(await bybit(t,f,'0'))],
  okx:async(t,f)=>[...(await okx(t,f,'sell')),...(await okx(t,f,'buy'))],
  mexc:async(t,f)=>[...(await mexc(t,f,'SELL')),...(await mexc(t,f,'BUY'))],
  htx:async(t,f)=>[...(await htx(t,f,'sell')),...(await htx(t,f,'buy'))]
};
async function offers(token,fiat) {
  const key=token+':'+fiat;
  if (pending.has(key)) return {...await pending.get(key),coalesced:true};
  const task=loadOffers(token,fiat);
  pending.set(key,task);
  try { return await task; }
  finally { if (pending.get(key)===task) pending.delete(key); }
}
async function loadOffers(token,fiat) {
  const key=token+':'+fiat, hit=cache.get(key);
  if (hit && Date.now()-hit.time<TTL) return {...hit.value,cached:true};
  const names=SOURCES.filter(s=>adapters[s]);
  const results=await Promise.all(names.map(async source=>{
    try { const raw=await adapters[source](token,fiat); const list=validOffers(raw,source); return {source,ok:true,count:list.length,list}; }
    catch(e) { return {source,ok:false,count:0,list:[],error:String(e.message||e)}; }
  }));
  const list=results.flatMap(x=>x.list);
  const ok=results.filter(x=>x.ok).length;
  const value={ok:ok>0,offers:list,sources:results.map(({source,ok,count,error})=>({source,ok,count,...(error?{error}: {})})),generatedAt:new Date().toISOString(),cached:false};
  if (ok>0) {
    for (const [cacheKey, entry] of cache) if (Date.now()-entry.time >= TTL) cache.delete(cacheKey);
    if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key,{time:Date.now(),value});
  }
  return value;
}
function send(res,status,obj){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(obj));}
function consumeRateLimit(req){
  const now=Date.now(),key=req.socket.remoteAddress||'unknown';
  let entry=requestCounts.get(key);
  if(!entry||now-entry.windowStart>=RATE_LIMIT_WINDOW_MS){entry={windowStart:now,count:0};requestCounts.set(key,entry);}
  if(entry.count>=RATE_LIMIT_MAX_REQUESTS)return{allowed:false,retryAfter:Math.max(1,Math.ceil((entry.windowStart+RATE_LIMIT_WINDOW_MS-now)/1000))};
  entry.count++;
  rateLimitChecks++;
  if(rateLimitChecks%100===0){for(const [ip,value] of requestCounts)if(now-value.windowStart>=RATE_LIMIT_WINDOW_MS)requestCounts.delete(ip);}
  if(requestCounts.size>10000){for(const [ip,value] of requestCounts)if(now-value.windowStart>=RATE_LIMIT_WINDOW_MS)requestCounts.delete(ip);while(requestCounts.size>10000)requestCounts.delete(requestCounts.keys().next().value);}
  return{allowed:true};
}
const server=http.createServer(async(req,res)=>{
  const origin=req.headers.origin;
  if(origin&&!CORS_ORIGINS.has(origin))return send(res,403,{ok:false,error:'origin_not_allowed'});
  if(origin){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','GET, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');}
  const u=new URL(req.url,'http://localhost');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
  if(req.method!=='GET') return send(res,405,{ok:false,error:'method_not_allowed'});
  if(u.pathname==='/'||u.pathname==='/index.html') return fs.readFile(path.join(__dirname,'index.html'),(e,d)=>{if(e)return send(res,500,{ok:false,error:'index.html not found'});res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});res.end(d);});
  if(u.pathname==='/health') return send(res,200,{ok:true,service:'p2p-monitor',sources:SOURCES,spotExchanges:SUPPORTED_SPOT_EXCHANGES,uptime:Math.round(process.uptime())});
  const isOffers=u.pathname==='/offers',isSpotBooks=u.pathname==='/spot-books',isSpotRoutes=u.pathname==='/spot-routes';
  if(!isOffers&&!isSpotBooks&&!isSpotRoutes) return send(res,404,{ok:false,error:'not_found'});
  if(API_TOKEN){
    const supplied=Buffer.from(String(req.headers.authorization||''));
    const expected=Buffer.from('Bearer '+API_TOKEN);
    if(supplied.length!==expected.length||!crypto.timingSafeEqual(supplied,expected))return send(res,401,{ok:false,error:'unauthorized'});
  }
  const limit=consumeRateLimit(req);
  if(!limit.allowed){res.setHeader('Retry-After',String(limit.retryAfter));return send(res,429,{ok:false,error:'rate_limit_exceeded',retryAfter:limit.retryAfter});}
  if(isSpotRoutes){
    const exchange=(u.searchParams.get('exchange')||'').toLowerCase();
    const startAsset=(u.searchParams.get('startAsset')||'').toUpperCase();
    const amountRaw=u.searchParams.get('amount')||'';
    const feeRaw=u.searchParams.get('feePct')||'',minProfitRaw=u.searchParams.get('minProfit')??'0';
    const amount=Number(amountRaw),feePct=Number(feeRaw),minProfit=Number(minProfitRaw);
    if(!SUPPORTED_SPOT_EXCHANGES.includes(exchange))return send(res,400,{ok:false,error:'unsupported_spot_exchange',supported:SUPPORTED_SPOT_EXCHANGES});
    if(!['USDT','BTC','ETH'].includes(startAsset)||!amountRaw||!Number.isFinite(amount)||amount<=0||!feeRaw||!Number.isFinite(feePct)||feePct<0||feePct>10||!Number.isFinite(minProfit)||minProfit<0)return send(res,400,{ok:false,error:'invalid_spot_route_parameters'});
    const symbols=['BTC-USDT','ETH-BTC','ETH-USDT'];
    const results=await Promise.all(symbols.map(async symbol=>{
      const [base,quote]=symbol.split('-');
      try{return{symbol,ok:true,book:await fetchSpotBook(exchange,base,quote)};}
      catch(error){return{symbol,ok:false,error:String(error.message||error)};}
    }));
    const books=results.filter(x=>x.ok).map(x=>x.book);
    const errors=results.filter(x=>!x.ok).map(({symbol,error})=>({symbol,error}));
    if(errors.length)return send(res,503,{ok:false,error:'spot_market_data_incomplete',exchange,books:books.map(b=>({symbol:b.symbol,timestamp:b.timestamp})),errors});
    const timestamps=books.map(b=>b.timestamp),snapshotSkewMs=Math.max(...timestamps)-Math.min(...timestamps);
    if(snapshotSkewMs>3000)return send(res,503,{ok:false,error:'spot_snapshots_out_of_sync',snapshotSkewMs,errors:[]});
    const now=Date.now();
    const routes=findCycles({books,startAsset,inputAmount:amount,feeRates:{[exchange]:feePct/100},maxHops:3,minProfit,maxBookAgeMs:10000,now});
    return send(res,200,{ok:true,exchange,startAsset,inputAmount:amount,feePct,minProfit,snapshotSkewMs,books:books.map(b=>({symbol:b.symbol,timestamp:b.timestamp,timestampSource:b.timestampSource||'exchange',bid:b.bids[0][0],ask:b.asks[0][0]})),routes,generatedAt:new Date(now).toISOString()});
  }
  if(isSpotBooks){
    const exchange=(u.searchParams.get('exchange')||'').toLowerCase();
    const rawSymbols=u.searchParams.get('symbols')||'';
    const symbols=rawSymbols.split(',').map(x=>x.trim().toUpperCase()).filter(Boolean);
    if(!SUPPORTED_SPOT_EXCHANGES.includes(exchange))return send(res,400,{ok:false,error:'unsupported_spot_exchange',supported:SUPPORTED_SPOT_EXCHANGES});
    if(!symbols.length||symbols.length>8||symbols.some(x=>!/^[A-Z0-9]{2,12}-[A-Z0-9]{2,12}$/.test(x)||x.split('-')[0]===x.split('-')[1])||new Set(symbols).size!==symbols.length)return send(res,400,{ok:false,error:'invalid_spot_symbols',maxSymbols:8});
    const results=await Promise.all(symbols.map(async symbol=>{
      const [base,quote]=symbol.split('-');
      try{return{symbol,ok:true,book:await fetchSpotBook(exchange,base,quote)};}
      catch(error){return{symbol,ok:false,error:String(error.message||error)};}
    }));
    const books=results.filter(x=>x.ok).map(x=>x.book);
    const errors=results.filter(x=>!x.ok).map(({symbol,error})=>({symbol,error}));
    const data={ok:books.length>0,exchange,books,errors,generatedAt:new Date().toISOString()};
    return send(res,data.ok?200:503,data);
  }
  const token=(u.searchParams.get('token')||'USDT').toUpperCase(),fiat=(u.searchParams.get('fiat')||'EUR').toUpperCase();
  if(!/^[A-Z0-9]{2,12}$/.test(token)||!/^[A-Z]{3}$/.test(fiat))return send(res,400,{ok:false,error:'invalid_parameters'});
  const marketKey=token+':'+fiat;
  if(!pending.has(marketKey)&&pending.size>=MAX_ACTIVE_MARKET_QUERIES)return send(res,429,{ok:false,error:'too_many_market_queries',message:'Сервер занят обработкой других запросов. Повтори попытку через несколько секунд.'});
  try { const data=await offers(token,fiat); return send(res,data.ok?200:503,data); }
  catch(e){return send(res,502,{ok:false,error:String(e.message||e),offers:[],sources:[]});}
});
if(!API_TOKEN)console.warn('WARNING: API_TOKEN is unset; /offers, /spot-books and /spot-routes are not authenticated.');
server.listen(PORT,()=>console.log(`P2P Monitor listening on ${PORT}; sources=${SOURCES.join(',')}`));
