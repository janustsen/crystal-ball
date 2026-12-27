import {PublicError} from '../src/public-error.ts';
import {matchesAuthorization} from './authorization.ts';
import {serverRpcs,type ServerRpc} from './rpc.ts';
import {assignEdition,isStyle} from '../src/delight.ts';
import {noReadings,packReadings,packs,plans,plusEntitlement,readingsLeft,validBalance,type Balance} from '../src/billing.ts';
import type {Prediction,ReadingContext} from '../src/types.ts';
import {isAskId,maxAskBonuses} from '../src/ball-asks.ts';
import {askBonuses} from '../src/billing.ts';
type Env=(key:string)=>string|undefined;
export class BillingError extends PublicError{constructor(message:string,readonly status:number){super(message)}}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Share a pending store check across requests in this worker until the profile timestamp is written.
const syncing=new Map<string,Promise<Balance>>();
const confirmations=new Map<string,{latest:number;previous?:number}>();
const periodDays={week:7,month:30,year:365};
export const plusStyles='Ball and card styles are a Plus extra.';

// RevenueCat v1 subscriber -> server entitlement. Pack transactions are credited once by their RevenueCat id.
export function storeEntitlements(subscriber:any){
 const plus=subscriber?.entitlements?.[plusEntitlement];
 const purchases=Object.entries(subscriber?.non_subscriptions??{}).flatMap(([product,list])=>{
  const readings=packReadings(product);
  return readings&&Array.isArray(list)?list.filter(t=>typeof t?.id==='string').map(t=>({id:`revenuecat:${t.id}`,readings})):[];
 });
 return {entitled_until:plus?(plus.expires_date??'infinity'):null,purchases};
}
// Every RevenueCat app user id on the event that is one of our Supabase users.
export function webhookUsers(body:any){
 const event=body?.event,ids=[event?.app_user_id,event?.original_app_user_id,...[event?.aliases,event?.transferred_from,event?.transferred_to].flatMap(list=>Array.isArray(list)?list:[])];
 return [...new Set(ids.filter(id=>typeof id==='string'&&uuid.test(id)))];
}

// Null without a Supabase service (the loopback preview): readings are then metered on-device only.
// Deployed edge functions always receive SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, so production meters every reading.
export function billing(env:Env){
 const base=env('SUPABASE_URL'),key=env('SUPABASE_SERVICE_ROLE_KEY');
 if(!base||!key)return null;
 const service={apikey:key,authorization:`Bearer ${key}`,'Content-Type':'application/json'};
 async function rpc(name:ServerRpc,args:object):Promise<Balance>{
  const response=await fetch(`${base}/rest/v1/${serverRpcs[name]}`,{method:'POST',headers:service,body:JSON.stringify(args),signal:AbortSignal.timeout(5000)});
  const value=await response.json().catch(()=>null);
  if(!response.ok&&/No readings left/.test(value?.message))throw new BillingError(noReadings,402);
  if(!response.ok&&/a Plus extra/.test(value?.message))throw new BillingError(plusStyles,403);
  if(!response.ok||!validBalance(value))throw new PublicError('Your reading balance is unavailable. Please try again.');
  return value;
 }
 async function user(request:Request){
  const authorization=request.headers.get('authorization');
  if(!authorization?.startsWith('Bearer '))throw new BillingError('Open an anonymous session first.',401);
  const identity=await fetch(`${base}/auth/v1/user`,{headers:{apikey:service.apikey,authorization},signal:AbortSignal.timeout(5000)});
  const value=identity.ok?await identity.json().catch(()=>null):null;
  if(typeof value?.id!=='string')throw new BillingError('Your session expired. Please try again.',401);
  return value.id as string;
 }
 // One ledger entry per ask (client key + everything that shapes the forecast): a retry is free once, then charged again.
 async function authorizeCharge(viewer:string,key:unknown,ask:ReadingContext&{action:'predict'|'bond'|'friend';bond?:boolean;question:string;friend:boolean;circle?:string;member?:string;firstName?:string;facts?:Record<string,string>}){
  if(typeof key!=='string'||!uuid.test(key))throw new BillingError('Please start this question again.',400);
  const facts=Object.entries(ask.facts??{}).sort(([a],[b])=>a<b?-1:a>b?1:0);
  const identity=JSON.stringify([key.toLowerCase(),ask.question.trim(),ask.friend,ask.personName??null,ask.circle??null,ask.member??null,ask.firstName??null,facts,ask.action,ask.timing??null,ask.bond===true,ask.localDate??null,ask.viewerBirthday??null,ask.viewerChart?.moonSign??null,ask.viewerChart?.risingSign??null]);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity));
  const reading=`ask:${Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')}`;
  const response=await fetch(`${base}/rest/v1/reading_charges?user_id=eq.${encodeURIComponent(viewer)}&reading_id=eq.${encodeURIComponent(reading)}&select=reading_id,uses`,{headers:service,signal:AbortSignal.timeout(5000)});
  const charges=await response.json();
  if(!response.ok||!Array.isArray(charges))throw new PublicError('Your reading balance is unavailable. Please try again.');
  const freeRetry=charges.length>0&&(charges[0].uses??1)<2;
  if(!freeRetry&&readingsLeft(await rpc('reading_balance',{viewer}))<=0)throw new BillingError(noReadings,402);
  return reading;
 }
 function sync(viewer:string,confirmed=false){
  const id=`${base}:${viewer}`;
  if(confirmed){
   // The client hint is untrusted. Allow two fresh checks per minute per viewer in this worker, independent of pending polls.
   const now=Date.now(),cutoff=now-60_000;
   for(const [key,times] of confirmations){
    if(times.latest>cutoff)break;
    confirmations.delete(key);
   }
   const recent=confirmations.get(id);
   if(recent?.previous!==undefined&&recent.previous>cutoff)throw new BillingError('Please wait a minute before checking purchases again.',429);
   confirmations.delete(id);
   confirmations.set(id,{latest:now,previous:recent?.latest});
   return reconcile(viewer);
  }
  const pending=syncing.get(id);
  if(pending)return pending;
  const work=syncIfStale(viewer).finally(()=>syncing.delete(id));
  syncing.set(id,work);
  return work;
 }
 async function syncIfStale(viewer:string){
  const response=await fetch(`${base}/rest/v1/social_profiles?user_id=eq.${encodeURIComponent(viewer)}&select=store_synced_at`,{headers:service,signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw new BillingError('The store could not be checked. Please try again.',503);
  const [profile]=await response.json();
  if(Date.parse(profile?.store_synced_at)>Date.now()-60_000)return rpc('reading_balance',{viewer});
  return reconcile(viewer);
 }
 async function reconcile(viewer:string){
  const secret=env('REVENUECAT_SECRET_KEY');if(!secret)throw new BillingError('Store purchases are not connected yet.',503);
  const response=await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(viewer)}`,{headers:{authorization:`Bearer ${secret}`},signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new PublicError('The App Store could not be checked. Please try again.');
  // request_date orders snapshots, so a delayed stale fetch cannot overwrite a newer renewal.
  const json=await response.json();
  return rpc('apply_store_entitlements',{viewer,...storeEntitlements(json.subscriber),...(typeof json.request_date==='string'?{snapshot_at:json.request_date}:{})});
 }
 // Local verification only: simulated purchases still flow through the real ledger.
 async function simulate(viewer:string,kind:unknown){
  if(env('SOCIAL_MOCK_ENTITLEMENTS')!=='true'||!['127.0.0.1','localhost','[::1]'].includes(new URL(base!).hostname))throw new BillingError('Test purchases are local-only.',403);
  const plan=plans.find(p=>p.kind===kind),pack=packs.find(p=>p.kind===kind);
  if(!plan&&!pack&&kind!=='off'&&kind!=='yearAhead')throw new BillingError('Choose a plan or pack.',400);
  const entitled_until=plan?new Date(Date.now()+periodDays[plan.period]*86400000).toISOString():kind==='off'?null:(await rpc('reading_balance',{viewer})).plusUntil;
  return rpc('apply_store_entitlements',{viewer,entitled_until,purchases:pack?[{id:`mock:${crypto.randomUUID()}`,readings:pack.readings}]:[],...kind==='yearAhead'||kind==='annual'?{year_ahead_source:kind==='annual'?'yearly':'purchase'}:{}});
 }
 // The Ball asks: one bonus reading per 25 distinct bank questions answered. The claim sends ids rather than answers, so the
 // server checks the ids against the bank; each bonus number credits once per account, capped by the bank's size.
 async function askBonus(viewer:string,answered:unknown){
  if(!Array.isArray(answered)||answered.length>500||!answered.every(isAskId))throw new BillingError('Answer questions from The Ball asks first.',400);
  return rpc('grant_ask_bonus',{viewer,bonuses:Math.min(maxAskBonuses,askBonuses(new Set(answered).size))});
 }
 // The database refuses a non-classic style unless Plus is active at write time.
 async function styles(viewer:string,ball:unknown,card:unknown){
  if(!isStyle(ball,'ball')||!isStyle(card,'card'))throw new BillingError('Choose a ball and card style.',400);
  return rpc('set_profile_styles',{viewer,ball,card});
 }
 // The server draws the golden edition and records it before returning it; a draw that cannot be recorded is not golden.
 async function edition<T extends Prediction>(viewer:string,prediction:T,plus:boolean):Promise<T>{
  const drawn=assignEdition(prediction,plus);
  if(!drawn.golden)return drawn;
  const recorded=await fetch(`${base}/rest/v1/golden_forecasts`,{method:'POST',headers:{...service,Prefer:'resolution=ignore-duplicates'},body:JSON.stringify({user_id:viewer,reading_id:prediction.id}),signal:AbortSignal.timeout(5000)}).then(response=>response.ok,()=>false);
  return recorded?drawn:{...drawn,golden:false};
 }
 // One chart weather per Plus user per month: the database claim decides who generates; everyone else reuses it.
 async function chartWeather(viewer:string,month:string,chart:string,generate:()=>Promise<string>):Promise<string>{
  const call=async(name:ServerRpc,args:object)=>{
   const response=await fetch(`${base}/rest/v1/${serverRpcs[name]}`,{method:'POST',headers:service,body:JSON.stringify({viewer,target_month:month,...args}),signal:AbortSignal.timeout(5000)});
   const value=await response.json().catch(()=>null);
   if(!response.ok&&/Plus extra/.test(value?.message))throw new BillingError('Chart weather is a Plus extra.',403);
   if(!response.ok)throw new PublicError('Chart weather is unavailable. Please try again later.');
   return value;
  };
  const claim=await call('claim_chart_weather',{});
  if(typeof claim?.text==='string'){if(claim.chart===chart)return claim.text;throw new BillingError('You’ve read this month’s chart weather. A new one arrives next month.',409)}
  if(claim?.claimed!==true)throw new BillingError('Your chart weather is still arriving. Try again in a moment.',409);
  try{
   const text=await generate(),saved=await call('save_chart_weather',{weather:text,weather_chart:chart});
   return typeof saved==='string'?saved:text;
  }catch(error){await call('release_chart_weather',{}).catch(()=>{});throw error}
 }
 return {user,reconcile,sync,simulate,styles,askBonus,authorizeCharge,edition,chartWeather,balance:(viewer:string)=>rpc('reading_balance',{viewer}),charge:(viewer:string,reading:string)=>rpc('charge_reading',{viewer,reading})};
}
export type Billing=NonNullable<ReturnType<typeof billing>>;

async function billingBody(request:Request){
 const limit=20_000,tooLarge=new BillingError('Request too large.',413);
 if(Number(request.headers.get('content-length'))>limit)throw tooLarge;
 const reader=request.body?.getReader();
 if(!reader)throw new BillingError('Missing request body.',400);
 const bytes=new Uint8Array(limit);
 let size=0;
 for(;;){
  const {done,value}=await reader.read();
  if(done)break;
  if(size+value.length>limit){void reader.cancel().catch(()=>{});throw tooLarge}
  bytes.set(value,size);size+=value.length;
 }
 try{return JSON.parse(new TextDecoder().decode(bytes.subarray(0,size)))}
 catch{throw new BillingError('Invalid request body.',400)}
}

export function billingHandler(env:Env,webhookOnly=false){
 const service=billing(env);
 return async(request:Request,headers:Record<string,string>):Promise<Response>=>{
  const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers});
  if(request.method!=='POST')return reply({message:'Use POST.'},405);
  try{
   const path=new URL(request.url).pathname;
   if(path==='/revenuecat'||path==='/functions/v1/revenuecat'){
    // RevenueCat sends the dashboard-configured Authorization value verbatim; any event triggers a full reconcile.
    const secret=env('REVENUECAT_WEBHOOK_AUTH');
    if(!service||!secret||!matchesAuthorization(request,secret))return reply({message:'Unauthorized.'},401);
    const body=await billingBody(request);
    if(!body?.event||typeof body.event!=='object'||Array.isArray(body.event)||'action' in body)return reply({message:'Expected a webhook event.'},400);
    for(const viewer of webhookUsers(body))await service.reconcile(viewer);
    return reply({ok:true});
   }
   if(webhookOnly||!path.endsWith('/billing'))return reply({message:'Not found.'},404);
   if(!service)return reply({message:'Purchases are not connected in this preview.'},503);
   const viewer=await service.user(request),body=await billingBody(request);
   if(body?.action==='balance')return reply(await service.balance(viewer));
   if(body?.action==='sync')return reply(await service.sync(viewer,body.confirmed===true));
   if(body?.action==='styles')return reply(await service.styles(viewer,body.ball,body.card));
   if(body?.action==='askBonus')return reply(await service.askBonus(viewer,body.answered));
   if(body?.action==='simulate')return reply(await service.simulate(viewer,body.kind));
   return reply({message:'Choose a billing action.'},400);
  }catch(error){return reply({message:error instanceof PublicError?error.message:'Billing is unavailable.'},error instanceof BillingError?error.status:500)}
 };
}
