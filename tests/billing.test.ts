import test from 'node:test';
import assert from 'node:assert/strict';
import {syncStoreBalance} from '../src/api.ts';
import {handler} from '../server/handler.ts';
import {billing,billingHandler,storeEntitlements,webhookUsers} from '../server/billing.ts';
import {readingsLeft,validBalance} from '../src/billing.ts';
import {saveCircleReading,withBalance,circleReading} from '../src/reading-history.ts';
import type {AccountState} from '../src/types.ts';

const requestId='11111111-1111-4111-8111-111111111111';
const viewer='0f0e0d0c-0b0a-4908-8706-050403020100';
const balance=(over:object={})=>({owner:viewer,asOf:'2026-10-04T00:00:00.000001Z',plus:false,plusUntil:null,packs:0,used:0,day:'2026-10-04',...over});

// A fake Supabase/RevenueCat/Ollama boundary that records every billing call.
function boundary(t:any,left:object,{recordGolden=true,syncedAt=''}={}){
 const calls:{path:string;body:any}[]=[];let modelCalls=0;const charged=new Set<string>();
 t.mock.method(globalThis,'fetch',async(input:unknown,init?:RequestInit)=>{
  const url=new URL(String(input)),body=init?.body?JSON.parse(String(init.body)):null;
  if(body?.messages){
   modelCalls++;
   const fields=body.format.properties;
   const content=fields.prediction?{prediction:'You will make progress.',basis:'context_1',insight:'Practice continues.'}:fields.headline?{headline:'A creative opportunity may arrive.',why:'A playful nudge from a sun sign and shared themes.'}:fields.safe?{safe:true}:{category:'allow'};
   return Response.json({message:{content:JSON.stringify(content)}});
  }
  calls.push({path:url.pathname,body});
  if(url.pathname==='/auth/v1/user')return init?.headers&&new Headers(init.headers).get('authorization')==='Bearer user-token'?Response.json({id:viewer}):Response.json({},{status:401});
  if(url.pathname==='/rest/v1/reading_charges')return Response.json(charged.has(url.searchParams.get('reading_id')!.slice(3))?[{reading_id:url.searchParams.get('reading_id')!.slice(3)}]:[]);
  if(url.pathname==='/rest/v1/social_profiles')return Response.json([{age_band:'adult',store_synced_at:syncedAt}]);
  if(url.pathname==='/rest/v1/rpc/authorize_friend_reading')return Response.json({sun_sign:'leo',themes:['growth']});
  if(url.pathname==='/rest/v1/rpc/reading_balance')return Response.json(balance({used:charged.size,...left}));
  if(url.pathname==='/rest/v1/rpc/charge_reading'){charged.add(body.reading);return Response.json(balance({...left,used:charged.size}))}
  if(url.pathname==='/rest/v1/golden_forecasts')return new Response(null,{status:recordGolden?201:503});
  if(url.pathname==='/rest/v1/rpc/apply_store_entitlements')return Response.json(balance({used:1}));
  if(url.hostname==='api.revenuecat.com')return Response.json({subscriber:{entitlements:{plus:{expires_date:'2099-01-01T00:00:00Z'}},non_subscriptions:{cb_pack_5:[{id:'txn-1'}]}}});
  throw new Error(`Unexpected URL: ${url}`);
 });
 return {calls,models:()=>modelCalls};
}
const env=(over:Record<string,string>={}):(key:string)=>string|undefined=>{
 const values:Record<string,string>={SUPABASE_URL:'http://127.0.0.1:55321',SUPABASE_SERVICE_ROLE_KEY:'test-only',REVENUECAT_SECRET_KEY:'sk_test_only',REVENUECAT_WEBHOOK_AUTH:'Bearer webhook-test-only',...over};
 return key=>values[key];
};
const predict=(authorization?:string)=>new Request('http://localhost/',{method:'POST',headers:authorization?{authorization}:{},body:JSON.stringify({action:'predict',requestId,question:'Will I finish my course?',facts:{context_1:'Daily practice',horizon:'next month'},ageConfirmed:true})});

test('a metered forecast is charged once, after success, with the server balance returned',async t=>{
 const b=boundary(t,{});
 const response=await handler(env())(predict('Bearer user-token'));
 const result=await response.json();
 assert.equal(result.kind,'ok',JSON.stringify(result));
 const charges=b.calls.filter(c=>c.path.endsWith('/charge_reading'));
 assert.equal(charges.length,1);assert.equal(charges[0].body.viewer,viewer);assert.match(charges[0].body.reading,/^ask:[0-9a-f]{64}$/);
 assert.deepEqual(result.balance,balance({used:1}));
});

test('no readings left refuses before inference; no session refuses entirely',async t=>{
 const b=boundary(t,{used:1});
 const empty=await handler(env())(predict('Bearer user-token'));
 assert.equal(empty.status,402);assert.match((await empty.json()).message,/No readings left/);
 const anonymous=await handler(env())(predict());
 assert.equal(anonymous.status,401);
 assert.equal(b.models(),0);
 assert.ok(!b.calls.some(c=>c.path.endsWith('/charge_reading')));
});

test('the loopback preview without Supabase stays unmetered',async t=>{
 const b=boundary(t,{});
 const result=await (await handler(()=>undefined)(predict())).json();
 assert.equal(result.kind,'ok');assert.equal(result.balance,undefined);assert.deepEqual(b.calls,[]);
});

test('an engine without billing config refuses signed-in readings instead of serving them free',async t=>{
 const b=boundary(t,{});
 const response=await handler(()=>undefined)(predict('Bearer user-token'));
 assert.equal(response.status,503);assert.equal(b.models(),0);
});

test('RevenueCat webhook requires its secret and reconciles every Supabase user on the event',async t=>{
 const b=boundary(t,{});
 const send=(authorization:string)=>handler(env())(new Request('http://localhost/revenuecat',{method:'POST',headers:{authorization},body:JSON.stringify({event:{type:'TRANSFER',app_user_id:'$RCAnonymousID:abc',transferred_to:[viewer]}})}));
 assert.equal((await send('Bearer wrong')).status,401);
 assert.equal(b.calls.length,0);
 assert.equal((await send('Bearer webhook-test-only')).status,200);
 const applied=b.calls.filter(c=>c.path.endsWith('/apply_store_entitlements'));
 assert.deepEqual(applied.map(c=>c.body),[{viewer,entitled_until:'2099-01-01T00:00:00Z',purchases:[{id:'revenuecat:txn-1',readings:5}]}]);
});

test('client sync reconciles the signed-in user; simulation is loopback-only',async t=>{
 const b=boundary(t,{});
 const send=(serve:(r:Request)=>Promise<Response>,body:object)=>serve(new Request('http://localhost/billing',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify(body)}));
 assert.equal((await send(handler(env()),{action:'sync'})).status,200);
 assert.equal(b.calls.filter(c=>c.path.endsWith('/apply_store_entitlements'))[0].body.viewer,viewer);
 assert.equal((await send(handler(env()),{action:'simulate',kind:'five'})).status,403);
 assert.equal((await send(handler(env({SOCIAL_MOCK_ENTITLEMENTS:'true',SUPABASE_URL:'https://project.supabase.co'})),{action:'simulate',kind:'five'})).status,403);
 const local=await send(handler(env({SOCIAL_MOCK_ENTITLEMENTS:'true'})),{action:'simulate',kind:'five'});
 assert.equal(local.status,200);
 assert.match(b.calls.filter(c=>c.path.endsWith('/apply_store_entitlements')).at(-1)!.body.purchases[0].id,/^mock:/);
});

test('RevenueCat subscriber parsing and webhook identities',()=>{
 assert.deepEqual(storeEntitlements({entitlements:{},non_subscriptions:{cb_pack_20:[{id:'a'},{id:'b'}],other:[{id:'c'}]}}),{entitled_until:null,purchases:[{id:'revenuecat:a',readings:20},{id:'revenuecat:b',readings:20}]});
 assert.equal(storeEntitlements({entitlements:{plus:{expires_date:null}}}).entitled_until,'infinity');
 assert.deepEqual(webhookUsers({event:{app_user_id:viewer,aliases:[viewer,'not-a-user'],transferred_from:['$RCAnonymousID:x']}}),[viewer]);
 assert.equal(readingsLeft(balance({used:1,packs:3})),3);
 assert.equal(readingsLeft(balance({plus:true,used:4})),6);
});

test('a published Circle forecast is saved once and the server balance replaces the cache',()=>{
 const state:AccountState={onboardingDone:true,ageConfirmed:true,ageBand:'adult',sunSign:null,ladder:{asked:0,opened:[]},facts:{},history:[],credits:2,plus:false,usage:{day:'2026-10-03',count:1},reduceMotion:false};
 const forecast={id:'receipt',asker_id:viewer,charged_at:'2026-10-04T00:00:00Z',circle_id:'circle',question:'Will we learn together?',headline:'A shared skill awaits.',due_date:'2099-01-01',created_at:'2026-10-04T00:00:00Z'};
 const saved=saveCircleReading(state,forecast);
 assert.deepEqual(saved.history,[circleReading(forecast)]);assert.equal(saved.credits,2);
 assert.strictEqual(saveCircleReading(saved,forecast),saved);
 assert.strictEqual(saveCircleReading({...state,onboardingDone:false,ageConfirmed:false},forecast).history.length,0);
 assert.deepEqual(withBalance(saved,balance({plus:true,packs:7,used:3})),{...saved,balanceSnapshot:{owner:viewer,asOf:'2026-10-04T00:00:00.000001Z'},plus:true,credits:7,usage:{day:'2026-10-04',count:3}});
});

test('the StoreKit test configuration matches the store catalog and trial',async()=>{
 const {readFileSync}=await import('node:fs');
 const {plans,packs}=await import('../src/billing.ts');
 const kit=JSON.parse(readFileSync(new URL('../store/CrystalBall.storekit',import.meta.url),'utf8'));
 const subscriptions=kit.subscriptionGroups[0].subscriptions,products=[...subscriptions,...kit.products];
 for(const item of [...plans,...packs])assert.equal(`$${products.find((p:any)=>p.productID===item.product)?.displayPrice}`,item.price,item.product);
 assert.deepEqual(subscriptions.filter((s:any)=>s.introductoryOffer).map((s:any)=>[s.productID,s.introductoryOffer.paymentMode,s.introductoryOffer.subscriptionPeriod]),plans.filter(p=>p.trialDays).map(p=>[p.product,'free',p.trialDays%7?`P${p.trialDays}D`:`P${p.trialDays/7}W`]));
 assert.ok(kit.products.every((p:any)=>p.type==='Consumable'));
});

for(const friend of [false,true])test(`${friend?'friend':'personal'} retry after a lost response spends only one reading`,async t=>{
 const b=boundary(t,{}),serve=handler(env());
 const send=(id=requestId)=>friend?serve(new Request('http://localhost/social',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'friend',requestId:id,question:'What lies ahead for Alex?',firstName:'Alex',circle:'circle',member:'member'})})):serve(new Request('http://localhost/',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'predict',requestId:id,question:'Will I finish my course?',facts:{context_1:'Daily practice',horizon:'next month'},ageConfirmed:true})}));
 const lost=await send();assert.equal(lost.status,200);await lost.body?.cancel();
 const retry=await send();assert.equal(retry.status,200);
 assert.equal((await retry.json()).balance.used,1);
 const charges=b.calls.filter(c=>c.path.endsWith('/charge_reading'));
 assert.equal(charges.length,2);assert.deepEqual(charges[0].body,charges[1].body);
 assert.equal((await send('22222222-2222-4222-8222-222222222222')).status,402);
});

test('metered predictions require a valid client ask key before inference',async t=>{
 const b=boundary(t,{}),serve=handler(env());
 for(const requestId of [undefined,'not-a-key']){
  const response=await serve(new Request('http://localhost/',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'predict',question:'Will I finish my course?',ageConfirmed:true,requestId})}));
  assert.equal(response.status,400);
 }
 assert.equal(b.models(),0);assert.ok(!b.calls.some(c=>c.path.endsWith('/charge_reading')));
});

for(const friend of [false,true])test(`${friend?'friend':'personal'} reused client key charges a different question`,async t=>{
 const b=boundary(t,{plus:true}),serve=handler(env());
 const send=(question:string)=>serve(new Request(friend?'http://localhost/social':'http://localhost/',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify(friend?{action:'friend',requestId,question,firstName:'Alex',circle:'circle',member:'member'}:{action:'predict',requestId,question,facts:{context_1:'Daily practice',horizon:'next month'},ageConfirmed:true})}));
 assert.equal((await send('Will I finish my course?')).status,200);
 const different=await send('Will I complete my course?');assert.equal(different.status,200);
 assert.equal((await different.json()).balance.used,2);
 assert.equal((await (await send('Will I complete my course?')).json()).balance.used,2);
 const charges=b.calls.filter(c=>c.path.endsWith('/charge_reading'));
 assert.equal(b.calls.filter(c=>c.path.endsWith('/reading_balance')).length,2);
 assert.notEqual(charges[0].body.reading,charges[1].body.reading);
 assert.equal(charges[1].body.reading,charges[2].body.reading);
});

test('every ask identity field participates in the server ledger key',async t=>{
 boundary(t,{plus:true});const meter=billing(env())!;
 const original={action:'predict' as const,question:'Will I finish my course?',friend:false};
 const first=await meter.authorizeCharge(viewer,requestId,original);await meter.charge(viewer,first);
 const keys=new Set([first]);
 for(const change of [{question:'Will I finish another course?'},{friend:true},{personName:'Alex'},{circle:'circle'},{member:'member'},{firstName:'Alex'}]){
  const ask={...original,...change};
  const key=await meter.authorizeCharge(viewer,requestId,ask);
  assert.ok(!keys.has(key));keys.add(key);
  const charged=await meter.charge(viewer,key);
  assert.equal(charged.used,keys.size);
  assert.equal(await meter.authorizeCharge(viewer,requestId,ask),key);
  assert.equal((await meter.charge(viewer,key)).used,keys.size);
 }
 assert.equal(await meter.authorizeCharge(viewer,requestId,{action:'predict',friend:false,question:'  Will I finish my course?  '}),first);
});

test('balances require an owner and a database timestamp with microsecond precision',()=>{
 assert.equal(validBalance(balance()),true);
 for(const patch of [{owner:undefined},{owner:''},{asOf:undefined},{asOf:'not a date'},{asOf:'2026-10-04T00:00:00.001Z'},{asOf:'2026-10-04T99:00:00.000001Z'}])assert.equal(validBalance(balance(patch)),false);
});

test('style choices go through the server, which refuses unknown ids and non-Plus premium styles',async t=>{
 let plus=false;const calls:any[]=[];
 t.mock.method(globalThis,'fetch',async(input:unknown,init?:RequestInit)=>{
  const url=new URL(String(input)),body=init?.body?JSON.parse(String(init.body)):null;
  if(url.pathname==='/auth/v1/user')return Response.json({id:viewer});
  if(url.pathname==='/rest/v1/rpc/set_profile_styles'){
   calls.push(body);
   if(!plus&&(body.ball!=='classic'||body.card!=='classic'))return Response.json({message:'Ball and card styles are a Plus extra'},{status:400});
   return Response.json(balance({plus,ballStyle:body.ball,cardStyle:body.card}));
  }
  throw new Error(`Unexpected URL: ${url}`);
 });
 const send=(body:object)=>handler(env())(new Request('http://localhost/billing',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify(body)}));
 const free=await send({action:'styles',ball:'gold',card:'classic'});
 assert.equal(free.status,403);assert.match((await free.json()).message,/Plus extra/);
 assert.equal((await send({action:'styles',ball:'classic',card:'classic'})).status,200);
 const unknown=await send({action:'styles',ball:'rainbow',card:'classic'});
 assert.equal(unknown.status,400);assert.equal(calls.length,2);
 plus=true;
 const saved=await (await send({action:'styles',ball:'obsidian',card:'gold'})).json();
 assert.equal(validBalance(saved),true);
 assert.deepEqual(calls.at(-1),{viewer,ball:'obsidian',card:'gold'});
 assert.equal(saved.ballStyle,'obsidian');assert.equal(saved.cardStyle,'gold');
});

test('saved styles travel with the balance; older balances without them keep the device choice',()=>{
 const state:AccountState={sunSign:null,ageBand:null,ladder:{asked:0,opened:[]},facts:{},history:[],credits:0,plus:true,usage:{day:'2026-10-04',count:0},reduceMotion:false,ballStyle:'gold',cardStyle:'gold'};
 assert.equal(validBalance(balance({ballStyle:'rainbow'})),false);
 const next=withBalance(state,balance({plus:true,ballStyle:'obsidian',cardStyle:'classic'}));
 assert.equal(next.ballStyle,'obsidian');assert.equal(next.cardStyle,'classic');
 const legacy=withBalance(state,balance({plus:true}));
 assert.equal(legacy.ballStyle,'gold');assert.equal(legacy.cardStyle,'gold');
});

// Golden at Plus odds (1 in 10) but not at free odds (1 in 50).
const goldenId='0000000a-0000-4000-8000-000000000000';
const ask=(body:object,authorization='Bearer user-token')=>new Request('http://localhost/',{method:'POST',headers:authorization?{authorization}:{},body:JSON.stringify({action:'predict',requestId,question:'Will I finish my course?',facts:{context_1:'Daily practice',horizon:'next month'},ageConfirmed:true,...body})});
const goldenRecords=(b:{calls:{path:string;body:any}[]})=>b.calls.filter(c=>c.path==='/rest/v1/golden_forecasts').map(c=>c.body);

for(const plus of [false,true])test(`the server draws golden at its own ${plus?'Plus':'free'} odds and records it; client claims are ignored`,async t=>{
 t.mock.method(globalThis.crypto,'randomUUID',()=>goldenId);
 const b=boundary(t,{plus});
 const result=await (await handler(env())(ask({plus:!plus,golden:true}))).json();
 assert.equal(result.value.golden,plus);
 assert.deepEqual(goldenRecords(b),plus?[{user_id:viewer,reading_id:goldenId}]:[]);
});

test('a friend reading golden draw is recorded for the asker',async t=>{
 t.mock.method(globalThis.crypto,'randomUUID',()=>goldenId);
 const b=boundary(t,{plus:true});
 const result=await (await handler(env())(new Request('http://localhost/social',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'friend',requestId,question:'What lies ahead for Alex?',firstName:'Alex',circle:'circle',member:'member'})}))).json();
 assert.equal(result.golden,true);
 assert.deepEqual(goldenRecords(b),[{user_id:viewer,reading_id:goldenId}]);
});

test('a golden draw the server cannot record is returned as a standard edition',async t=>{
 t.mock.method(globalThis.crypto,'randomUUID',()=>goldenId);
 const b=boundary(t,{plus:true},{recordGolden:false});
 const result=await (await handler(env())(ask({}))).json();
 assert.equal(result.kind,'ok');assert.equal(result.value.golden,false);assert.equal(goldenRecords(b).length,1);
});

test('the unmetered loopback preview uses the device plan for golden odds',async t=>{
 t.mock.method(globalThis.crypto,'randomUUID',()=>goldenId);
 boundary(t,{});
 const serve=handler(env({SUPABASE_URL:'',SUPABASE_SERVICE_ROLE_KEY:''}));
 assert.equal((await (await serve(ask({plus:true},''))).json()).value.golden,true);
 assert.equal((await (await serve(ask({},''))).json()).value.golden,false);
});

for(const kind of ['yearAhead','annual','weekly','monthly','five','twenty','off'])test(`mock ${kind} uses the server entitlement transaction`,async t=>{
 const calls:any[]=[];
 t.mock.method(globalThis,'fetch',async(input:unknown,init?:RequestInit)=>{
  const path=new URL(String(input)).pathname;
  if(path==='/auth/v1/user')return Response.json({id:viewer});
  if(path==='/rest/v1/rpc/reading_balance')return Response.json(balance());
  assert.equal(path,'/rest/v1/rpc/apply_store_entitlements');
  const body=JSON.parse(String(init?.body));calls.push(body);
  return Response.json(balance({yearAhead:body.year_ahead_source??null}));
 });
 const send=(over:Record<string,string>)=>handler(env(over))(new Request('http://localhost/billing',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'simulate',kind})}));
 assert.equal((await send({})).status,403);
 assert.equal((await send({SOCIAL_MOCK_ENTITLEMENTS:'true',SUPABASE_URL:'https://example.supabase.co'})).status,403);
 assert.equal(calls.length,0);
 const response=await send({SOCIAL_MOCK_ENTITLEMENTS:'true'});
 assert.equal(response.status,200);
 const result=await response.json(),source=kind==='annual'?'yearly':kind==='yearAhead'?'purchase':undefined;
 assert.equal(calls.length,1);assert.equal(calls[0].viewer,viewer);
 assert.equal(calls[0].year_ahead_source,source);
 assert.equal(result.yearAhead,source??null);
 if(kind==='annual')assert.ok(Date.parse(calls[0].entitled_until)>Date.now());
 if(kind==='yearAhead'){assert.equal(calls[0].entitled_until,null);assert.deepEqual(calls[0].purchases,[])}
});

test('Year ahead balances grant ownership, preserve same-owner months and reject local-only ownership',()=>{
 const state:AccountState={sunSign:null,ageBand:null,ladder:{asked:0,opened:[]},facts:{},history:[],credits:0,plus:false,usage:{day:'2026-10-14',count:0},reduceMotion:false};
 for(const source of ['purchase','yearly'] as const){
  const b={...balance(),yearAhead:source};
  assert.equal(validBalance(b),true);
  const owned=withBalance(state,b);
  assert.deepEqual(owned.yearAhead,{kind:'owned',source});
  const sealed:AccountState={...owned,yearAhead:{kind:'sealed',source,sealedAt:'2026-10-14T09:00:00Z',months:[{id:'month',month:'2026-10',headline:'A new beginning.'}]}};
  assert.equal(withBalance(sealed,b).yearAhead,sealed.yearAhead);
  assert.deepEqual(withBalance(sealed,{...b,owner:'another'}).yearAhead,{kind:'owned',source});
  assert.equal(withBalance(sealed,{...b,yearAhead:null}).yearAhead,undefined);
  assert.equal(withBalance(sealed,balance()).yearAhead,undefined);
 }
 for(const yearAhead of [true,false,'annual',{},[]])assert.equal(validBalance({...balance(),yearAhead}),false);
 assert.equal(validBalance({...balance(),yearAhead:null}),true);
});

test('concurrent client sync shares the per-user store request',async t=>{
 const b=boundary(t,{});
 await Promise.all([billing(env())!.sync(viewer),billing(env())!.sync(viewer)]);
 assert.equal(b.calls.filter(c=>c.path.includes('/subscribers/')).length,1);
});

test('recent profile sync returns the ledger without calling RevenueCat',async t=>{
 const b=boundary(t,{},{syncedAt:new Date().toISOString()});
 const response=await handler(env())(new Request('http://localhost/billing',{method:'POST',headers:{authorization:'Bearer user-token'},body:'{"action":"sync"}'}));
 assert.equal(response.status,200);assert.deepEqual(await response.json(),balance());
 assert.equal(b.calls.some(c=>c.path.includes('/subscribers/')),false);
});

test('webhook mode rejects subpaths, client actions and oversized UTF-8 bodies',async t=>{
 const b=boundary(t,{}),handle=billingHandler(env(),true);
 const send=(path:string,body:string,authorization='Bearer webhook-test-only')=>handle(new Request('https://example.invalid'+path,{method:'POST',headers:{authorization},body}),{});
 for(const path of ['/revenuecat/billing','/revenuecat/x','/functions/v1/revenuecat/revenuecat'])
  assert.equal((await send(path,'{"action":"sync"}','Bearer user-token')).status,404);
 assert.equal((await send('/revenuecat','{"action":"sync"}')).status,400);
 assert.equal((await send('/revenuecat','{')).status,400);
 assert.equal((await send('/revenuecat',JSON.stringify({event:{id:'星'.repeat(8000)}}))).status,413);
 assert.equal(b.calls.length,0);
 assert.equal((await send('/functions/v1/revenuecat',JSON.stringify({event:{app_user_id:viewer}}))).status,200);
 assert.ok(b.calls.some(c=>c.path.includes('/subscribers/')));
});

test('the retry key binds action, timing, bond, date, birthday and chart',async t=>{
 boundary(t,{plus:true});const meter=billing(env())!;
 const original={question:'Will I finish my course?',friend:false,action:'predict' as const};
 const keys=new Set<string>();
 for(const change of [{},{action:'bond'},{action:'friend'},{bond:true},{timing:'love'},{localDate:'2026-10-01'},{viewerBirthday:'1995-06-15'},{viewerChart:{moonSign:'leo',risingSign:'aries'}}] as const){
  const key=await meter.authorizeCharge(viewer,requestId,{...original,...change});
  assert.ok(!keys.has(key),JSON.stringify(change));keys.add(key);
 }
});

for(const open of [true,false])test(`Circle draft checks ${open?'open forecast':'balance'} before inference`,async t=>{
 let calls=0;
 t.mock.method(globalThis,'fetch',async(input:unknown)=>{
  const url=new URL(String(input));
  if(url.pathname.endsWith('/auth/v1/user'))return Response.json({id:viewer});
  if(url.pathname.endsWith('/social_profiles'))return Response.json([{age_band:'adult'}]);
  if(url.pathname.endsWith('/circle_members'))return Response.json([{user_id:viewer}]);
  if(url.pathname.endsWith('/circle_forecasts')){assert.equal(url.searchParams.get('due_date'),'gt.'+new Date().toISOString().slice(0,10));return Response.json(open?[{id:'open'}]:[])}
  if(url.pathname.endsWith('/reading_balance'))return Response.json(balance({used:open?0:1}));
  calls++;throw Error('Unexpected inference');
 });
 const response=await handler(env())(new Request('http://localhost/social',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'circle',circle:requestId,question:'Will we learn a skill together?'})}));
 assert.equal(response.status,open?409:402);assert.equal(calls,0);
});

test('purchase and restore reconcile inside the polling cooldown with a separate confirmation limit',async t=>{
 let now=Date.now(),checks=0;
 t.mock.method(Date,'now',()=>now);
 const sync=(confirmed=false)=>handler(env())(new Request('http://localhost/billing',{method:'POST',headers:{authorization:'Bearer user-token'},body:JSON.stringify({action:'sync',confirmed})}));
 t.mock.method(globalThis,'fetch',async(input:unknown,init?:RequestInit)=>{
  const url=new URL(String(input)),body=init?.body?JSON.parse(String(init.body)):null;
  if(url.pathname.endsWith('/billing'))return sync(body.confirmed);
  if(url.pathname==='/auth/v1/user')return Response.json({id:viewer});
  if(url.pathname==='/rest/v1/social_profiles')return Response.json([{store_synced_at:new Date(now).toISOString()}]);
  if(url.pathname.endsWith('/reading_balance'))return Response.json(balance());
  if(url.hostname==='api.revenuecat.com'){
   checks++;
   return Response.json({subscriber:{entitlements:{plus:{expires_date:'2099-01-01T00:00:00Z'}},non_subscriptions:checks>1?{cb_pack_5:[{id:'txn'}]}:{}}});
  }
  if(url.pathname.endsWith('/apply_store_entitlements'))return Response.json(balance({plus:!!body.entitled_until,plusUntil:body.entitled_until,packs:body.purchases[0]?.readings??0}));
  throw Error('Unexpected billing request');
 });
 const [poll,purchase]=await Promise.all([sync(),syncStoreBalance()]);
 assert.equal((await poll.json()).plus,false);assert.equal(purchase.plus,true);
 assert.equal((await syncStoreBalance()).packs,5);
 assert.equal((await sync(true)).status,429);assert.equal((await sync()).status,200);assert.equal(checks,2);
 now+=60_001;
 assert.equal((await sync(true)).status,200);assert.equal(checks,3);
});
