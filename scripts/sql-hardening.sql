\set QUIET 1
begin;
select proof.assert((select relrowsecurity from pg_class where oid='public.star_blocks'::regclass),'star blocks use RLS');
select proof.assert(not has_function_privilege('anon','public.retire_push(uuid,text,text)','execute')
 and not has_function_privilege('authenticated','social_private.star_blocked(uuid,uuid)','execute')
 and not has_function_privilege('authenticated','social_private.register_push(text,boolean)','execute'),'private helpers are not exposed');
insert into auth.users(id,is_anonymous)
 select ('af000000-0000-0000-0000-'||lpad(i::text,12,'0'))::uuid,i between 2 and 4 from generate_series(1,9) i;
insert into public.social_profiles(user_id,age_band,handle,packs)
 select id,'adult','proof_'||right(id::text,2),50 from auth.users where id::text like 'af000000%';
insert into public.social_drafts(id,user_id,kind,theme,wording)
 select user_id,user_id,'star','growth','A new question about tomorrow.' from public.social_profiles where handle like 'proof%';
insert into public.sky_stars(id,user_id,draft_id,theme,wording)
 select id,user_id,id,theme,wording from public.social_drafts where id::text like 'af000000%';
insert into public.circles(id,owner_id) values
 ('af100000-0000-0000-0000-000000000001','af000000-0000-0000-0000-000000000001'),
 ('af100000-0000-0000-0000-000000000002','af000000-0000-0000-0000-000000000001');
insert into public.circle_members(circle_id,user_id,joined_at)
 select c.id,p.user_id,now()-case when right(c.id::text,1)='2' then interval '2 days' else interval '1 day' end
 from public.circles c cross join public.social_profiles p where c.id::text like 'af100000%' and p.handle in ('proof_01','proof_02');
set role authenticated;
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000002';
savepoint identified_block;
select proof.assert(exists(select from public.tonights_sky() where id='af000000-0000-0000-0000-000000000001'),'star visible before handle block');
select public.block_handle('proof_01');
select proof.assert(not exists(select from public.search_handles('proof_01')),'handle block applied');
select proof.assert(exists(select from public.tonights_sky() where id='af000000-0000-0000-0000-000000000001'),'handle block cannot identify anonymous author');
select public.resonate('af000000-0000-0000-0000-000000000001');
rollback to identified_block;
select public.block_person(star=>'af000000-0000-0000-0000-000000000001');
select proof.assert(exists(select from public.search_handles('proof_01')),'anonymous block preserves handle visibility');
select proof.assert(exists(select from public.circle_people() where user_id='af000000-0000-0000-0000-000000000001'),'anonymous block preserves Circle visibility');
select proof.assert(not exists(select from public.tonights_sky() where id='af000000-0000-0000-0000-000000000001'),'blocked stars disappear');
select proof.reject('select * from public.star_blocks','42501');
select proof.reject($q$select public.retire_push(gen_random_uuid(),'joined',null)$q$,'42501');
select public.report_star('af000000-0000-0000-0000-000000000005');
select proof.assert(not exists(select from public.tonights_sky() where id='af000000-0000-0000-0000-000000000005'),'anonymous report hides locally');
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000003';
select public.report_star('af000000-0000-0000-0000-000000000005');
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000004';
select public.report_star('af000000-0000-0000-0000-000000000005');
select public.report_star(('af000000-0000-0000-0000-'||lpad(i::text,12,'0'))::uuid) from generate_series(6,9) i;
select public.report_star('af000000-0000-0000-0000-000000000005');
select proof.reject($q$select public.report_star('af000000-0000-0000-0000-000000000001')$q$,'P0001');
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000001';
select proof.assert(exists(select from public.tonights_sky() where id='af000000-0000-0000-0000-000000000005'),'three anonymous accounts cannot hide for others');

select public.set_school('sfusd-lowell');
set role service_role;
select proof.assert((select school_id is not null from public.sky_omen_targets('2026-10-09') limit 1),'populated schools precede Circles');
select proof.assert((select array_agg(circle_id order by ordinality)=array['af100000-0000-0000-0000-000000000002'::uuid,'af100000-0000-0000-0000-000000000001']
 from public.sky_omen_targets('2026-10-09') with ordinality where circle_id::text like 'af100000%'),'oldest shared Circle first');
select public.sync_social_profile(auth.uid(),'teen',null);
select proof.assert((select age_band<>'teen' from public.social_profiles where user_id=auth.uid()),'adult cannot become teen');
select public.sync_social_profile(auth.uid(),null,null);
select public.sync_social_profile(auth.uid(),'teen',null);
select proof.assert((select age_band<>'teen' from public.social_profiles where user_id=auth.uid()),'unknown cannot reset adult history');
do $$
declare item record;
begin
 for item in select * from (values ('plan',6),('social:draft',4),('social:circle',2)) quotas(action,cap) loop
  for i in 1..item.cap loop perform public.admit_ai_request(auth.uid(),item.action); end loop;
  perform proof.reject(format('select public.admit_ai_request(auth.uid(),%L)',item.action),'P0001');
 end loop;
 perform public.admit_ai_request(auth.uid(),'predict');
end;
$$;
reset role;
update public.social_profiles set plus_until=now()+interval '1 day' where user_id=auth.uid();
set role service_role;
select public.admit_ai_request(auth.uid(),'plan');
select public.admit_ai_request(auth.uid(),'social:draft');
select public.admit_ai_request(auth.uid(),'social:circle');

set role authenticated;
select public.set_social_push(repeat('a',64));
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000002';
select public.set_sky_push(true,repeat('a',64));
reset role;
select proof.assert((select user_id=auth.uid() and not circle_push from public.social_push_tokens where token=repeat('a',64)),'Sky registration moves token without Circle consent');
set role authenticated;
select public.set_sky_push(false);
reset role;
select proof.assert(not exists(select from public.social_push_tokens where user_id=auth.uid()),'last Sky opt-out removes token');
set role authenticated;
select public.set_sky_push(true,repeat('b',64));
set request.jwt.claim.sub='af000000-0000-0000-0000-000000000001';
select public.set_social_push(repeat('b',64));
reset role;
select proof.assert((select user_id=auth.uid() and circle_push from public.social_push_tokens where token=repeat('b',64)),'Circle registration moves token');
set role authenticated;
select public.set_social_push(null);
reset role;
select proof.assert(not exists(select from public.social_push_tokens where user_id=auth.uid()),'last Circle opt-out removes token');
select public.set_social_push(repeat('c',64));
update public.social_notifications set deliver_after=now()-interval '24 hours' where user_id=auth.uid();
select proof.assert(not exists(select from public.claim_social_pushes() where token=repeat('c',64)),'expired pushes are never claimed');
update public.social_notifications set deliver_after=now() where user_id=auth.uid();
savepoint interrupted_worker;
insert into public.social_notifications(user_id,actor_id,circle_id,kind,reference_id)
 select auth.uid(),'af000000-0000-0000-0000-000000000002','af100000-0000-0000-0000-000000000001','joined',gen_random_uuid()
 from generate_series(1,101);
set role service_role;
select proof.assert((select count(*)=1 from public.claim_social_pushes()),'worker leases one social job within its send window');
update public.social_notifications set claimed_until=now()-interval '1 second',next_attempt_at=now() where claimed_until is not null;
select proof.assert((select count(*)=1 from public.claim_social_pushes()),'worker can restart after lease expiry');
select proof.assert((select sum(attempts)=2 and count(*) filter(where attempts=0)>=100 from public.social_notifications where user_id=auth.uid()),'interrupted worker leaves the queue tail untouched');
rollback to interrupted_worker;
set role service_role;
select id as job from public.claim_social_pushes() where token=repeat('c',64) order by id limit 1 \gset
select proof.assert((select attempts=1 and next_attempt_at=now()+interval '5 minutes' from public.social_notifications where id=:'job'),'first social retry delay');
update public.social_notifications set claimed_until=null where id=:'job';
savepoint backoff;
select proof.assert(not exists(select from public.claim_social_pushes() where id=:'job'),'released social lease still backs off');
update public.social_notifications set next_attempt_at=now(),attempts=4 where id=:'job';
select proof.assert(exists(select from public.claim_social_pushes() where id=:'job'),'fifth claim allowed');
select proof.assert((select attempts=5 and next_attempt_at=now()+interval '80 minutes' from public.social_notifications where id=:'job'),'social exponential backoff');
update public.social_notifications set claimed_until=null,next_attempt_at=now() where id=:'job';
select proof.assert(not exists(select from public.claim_social_pushes() where id=:'job'),'sixth claim denied');
rollback to backoff;
select id as rejected from public.claim_social_pushes() where token=repeat('c',64) and kind='joined' limit 1 \gset
set role authenticated;
select public.set_social_push(repeat('d',64));
set role service_role;
select proof.assert(public.retire_push(:'rejected','joined',repeat('c',64)),'retire claimed social push');
select proof.assert((select attempts=1 and next_attempt_at='infinity' and delivered_at is null from public.social_notifications where id=:'rejected'),'permanent rejection does not invent deliveries or retries');
select proof.assert(not public.retire_push(:'rejected','joined',repeat('d',64)),'replayed retirement cannot delete a replacement');
select proof.assert(exists(select from public.social_push_tokens where user_id=auth.uid() and token=repeat('d',64)),'stale rejection preserves replacement token');
insert into public.sky_pushes(user_id,week,attempts,claimed_until) values(auth.uid(),current_date,1,now()+interval '5 minutes') returning id as sky_job \gset
select public.retire_push(:'sky_job','sky',repeat('d',64));
select proof.assert(not exists(select from public.social_push_tokens where user_id=auth.uid()),'invalid token removed');
select proof.assert((select attempts=1 and next_attempt_at='infinity' and delivered_at is null from public.sky_pushes where id=:'sky_job'),'rejected Sky push retires without recording delivery');
rollback;
\echo 'PASS: anonymous isolation, reporting, age history, ordering, daily AI limits, token ownership and bounded retries'
