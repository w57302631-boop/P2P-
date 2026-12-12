'use strict';
// Read-only diagnostics: fetch public P2P ads and report structure/counts only.
// Never logs advertiser names, IDs, payment details, or credentials.
const timeoutMs=12000;
async function get(url, options={}) {
  const c=new AbortController(); const t=setTimeout(()=>c.abort(),timeoutMs);
  try {
    const r=await fetch(url,{...options,signal:c.signal,headers:{'User-Agent':'Mozilla/5.0 (compatible; P2PMonitorDiagnostics/1.0)',Accept:'application/json',...(options.headers||{})}});
    const text=await r.text(); let json;
    try{json=JSON.parse(text)}catch{throw new Error('HTTP '+r.status+'; response is not JSON')}
    if(!r.ok)throw new Error('HTTP '+r.status);
    return json;
  } finally {clearTimeout(t)}
}
function report(name,fn){return fn().then(x=>({exchange:name,ok:true,...x})).catch(e=>({exchange:name,ok:false,error:String(e.message||e)}))}
async function main(){
 const results=await Promise.all([
  report('Bybit legacy public endpoint',async()=>{
   const j=await get('https://api2.bybit.com/fiat/otc/item/online',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:'',tokenId:'USDT',currencyId:'EUR',payment:[],side:'1',size:'5',page:'1',amount:'',authMaker:false,canTrade:false})});
   const items=j?.result?.items;
   if(!Array.isArray(items))throw new Error('Unexpected response shape (result.items missing)');
   return {count:items.length,fields:items[0]?Object.keys(items[0]).filter(k=>['id','price','lastQuantity','minAmount','maxAmount','payments'].includes(k)):[]};
  }),
  report('OKX P2P endpoint',async()=>{
   const q=new URLSearchParams({quoteCurrency:'eur',baseCurrency:'usdt',side:'sell',paymentMethod:'all',userType:'all',receivingAds:'false'});
   const j=await get('https://www.okx.com/v3/c2c/tradingOrders/books?'+q);
   const rows=j?.data?.sell;
   if(!Array.isArray(rows))throw new Error('Unexpected response shape (data.sell missing)');
   return {count:rows.length,fields:rows[0]?Object.keys(rows[0]).filter(k=>['id','price','availableAmount','quoteMinAmountPerOrder','quoteMaxAmountPerOrder','paymentMethods'].includes(k)):[]};
  }),
  report('HTX OTC endpoint (RUB; configured fiat)',async()=>{
   const q=new URLSearchParams({coinId:2,currency:11,tradeType:'sell',currPage:1,payMethod:0,acceptOrder:0,blockType:'general',online:1,range:0,onlyTradable:'false',isFollowed:'false'});
   const j=await get('https://www.htx.com/-/x/otc/v1/data/trade-market?'+q);
   if(!Array.isArray(j?.data))throw new Error('Unexpected response shape (data array missing)');
   return {count:j.data.length,fields:j.data[0]?Object.keys(j.data[0]).filter(k=>['id','price','tradeCount','minTradeLimit','maxTradeLimit','payMethods'].includes(k)):[]};
  })
 ]);
 for(const r of results) console.log(JSON.stringify(r));
 const passed=results.filter(x=>x.ok).length;
 console.log('SUMMARY '+passed+'/'+results.length+' exchanges responded with expected data shape.');
 if(!passed)process.exitCode=1;
}
main().catch(e=>{console.error('Diagnostics failed:',e.message);process.exitCode=1});
