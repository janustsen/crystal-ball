import {createClient,isAuthRetryableFetchError,isAuthSessionMissingError,type SupabaseClient} from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {birthdayProfile,canRead} from './profile';
import {questionsAsked} from './ladder';
import type {AccountState,Prediction} from './types';
import {validFacts,validPrediction} from './backup';
import {askFor,asksOf,selfAnswers,teenSafe} from './ball-asks';
const url=process.env.EXPO_PUBLIC_SUPABASE_URL,key=process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
export const supabase=url&&key?createClient(url,key,{auth:{storage:AsyncStorage,persistSession:true,autoRefreshToken:true,detectSessionInUrl:false}}):null;
const pendingOwners=new WeakMap<SupabaseClient,Promise<string>>(),checkedOwners=new WeakSet<SupabaseClient>();
// A server database reset leaves the device holding a session for a user that no longer exists, so the stored
// session is checked once per launch and replaced by a new anonymous one when the server rejects it.
export async function anonymousOwner(client:SupabaseClient|null=supabase){
 if(!client)return null;
 let pending=pendingOwners.get(client);
 if(!pending){
  pending=(async()=>{
   // A refresh token the server rejects has already cleared the stored session.
   const {data,error}=await client.auth.getSession();if(error&&isAuthRetryableFetchError(error))throw error;
   if(data.session){
    if(checkedOwners.has(client))return data.session.user.id;
    const {error}=await client.auth.getUser();
    if(!error)checkedOwners.add(client);
    // Only a server that rejects the session replaces it; an outage keeps the owner and checks again next time.
    if(!error||!(isAuthSessionMissingError(error)||error.status===401||error.status===403))return data.session.user.id;
   }
   const result=await client.auth.signInAnonymously();
   if(result.error||!result.data.user)throw result.error||new Error('Anonymous session unavailable');
   checkedOwners.add(client);
   return result.data.user.id;
  })().finally(()=>pendingOwners.delete(client));
  pendingOwners.set(client,pending);
 }
 return pending;
}
// Metered requests carry the anonymous session; without Supabase (local preview) readings are counted on-device.
export async function authorization(client:SupabaseClient|null=supabase):Promise<Record<string,string>>{
 if(!client)return {};
 await anonymousOwner(client);
 const {data,error}=await client.auth.getSession();if(error)throw error;
 return data.session?{Authorization:`Bearer ${data.session.access_token}`}:{};
}
export async function restoreBackup(state:AccountState,client:SupabaseClient|null=supabase){
 if(!client)return state;
 const {data,error}=await client.auth.getSession();if(error)throw error;
 if(!data.session||data.session.user.is_anonymous)throw new Error('Sign in with Apple to restore.');
 const user_id=data.session.user.id;
 const facts=await client.from('knowledge').select('facts').eq('user_id',user_id).maybeSingle();
 if(facts.error)throw facts.error;
 if(!facts.data)throw new Error('No saved Apple backup was found.');
 // Page through the archive instead of silently stopping at Supabase's row limit.
 const history=[];
 for(let offset=0;;offset+=500){
  const result=await client.from('predictions').select('payload').eq('user_id',user_id).order('id').range(offset,offset+499);
  if(result.error)throw result.error;
  for(const row of result.data){if(!validPrediction(row.payload))throw new Error('Backup contains an unreadable reading.');history.push(row.payload)}
  if(result.data.length<500)break;
 }
 const remembered=facts.data?.facts??{};
 if(!validFacts(remembered))throw new Error('Backup contains unreadable facts.');
 history.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
 if(state.backupOwner!==user_id){
  state={...state,...birthdayProfile(),aiConsent:undefined,onboardingDone:false,onboardingBlocked:undefined,heardFrom:undefined,plusOffered:undefined,
   whispers:undefined,ritual:undefined,asks:undefined,history:[],ladder:{asked:0,opened:[]}};
 }
 const progress=asksOf(state),seen=[...new Set([...progress.seen,...selfAnswers(remembered,teenSafe(state)).map(({key})=>askFor(key)!.id)])];
 return {...state,facts:remembered,history,ladder:{...state.ladder,asked:Math.max(questionsAsked(state),history.length)},asks:{...progress,seen,skipped:progress.skipped.filter(id=>!seen.includes(id))},backupOwner:user_id,chartWeather:undefined};
}
// What the server confirmed at the end of the last finished upload: whose archive, its knowledge.updated_at, when everything was last sent, and a fingerprint of each reading.
type Uploaded={owner:string;at:string;full:number;recheck?:number;readings:Record<string,string>};
export const uploadedKey='crystal-ball-uploaded';
// A request that seemed lost can still reach the server, but not later than this: its own time limits are far shorter.
const lateRequestMs=60000,dayMs=86400000;
const fingerprints=new WeakMap<Prediction,string>();
// 53-bit cyrb53. Cached by object because readings are replaced, never edited in place.
function fingerprint(reading:Prediction){
 let print=fingerprints.get(reading);
 if(print===undefined){
  const text=JSON.stringify(reading);let a=0xdeadbeef,b=0x41c6ce57;
  for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);a=Math.imul(a^c,2654435761);b=Math.imul(b^c,1597334677)}
  a=Math.imul(a^a>>>16,2246822507)^Math.imul(b^b>>>13,3266489909);b=Math.imul(b^b>>>16,2246822507)^Math.imul(a^a>>>13,3266489909);
  fingerprints.set(reading,print=(4294967296*(2097151&b)+(a>>>0)).toString(36));
 }
 return print;
}
async function lastUploaded(owner:string):Promise<Uploaded|null>{
 try{const last=JSON.parse(await AsyncStorage.getItem(uploadedKey)??'null');return last?.owner===owner&&typeof last.at==='string'&&validFacts(last.readings)?last:null}catch{return null}
}
export async function mirror(state:AccountState,client:SupabaseClient|null=supabase){
 if(!client||!canRead(state))return;
 const {data,error}=await client.auth.getSession();if(error)throw error;
 const user_id=data.session?.user.id;
 if(!user_id||data.session?.user.is_anonymous||state.backupOwner!==user_id)throw new Error('Backup account changed. Sign in before uploading.');
 const readings=Object.fromEntries(state.history.map(p=>[p.id,fingerprint(p)]));
 const send=async(history:Prediction[])=>{if(history.length){const result=await client.from('predictions').upsert(history.map(p=>({id:p.id,user_id,payload:p,created_at:p.createdAt})),{onConflict:'user_id,id'});if(result.error)throw result.error;}};
 const removeOthers=async()=>{
  // The ids travel in the URL and the server rejects one over 8 KB, so each request covers one slice of the id range.
  const ids=state.history.map(p=>p.id.toLowerCase()).sort();
  for(let i=0;i===0||i<ids.length;i+=150){
   let removal=client.from('predictions').delete().eq('user_id',user_id);
   if(ids.length)removal=removal.not('id','in',`(${ids.slice(i,i+150).join(',')})`);
   if(i)removal=removal.gt('id',ids[i-1]);
   if(i+150<ids.length)removal=removal.lte('id',ids[i+149]);
   const removed=await removal;if(removed.error)throw removed.error;
  }
 };
 // Failing to save this only means the next upload sends everything.
 const finish=async(at:string,full:number,recheck?:number)=>{try{await AsyncStorage.setItem(uploadedKey,JSON.stringify({owner:user_id,at,full,recheck,readings} satisfies Uploaded))}catch{}};
 const last=await lastUploaded(user_id);let recheck:number|undefined=Date.now();
 if(last){
  // Every upload stamps updated_at first, so the stamp still being ours proves no other device and no unfinished upload has touched the archive.
  const at=new Date().toISOString(),held=await client.from('knowledge').update({facts:state.facts,updated_at:at}).eq('user_id',user_id).eq('updated_at',last.at).select('updated_at');
  if(held.error)throw held.error;
  if(held.data.length){
   const settled=!!last.recheck&&Math.abs(Date.now()-last.recheck)>lateRequestMs;recheck=settled?undefined:last.recheck;
   // A daily full upload repairs anything the stamp cannot reveal; a missing time or a clock change counts as old.
   if(!settled&&Number.isFinite(last.full)&&Math.abs(Date.now()-last.full)<=dayMs){
    const changed=state.history.filter(p=>last.readings[p.id]!==readings[p.id]),removed=Object.keys(last.readings).some(id=>!(id in readings));
    if(!changed.length&&!removed)return finish(at,last.full,recheck);
    await send(changed);if(removed)await removeOthers();
    const still=await client.from('knowledge').select('updated_at').eq('user_id',user_id).eq('updated_at',at);if(still.error)throw still.error;
    if(still.data.length)return finish(at,last.full,recheck);
    recheck=Date.now();
   }
  }
 }
 // Send everything. After a doubt (recheck), one more full upload follows once no late request can undo this one.
 const at=new Date().toISOString();
 const saved=await client.from('knowledge').upsert({user_id,facts:state.facts,updated_at:at});if(saved.error)throw saved.error;
 await send(state.history);await removeOthers();
 await finish(at,Date.parse(at),recheck);
}

// The admin and Apple keys remain on the Edge Function. The app sends only its session and fresh Apple code.
export class AccountDeletionRefused extends Error {}
export async function deleteAppleAccount(authorizationCode:string){
 if(!supabase||!url)throw new AccountDeletionRefused('Account deletion is not configured.');
 const response=await fetch(`${url}/functions/v1/delete-account`,{method:'POST',headers:{'Content-Type':'application/json',...await authorization()},body:JSON.stringify({authorizationCode}),signal:AbortSignal.timeout(60000)});
 const result=await response.json();
 if(!response.ok&&result.refused===true)throw new AccountDeletionRefused(result.error||'Account deletion was refused.');
 if(!response.ok||result.deleted!==true)throw new Error(result.error||'Account deletion did not finish.');
}

export async function forgetAccountSession(client:SupabaseClient|null=supabase){
 if(!client)return;
 await pendingOwners.get(client)?.catch(()=>{});
 const signedOut=await client.auth.signOut({scope:'local'});
 if(signedOut.error)throw signedOut.error;
 checkedOwners.delete(client);
}
