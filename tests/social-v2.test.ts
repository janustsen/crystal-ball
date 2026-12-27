import {appleFixture,nativeToken} from './apple-fixture';
import test from 'node:test';
import assert from 'node:assert/strict';
import {socialHandler} from '../server/social';
import {deliverSocialPushes} from '../server/social-push';
import type {ModelProvider,JsonSchema} from '../server/provider';

test('Circle question and forecast both pass teen moderation before a service receipt exists',async t=>{
 let saved=0,member=true,allow=true;
 const audiences:boolean[]=[];
 t.mock.method(globalThis,'fetch',async(input:unknown,init?:RequestInit)=>{
  const url=String(input);
  if(url.endsWith('/auth/v1/user'))return Response.json({id:'viewer'});
  if(url.includes('/social_profiles?'))return Response.json([{age_band:'adult'}]);
  if(url.includes('/circle_members?'))return Response.json(member?[{user_id:'viewer'}]:[]);
  if(url.includes('/circle_forecasts?'))return Response.json([]);
  if(url.endsWith('/circle_forecast_drafts')){saved++;return Response.json([{id:'receipt',...JSON.parse(String(init?.body))}]);}
  throw new Error(`Unexpected URL ${url}`);
 });
 const model:ModelProvider={async json<T>(_system:string,input:unknown,schema:JsonSchema){
  const properties=schema.properties as Record<string,unknown>;
  if('safe'in properties){audiences.push((input as {teenAudience:boolean}).teenAudience);return {safe:allow} as T;}
  if('headline'in properties)return {headline:'A shared creative project may bring a bright chapter.',days:14} as T;
  return {category:'allow'} as T;
 }};
 const env=(key:string)=>({SUPABASE_URL:'http://db.local',SUPABASE_SERVICE_ROLE_KEY:'fixture',...appleFixture}[key as keyof typeof appleFixture|'SUPABASE_URL'|'SUPABASE_SERVICE_ROLE_KEY']);
 const request=()=>new Request('http://local/social',{method:'POST',headers:{Authorization:'Bearer fixture'},body:JSON.stringify({action:'circle',circle:'00000000-0000-0000-0000-000000000001',question:'Will we learn a skill together?'})});
 const handle=socialHandler(env,model);
 assert.equal((await handle(request())).status,200);assert.equal(saved,1);assert.deepEqual(audiences,[true,true]);
 allow=false;assert.equal((await handle(request())).status,400);assert.equal(saved,1);
 member=false;const before=audiences.length;assert.equal((await handle(request())).status,400);assert.equal(audiences.length,before);
});

test('push worker sends only permitted generic messages and acknowledges accepted jobs',async()=>{
 const sent:Record<string,unknown>[]=[],finished:string[]=[];
 const env=(key:string)=>({SUPABASE_URL:'http://db.local',SUPABASE_SERVICE_ROLE_KEY:'fixture',...appleFixture}[key as keyof typeof appleFixture|'SUPABASE_URL'|'SUPABASE_SERVICE_ROLE_KEY']);
 const transport:typeof fetch=async(input,init)=>{
  const url=String(input),body=JSON.parse(String(init?.body));
  if(url.endsWith('/claim_sky_pushes'))return Response.json([]);
  if(url.endsWith('/claim_social_pushes'))return Response.json(['seal','invite','joined','forecast','vote'].map((kind,index)=>({id:String(index),kind,token:nativeToken,circle_id:'circle'})));
  if(url.endsWith('/finish_social_push')){finished.push(body.notification);return Response.json(null);}
  assert.equal(url,`https://api.sandbox.push.apple.com/3/device/${nativeToken}`);sent.push(body);return new Response(null,{status:200});
 };
 assert.deepEqual(await deliverSocialPushes(env,transport),{queued:5,accepted:5});
 assert.equal(sent.length,5);assert.equal(finished.length,5);
 assert.ok(sent.every(s=>!JSON.stringify(s).includes('question')));
});

test('failed push delivery remains retryable and never acknowledges a rejected ticket',async()=>{
 let finished=false;
 const transport:typeof fetch=async(input)=>{
  const url=String(input);
  if(url.endsWith('/claim_sky_pushes'))return Response.json([]);
  if(url.endsWith('claim_social_pushes'))return Response.json([{id:'job',kind:'invite',token:nativeToken,circle_id:'circle'}]);
  if(url.endsWith('finish_social_push')){finished=true;return Response.json(null);}
  return Response.json({reason:'TooManyRequests'},{status:429});
 };
 const result=await deliverSocialPushes(key=>({SUPABASE_URL:'http://db.local',SUPABASE_SERVICE_ROLE_KEY:'fixture',...appleFixture}[key as keyof typeof appleFixture|'SUPABASE_URL'|'SUPABASE_SERVICE_ROLE_KEY']),transport);
 assert.deepEqual(result,{queued:1,accepted:0});assert.equal(finished,false);
});


test('without retire_push, permanent APNs rejections stop retries without recording delivery',async()=>{
 const finished:string[]=[],sent:string[]=[],parked:unknown[]=[];
 const transport:typeof fetch=async(input,init)=>{
  const url=String(input);
  if(url.endsWith('/claim_sky_pushes'))return Response.json([{id:'gone',kind:'sky',token:'b'.repeat(64)}]);
  if(url.endsWith('/claim_social_pushes'))return Response.json([{id:'bad',kind:'seal',token:nativeToken},{id:'malformed',kind:'invite',token:'bad'}]);
  if(url.endsWith('/retire_push'))return Response.json({code:'PGRST202'},{status:404});
  if(url.includes('/finish_')){finished.push(url.split('/').at(-1)+':'+JSON.parse(String(init?.body)).notification);return new Response(null,{status:204})}
  if(init?.method==='PATCH'){
   const target=new URL(url);
   parked.push([target.pathname,Object.fromEntries(target.searchParams),JSON.parse(String(init.body))]);
   return new Response(null,{status:204});
  }
  sent.push(url);return new Response(null,{status:url.endsWith(nativeToken)?400:410});
 };
 const env=(key:string)=>({SUPABASE_URL:'http://db.local',SUPABASE_SERVICE_ROLE_KEY:'fixture',...appleFixture}[key as keyof typeof appleFixture|'SUPABASE_URL'|'SUPABASE_SERVICE_ROLE_KEY']);
 assert.deepEqual(await deliverSocialPushes(env,transport),{queued:3,accepted:0});
 assert.equal(sent.length,2);assert.deepEqual(finished,[]);
 assert.deepEqual(parked,['bad','malformed','gone'].map(id=>[id==='gone'?'/rest/v1/sky_pushes':'/rest/v1/social_notifications',
  {id:'eq.'+id,delivered_at:'is.null',claimed_until:'not.is.null'},{claimed_until:'infinity'}]));
});

test('retiring a job disables only its rejected device token',async()=>{
 const retired:unknown[]=[],other:string[]=[];
 const transport:typeof fetch=async(input,init)=>{
  const url=String(input);
  if(url.endsWith('/claim_sky_pushes'))return Response.json([]);
  if(url.endsWith('/claim_social_pushes'))return Response.json(['a','b','c'].map(id=>({id,kind:'invite',token:id.repeat(64)})));
  if(url.endsWith('/retire_push')){retired.push(JSON.parse(String(init?.body)));return Response.json(true)}
  if(url.startsWith('http://db.local'))other.push(url);
  return Response.json({reason:url.endsWith('a')?'BadDeviceToken':'BadPriority'},{status:url.endsWith('c')?410:400});
 };
 const env=(key:string)=>({SUPABASE_URL:'http://db.local',SUPABASE_SERVICE_ROLE_KEY:'fixture',...appleFixture}[key as keyof typeof appleFixture|'SUPABASE_URL'|'SUPABASE_SERVICE_ROLE_KEY']);
 assert.deepEqual(await deliverSocialPushes(env,transport),{queued:3,accepted:0});
 assert.deepEqual(other,[]);
 assert.deepEqual(retired,['a','b','c'].map(id=>({notification:id,kind:'invite',invalid_token:id==='b'?null:id.repeat(64)})));
});
