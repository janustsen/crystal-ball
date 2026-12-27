-- Replay on a populated database, then leave the normal migration pass a clean schema.
begin;
create temp view rpc_contract as
 select oid,proname,pg_get_function_arguments(oid) args,pg_get_function_result(oid) result,
        proowner,proacl,prosecdef,proconfig
 from pg_proc where pronamespace='public'::regnamespace;
create temp table previous_rpc as table rpc_contract;
insert into auth.users(id) select ('cc000000-0000-0000-0000-'||lpad(i::text,12,'0'))::uuid from generate_series(1,5) i;
insert into public.social_push_tokens(user_id,token,circle_push) values
 ('cc000000-0000-0000-0000-000000000002',repeat('cd',32),true),
 ('cc000000-0000-0000-0000-000000000001',repeat('ab',32),true);
insert into public.social_push_tokens(user_id,token,circle_push) values
 ('cc000000-0000-0000-0000-000000000003',repeat('Ab',32),false);
update public.social_push_tokens set token=repeat('AB',32) where user_id='cc000000-0000-0000-0000-000000000002';
-- A registers a device before B takes it over, then B opts out via the legacy RPC.
set local role authenticated;
set local request.jwt.claim.sub='cc000000-0000-0000-0000-000000000004';
select public.set_social_push(repeat('ef',32));
set local request.jwt.claim.sub='cc000000-0000-0000-0000-000000000005';
select public.set_social_push(repeat('EF',32));
select public.set_social_push(null);
reset role;
insert into public.circles(owner_id) values ('cc000000-0000-0000-0000-000000000004') returning id as circle,owner_id as account_a \gset
insert into public.circle_members(circle_id,user_id) values (:'circle',:'account_a');
insert into public.social_notifications(user_id,actor_id,circle_id,kind,reference_id)
 values (:'account_a','cc000000-0000-0000-0000-000000000005',:'circle','joined',gen_random_uuid());
\ir ../supabase/migrations/202612260010_social_rpc_hardening.sql
do $$
begin
 if (select count(*) from previous_rpc)<>64 or exists(table previous_rpc except table rpc_contract) then
  raise exception 'Existing public RPC count, OIDs, arguments, results, permissions or security settings changed';
 end if;
 if (select count(*) from public.social_push_tokens where lower(token)=repeat('ab',32))<>1
    or not exists(select from public.social_push_tokens where user_id='cc000000-0000-0000-0000-000000000002'
                   and token=repeat('ab',32) and circle_push) then
  raise exception 'Expected one normalized registration owned by the latest account';
 end if;
 if exists(select from public.claim_social_pushes()) then
  raise exception 'Account A received a push after account B opted out';
 end if;
 if exists(select from public.social_push_tokens where lower(token)=repeat('ef',32)) then
  raise exception 'Opted-out device retained a registration';
 end if;
 begin
  insert into public.social_push_tokens(user_id,token) values ('cc000000-0000-0000-0000-000000000001',repeat('AB',32));
  raise exception 'Case-variant APNs duplicate accepted';
 exception when check_violation or unique_violation then null;
 end;
end;
$$;
rollback;
\echo 'PASS: populated APNs upgrade, latest-owner opt-out and 64 public RPC contracts including OIDs and grants'
