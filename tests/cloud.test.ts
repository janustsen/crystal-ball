import test from 'node:test';
import assert from 'node:assert/strict';
import {createClient,type Session} from '@supabase/supabase-js';
import {anonymousOwner,mirror,restoreBackup} from '../src/cloud.ts';
import {answerAsk,asksOf,bonusDue,deckFor,insightDue,nextAsk,selfKey} from '../src/ball-asks';
import {canRead,restoreProfile} from '../src/profile';
import {questionsAsked,unlocked} from '../src/ladder';
import type {AccountState} from '../src/types.ts';
const empty:AccountState={sunSign:null,ageBand:'teen',ageConfirmed:true,onboardingDone:true,ladder:{asked:0,opened:[]},facts:{},history:[],credits:5,plus:false,usage:{day:'2026-09-30',count:0},reduceMotion:false};
const reading={id:'12345678-1234-1234-1234-123456789abc',question:'Will I learn?',headline:'You will learn.',createdAt:'2026-09-30T00:00:00Z',label:'Speculative',why:'Practice',facts:{practice:'daily'},sources:[],assumptions:[],friend:false};
function archive(){
 const remote={bodies:[] as unknown[],facts:{practice:'daily'} as Record<string,string>,history:[reading],writes:0,failRead:false,hasArchive:true,owner:'apple-owner'};
 const client=createClient('https://backup.invalid','test-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input,init)=>{
  const url=new URL(String(input)),method=init?.method??'GET';
  if(method==='GET'){
   if(remote.failRead)return new Response('unavailable',{status:400});
   return Response.json(url.pathname.endsWith('knowledge')?(remote.hasArchive?[{facts:remote.facts}]:[]):remote.history.map(payload=>({payload})));
  }
  remote.writes++;
  if(method==='DELETE'){
   assert.equal(url.searchParams.get('user_id'),`eq.${remote.owner}`);
   const keep=url.searchParams.get('id')?.slice(8,-1).split(',')??[];
   remote.history=remote.history.filter(p=>keep.includes(p.id));
  }else{
   const body=JSON.parse(String(init?.body));remote.bodies.push(body);
   if(url.pathname.endsWith('knowledge'))remote.facts=body.facts;
   else remote.history=[...new Map([...remote.history,...body.map((row:any)=>row.payload)].map(p=>[p.id,p])).values()];
  }
  return new Response(null,{status:204});
 }}});
 client.auth.getSession=async()=>({data:{session:{user:{id:remote.owner,is_anonymous:false},access_token:'test-token'} as Session},error:null});
 return {remote,client};
}
test('fresh-phone and explicit restore replace facts/history without writing or restoring entitlements',async()=>{
 const {remote,client}=archive();
 for(const local of [empty,{...empty,facts:{local:'only'},history:[{...reading,id:'22345678-1234-1234-1234-123456789abc'}]}]){
  const restored=await restoreBackup(local,client);
  assert.deepEqual(restored.facts,remote.facts);assert.deepEqual(restored.history,[reading]);
  assert.equal(restored.credits,5);assert.equal(restored.backupOwner,'apple-owner');assert.equal(remote.writes,0);
 }
 remote.failRead=true;await assert.rejects(restoreBackup(empty,client));assert.equal(remote.writes,0);
});
test('restore drops the device chart weather cache, which may belong to another account',async()=>{
 const {client}=archive();
 assert.equal((await restoreBackup({...empty,chartWeather:{month:'2026-10',text:'Steady.'}},client)).chartWeather,undefined);
});
test('uploads replace the one-device archive, including forgotten facts and empty history',async()=>{
 const {remote,client}=archive();
 const restored=await restoreBackup({...empty,backupOwner:remote.owner},client);
 const next={...reading,id:'22345678-1234-1234-1234-123456789abc'};
 await mirror({...restored,facts:{},history:[next]},client);
 assert.deepEqual(remote.facts,{});assert.deepEqual(remote.history,[next]);
 await mirror({...restored,facts:{},history:[]},client);
 assert.deepEqual(remote.history,[]);assert.deepEqual((await restoreBackup(empty,client)).facts,{});
 await mirror(restored,client);
 assert.deepEqual(remote.history,[reading]);assert.deepEqual(remote.facts,restored.facts);
});
test('automatic uploads cannot write an unselected account',async()=>{
 const {remote,client}=archive();
 await assert.rejects(mirror(empty,client),/account changed/);
 await assert.rejects(mirror({...empty,backupOwner:'other-owner'},client),/account changed/);
 assert.equal(remote.writes,0);
});

test('restore sorts dates across all pages while fetching in stable ID order',async()=>{
 const readings=Array.from({length:501},(_,i)=>({...reading,id:`${i.toString(16).padStart(8,'0')}-1234-1234-1234-123456789abc`,createdAt:new Date(Date.UTC(2026,0,1)+i*60000).toISOString()}));
 const offsets:number[]=[];
 const client=createClient('https://backup.invalid','test-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input)=>{
  const url=new URL(String(input));
  if(url.pathname.endsWith('knowledge'))return Response.json([{facts:{}}]);
  assert.equal(url.searchParams.get('order'),'id.asc');
  const offset=Number(url.searchParams.get('offset')),limit=Number(url.searchParams.get('limit'));offsets.push(offset);
  return Response.json(readings.slice(offset,offset+limit).map(payload=>({payload})));
 }}});
 client.auth.getSession=async()=>({data:{session:{user:{id:'apple-owner',is_anonymous:false},access_token:'test-token'} as Session},error:null});
 const restored=await restoreBackup(empty,client);
 assert.deepEqual(offsets,[0,500]);
 assert.deepEqual(restored.history.map(p=>p.id),readings.toReversed().map(p=>p.id));
});

test('missing archive is rejected without changing local data; saved empty archive restores',async()=>{
 const {remote,client}=archive();
 remote.hasArchive=false;remote.history=[];
 const local={...empty,facts:{practice:'weekly'},history:[reading]};
 const before=structuredClone(local);
 await assert.rejects(restoreBackup(local,client),/No saved Apple backup/);
 assert.deepEqual(local,before);assert.equal(remote.writes,0);
 remote.hasArchive=true;remote.facts={};
 const restored=await restoreBackup(local,client);
 assert.deepEqual(restored.history,[]);assert.deepEqual(restored.facts,{});
});


test('concurrent owner requests share signup and observe the subsequent Apple session',async()=>{
 let signups=0,release!:()=>void,started!:()=>void;
 const pending=new Promise<void>(resolve=>{release=resolve}),signupStarted=new Promise<void>(resolve=>{started=resolve});
 const client=createClient('https://identity.invalid','test-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input)=>{
  const url=new URL(String(input));
  if(url.pathname.endsWith('/signup')){signups++;started();await pending;}
  else assert.equal(url.searchParams.get('grant_type'),'id_token');
  const apple=url.pathname.endsWith('/token');
  return Response.json({access_token:'test-token',refresh_token:'test-refresh',expires_in:3600,token_type:'bearer',user:{id:apple?'apple-owner':'anonymous-owner',is_anonymous:!apple}});
 }}});
 const owners=Array.from({length:8},()=>anonymousOwner(client));
 const apple=anonymousOwner(client).then(async owner=>{
  assert.equal(owner,'anonymous-owner');
  const result=await client.auth.signInWithIdToken({provider:'apple',token:'test-apple-token'});
  assert.equal(result.error,null);
 });
 await signupStarted;
 await new Promise<void>(resolve=>setImmediate(resolve));
 const inFlightSignups=signups;release();
 assert.deepEqual(await Promise.all(owners),Array(8).fill('anonymous-owner'));
 await apple;
 assert.equal(inFlightSignups,1);assert.equal(signups,1);
 assert.equal(await anonymousOwner(client),'apple-owner');
 assert.equal(signups,1);
});

test('failed owner signup is shared then cleared for retry',async()=>{
 let signups=0;
 const client=createClient('https://retry-identity.invalid','test-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async()=>{
  signups++;
  if(signups===1)return Response.json({msg:'Signup unavailable',code:'signup_disabled'},{status:400});
  return Response.json({access_token:'test-token',refresh_token:'test-refresh',expires_in:3600,token_type:'bearer',user:{id:'retried-owner',is_anonymous:true}});
 }}});
 const failures=await Promise.allSettled(Array.from({length:4},()=>anonymousOwner(client)));
 assert.ok(failures.every(result=>result.status==='rejected'));
 assert.equal(signups,1);
 assert.equal(await anonymousOwner(client),'retried-owner');
 assert.equal(signups,2);
 assert.equal(await anonymousOwner(client),'retried-owner');
 assert.equal(signups,2);
 assert.equal(await anonymousOwner(null),null);
});

test('older backup restore leaves the reading balance alone',async()=>{
 const {remote,client}=archive();remote.history=[];
 const local={...empty,onboardingDone:true,ageConfirmed:true};
 const restored=await restoreBackup(local,client);
 assert.equal(restored.credits,local.credits);assert.deepEqual(restored.history,[]);
});

for(const teen of [false,true])test(`restore reconciles ${teen?'teen':'adult'} answers into distinct progress`,async()=>{
 const {remote,client}=archive(),deck=deckFor(teen),local={...empty,ageBand:teen?'teen' as const:'adult' as const};
 let original:AccountState=local;
 for(const ask of deck.slice(0,24))original=answerAsk(original,ask.id,ask.options[0]);
 await mirror({...original,backupOwner:remote.owner},client);
 remote.facts.self_bogus='Yes';remote.facts[selfKey(deck[24].id)]='Not an option';
 if(teen)remote.facts.self_date_idea='A cozy night in';
 let restored=await restoreBackup(local,client);
 assert.equal(asksOf(restored).seen.length,24);assert.equal(insightDue(asksOf(restored)),true);
 const next=nextAsk(restored,teen)!;
 restored=answerAsk(restored,next.id,next.options[0]);
 assert.equal(asksOf(restored).seen.length,25);assert.equal(bonusDue(asksOf(restored)),1);
 const insight={kind:'portrait' as const,title:'Portrait',text:'Reflection',at:'2026-10-09'};
 restored={...restored,asks:{...asksOf(restored),bonus:1,insights:[insight],skipped:[deck[0].id,deck[30].id]}};
 const again=await restoreBackup(restored,client);
 assert.equal(asksOf(again).seen.length,25);assert.equal(bonusDue(asksOf(again)),0);
 assert.deepEqual(asksOf(again).insights,[insight]);assert.deepEqual(asksOf(again).skipped,[deck[30].id]);
 assert.equal(again.credits,local.credits);
});

test('a session the server no longer knows is replaced, checked once per launch',async()=>{
 const saved=new Map<string,string>(),storage={getItem:(key:string)=>saved.get(key)??null,setItem:(key:string,value:string)=>void saved.set(key,value),removeItem:(key:string)=>void saved.delete(key)};
 let users=0,signups=0,expiresIn=3600,server:'ok'|'gone'|'offline'|'down'='ok';
 const launch=()=>createClient('https://reset.invalid','test-key',{auth:{storage,persistSession:true,autoRefreshToken:false},global:{fetch:async input=>{
  const url=new URL(String(input));
  if(url.pathname.endsWith('/user')){
   users++;if(server==='offline')throw new TypeError('Network request failed');
   if(server==='down')return Response.json({msg:'Internal error'},{status:500});
   return server==='gone'?Response.json({code:'user_not_found',msg:'User from sub claim in JWT does not exist'},{status:403}):Response.json({id:`owner-${signups}`,aud:'authenticated',is_anonymous:true});
  }
  if(url.searchParams.get('grant_type')==='refresh_token')return Response.json({code:'refresh_token_not_found',msg:'Invalid Refresh Token: Refresh Token Not Found'},{status:400});
  signups++;
  return Response.json({access_token:`token-${signups}`,refresh_token:'refresh',expires_in:expiresIn,token_type:'bearer',user:{id:`owner-${signups}`,aud:'authenticated',is_anonymous:true}});
 }}});
 assert.equal(await anonymousOwner(launch()),'owner-1');assert.equal(users,0);
 const relaunched=launch();
 assert.equal(await anonymousOwner(relaunched),'owner-1');assert.equal(await anonymousOwner(relaunched),'owner-1');assert.equal(users,1);
 server='offline';assert.equal(await anonymousOwner(launch()),'owner-1');assert.equal(signups,1);
 server='down';assert.equal(await anonymousOwner(launch()),'owner-1');assert.equal(signups,1);
 // The preview database was reset: the stored user is gone.
 server='gone';const reset=launch();
 assert.equal(await anonymousOwner(reset),'owner-2');assert.equal(await anonymousOwner(reset),'owner-2');assert.equal(signups,2);
 // Reset long enough ago that the access token expired and its refresh token is unknown.
 expiresIn=-60;assert.equal(await anonymousOwner(launch()),'owner-3');
 const checks=users;assert.equal(await anonymousOwner(launch()),'owner-4');assert.equal(users,checks);assert.equal(signups,4);
});

test('same-owner restore of larger, smaller and empty histories preserves earned ladder progress',async()=>{
 const {remote,client}=archive();
 remote.history=Array.from({length:20},(_,i)=>({...reading,id:`${i.toString(16).padStart(8,'0')}-1234-1234-1234-123456789abc`}));
 const local={...empty,backupOwner:remote.owner,ladder:{asked:3,opened:['about' as const]}};
 const restored=await restoreBackup(local,client);
 assert.equal(restored.ladder.asked,20);
 assert.deepEqual(restored.ladder.opened,['about']);
 const forgotten={...restored,history:[]};
 assert.equal(questionsAsked(forgotten),20);
 assert.equal(unlocked(forgotten,'library'),true);
 for(const count of [1,0]){
  remote.history=remote.history.slice(0,count);
  assert.equal((await restoreBackup(forgotten,client)).ladder.asked,20);
  assert.equal((await restoreBackup({...local,history:restored.history},client)).ladder.asked,20);
 }
});


test('the optional acquisition answer stays on-device when the real archive mirror runs',async()=>{
 const {remote,client}=archive();
 await mirror({...empty,backupOwner:remote.owner,heardFrom:'TikTok'},client);
 assert.ok(remote.bodies.length>0);
 assert.ok(!JSON.stringify(remote.bodies).includes('TikTok'));
 assert.equal((await restoreBackup(empty,client)).heardFrom,undefined);
});

// A server that honours the filters backup relies on, and a phone storage that survives restarts.
function backupServer(t:{after:(fn:()=>void)=>void}){
 const disk=new Map<string,string>();
 Object.assign(globalThis,{window:{localStorage:{getItem:(k:string)=>disk.get(k)??null,setItem:(k:string,v:string)=>void disk.set(k,v),removeItem:(k:string)=>void disk.delete(k)}}});
 t.after(()=>{delete (globalThis as any).window});
 const server={disk,owner:'owner-a',knowledge:new Map<string,any>(),rows:new Map<string,any>(),sent:[] as string[],requests:0,longestUrl:0,lose:-1};
 const client=createClient('https://backup.invalid','test-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input,init)=>{
  const url=new URL(String(input)),method=init?.method??'GET',query=(key:string)=>url.searchParams.getAll(key),owner=query('user_id')[0]?.slice(3),body=init?.body?JSON.parse(String(init.body)):null;
  server.requests++;server.longestUrl=Math.max(server.longestUrl,String(input).length);
  let answer:unknown=null;
  if(url.pathname.endsWith('knowledge')){
   if(method==='POST')server.knowledge.set(body.user_id,body);
   else{const row=server.knowledge.get(owner),match=row&&query('updated_at')[0]===`eq.${row.updated_at}`;if(match&&method==='PATCH')Object.assign(row,body);answer=match?[{updated_at:row.updated_at}]:[]}
  }else if(method==='POST')for(const row of body){server.sent.push(row.id);server.rows.set(`${row.user_id}/${row.id}`,row.payload)}
  else for(const key of server.rows.keys()){
   const [user,id]=key.split('/');
   if(user===owner&&query('id').every(f=>f.startsWith('not.in.')?!f.slice(8,-1).split(',').includes(id):f.startsWith('gt.')?id>f.slice(3):id<=f.slice(4)))server.rows.delete(key);
  }
  if(server.lose--===0)throw new TypeError('connection lost');
  return answer?Response.json(answer):new Response(null,{status:204});
 }}});
 client.auth.getSession=async()=>({data:{session:{user:{id:server.owner,is_anonymous:false},access_token:'test-token'} as Session},error:null});
 const stored=(owner:string)=>[...server.rows].filter(([key])=>key.startsWith(`${owner}/`)).map(([,payload])=>payload).sort((a,b)=>a.id<b.id?-1:1);
 return {server,upload:async(state:AccountState)=>{server.sent=[];server.requests=0;
  // A JSON round trip per upload stands in for an app restart: nothing may depend on what is still in memory.
  const phone=JSON.parse(JSON.stringify(state)) as AccountState;await mirror(phone,client);
  assert.deepEqual(stored(server.owner),[...phone.history].sort((a,b)=>a.id<b.id?-1:1));assert.deepEqual(server.knowledge.get(server.owner).facts,phone.facts);
  // Stamps are milliseconds; a real upload never fits two in one.
  await new Promise(resolve=>setTimeout(resolve,2));
 }};
}
const readingAt=(i:number)=>({...reading,id:`${(i*7919%65536).toString(16).padStart(8,'0')}-1234-1234-1234-123456789abc`});
const owned=(count:number,owner='owner-a'):AccountState=>({...empty,facts:{practice:'daily'},backupOwner:owner,history:Array.from({length:count},(_,i)=>readingAt(i))});

test('an upload sends only the readings that changed since the last confirmed one',async t=>{
 const {server,upload}=backupServer(t);let state=owned(365);
 await upload(state);assert.equal(server.sent.length,365);
 await upload({...state,reduceMotion:true});assert.deepEqual(server.sent,[]);assert.equal(server.requests,1);
 state={...state,history:[readingAt(400),...state.history]};await upload(state);assert.deepEqual(server.sent,[readingAt(400).id]);
 state={...state,history:state.history.map((p,i)=>i===5?{...p,outcome:'yes' as const}:p)};await upload(state);assert.deepEqual(server.sent,[state.history[5].id]);
 state={...state,history:state.history.slice(3)};await upload(state);assert.deepEqual(server.sent,[]);
 await upload({...state,facts:{},history:[]});assert.deepEqual(server.sent,[]);
});

test('any doubt about the server copy sends everything',async t=>{
 const {server,upload}=backupServer(t);const state=owned(4),more={...state,history:[readingAt(9),...state.history]};
 await upload(state);
 for(let lose=0;lose<2;lose++){server.lose=lose;await assert.rejects(upload(more));server.lose=-1;await upload(state);assert.equal(server.sent.length,4,`lost answer ${lose}`)}
 const thisPhone=server.disk.get('crystal-ball-uploaded')!;
 server.disk.clear();await upload(more);assert.equal(server.sent.length,5,'another or reinstalled phone');
 server.disk.set('crystal-ball-uploaded',thisPhone);await upload(state);assert.equal(server.sent.length,4,'the first phone again');
 for(const unreadable of ['{','null','{"owner":"owner-a"}']){server.disk.set('crystal-ball-uploaded',unreadable);await upload(state);assert.equal(server.sent.length,4,unreadable)}
 server.owner='owner-b';await upload(owned(2,'owner-b'));assert.equal(server.sent.length,2,'another account');
 server.owner='owner-a';await upload(state);assert.equal(server.sent.length,4,'back again');
 // One more full upload once a request that seemed lost can no longer arrive; then only changes again.
 const last=JSON.parse(server.disk.get('crystal-ball-uploaded')!);server.disk.set('crystal-ball-uploaded',JSON.stringify({...last,recheck:last.recheck-61000}));
 server.rows.delete(`owner-a/${readingAt(0).id}`);await upload(state);assert.equal(server.sent.length,4);
 await upload(more);assert.deepEqual(server.sent,[readingAt(9).id]);
});

test('everything is sent again a day after the last full upload, which repairs a server that silently differs',async t=>{
 const {server,upload}=backupServer(t),key='crystal-ball-uploaded',state=owned(4);
 const marker=()=>JSON.parse(server.disk.get(key)!),age=(ms:number)=>server.disk.set(key,JSON.stringify({...marker(),full:marker().full+ms,recheck:undefined}));
 await upload(state);age(-23*3600000);const full=marker().full;
 for(const history of [[readingAt(9),...state.history],state.history]){await upload({...state,history});assert.ok(server.sent.length<2);assert.equal(marker().full,full,'a small upload keeps the time of the last full one')}
 for(const ms of [-3600001,49*3600000]){
  age(ms);server.rows.delete(`owner-a/${readingAt(0).id}`);server.rows.set(`owner-a/${readingAt(8).id}`,readingAt(8));
  await upload(state);assert.equal(server.sent.length,4);assert.ok(Math.abs(Date.now()-marker().full)<60000);
  await upload(state);assert.deepEqual(server.sent,[]);
 }
 for(const damage of [{full:undefined},{full:'soon'},{full:null},{readings:true},{readings:1},{readings:[]}]){server.disk.set(key,JSON.stringify({...marker(),...damage}));await upload(state);assert.equal(server.sent.length,4,JSON.stringify(damage))}
});

test('removing readings from a large archive keeps every request URL under the server limit',async t=>{
 const {server,upload}=backupServer(t);
 for(const count of [0,1,150,151,300,1000]){await upload(owned(1000));await upload(owned(count));}
 assert.ok(server.longestUrl<8000,`${server.longestUrl}`);
});

test('changing archive owner clears device-only profile, ritual and asks',async()=>{
 const {remote,client}=archive(),[first,second]=deckFor(true);
 remote.facts={[selfKey(first.id)]:first.options[0]};
 const local:AccountState={...empty,backupOwner:'previous',birthday:'1995-06-15',sunSign:'gemini',ageBand:'adult',birthTime:'08:00',birthPlace:'Paris',moonSign:'leo',risingSign:'leo',whispers:[],ritual:(await import('../src/ritual')).emptyRitual(),asks:{seen:[second.id],skipped:[first.id],bonus:1,insights:[{kind:'portrait',title:'Private',text:'Old',at:'2026-10-09'}]}};
 const restored=await restoreBackup(local,client);
 assert.deepEqual(restored.asks,{seen:[first.id],skipped:[],bonus:0,insights:[]});
 assert.equal(restored.ageBand,null);assert.equal(restored.sunSign,null);
 for(const key of ['birthday','birthTime','birthPlace','moonSign','risingSign','whispers','ritual'] as const)assert.equal(restored[key],undefined,key);
});

test('an empty Apple archive never inherits consent, age or unlocked features from a previous owner',async()=>{
 const {remote,client}=archive();
 remote.facts={};remote.history=[];
 const local:AccountState={...empty,backupOwner:'previous',aiConsent:'cloudflare-deepinfra-v1',heardFrom:'TikTok',plusOffered:true,ladder:{asked:20,opened:['insight']},history:Array(5).fill(reading)};
 const restored=await restoreBackup(local,client);
 for(const state of [restored,restoreProfile(restored)]){
  assert.equal(state.aiConsent,undefined);assert.equal(state.ageConfirmed,false);assert.equal(canRead(state),false);
  assert.equal(state.onboardingDone,false);assert.equal(state.heardFrom,undefined);assert.equal(state.plusOffered,undefined);
  assert.deepEqual(state.ladder,{asked:0,opened:[]});assert.equal(unlocked(state,'insight'),false);
 }
 remote.history=[reading];
 assert.deepEqual((await restoreBackup(local,client)).ladder,{asked:1,opened:[]});
 const same=await restoreBackup({...local,backupOwner:remote.owner},client);
 assert.equal(same.aiConsent,local.aiConsent);assert.equal(canRead(same),true);assert.deepEqual(same.ladder,local.ladder);
});
