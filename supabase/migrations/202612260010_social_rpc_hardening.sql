-- Anonymous author blocks must never affect identified social surfaces.
create table public.star_blocks(
 user_id uuid not null references auth.users on delete cascade,
 blocked_id uuid not null references auth.users on delete cascade,
 primary key(user_id,blocked_id),check(user_id<>blocked_id)
);
alter table public.star_blocks enable row level security;
revoke all on public.star_blocks from public,anon,authenticated;

create function social_private.star_blocked(author uuid,viewer uuid) returns boolean
 language sql stable set search_path='' as $$
 select exists(select 1 from public.star_blocks where (user_id=viewer and blocked_id=author) or (user_id=author and blocked_id=viewer));
$$;
revoke all on function social_private.star_blocked(uuid,uuid) from public,anon,authenticated;

create or replace function public.block_person(star uuid default null,member uuid default null) returns void
 language plpgsql security definer set search_path = '' as $$
 declare person uuid;
 begin
  if auth.uid() is null then raise exception 'Sign in anonymously first'; end if;
  if star is not null then select user_id into person from public.sky_stars where id=star;
  elsif exists(select 1 from public.circle_members where user_id=member and social_private.member(circle_id)) then person:=member;
  end if;
  if person is null or person=auth.uid() then raise exception 'This person cannot be blocked'; end if;
  if star is not null then
   insert into public.star_blocks values(auth.uid(),person) on conflict do nothing;
  else
   insert into public.social_blocks values(auth.uid(),person) on conflict do nothing;
  end if;
 end;
$$;

create or replace function public.tonights_sky(my_school boolean default false) returns table(id uuid,theme text,wording text,resonances bigint,resonated boolean,mine boolean)
 language sql stable security definer set search_path = '' as $$
 select s.id,s.theme,s.wording,count(r.user_id),coalesce(bool_or(r.user_id=auth.uid()),false),s.user_id=auth.uid()
 from public.sky_stars s left join public.sky_resonances r on r.star_id=s.id
 and not social_private.star_blocked(s.user_id,r.user_id)
 where auth.uid() is not null and s.day=(now() at time zone 'UTC')::date
 and (not coalesce(my_school,false) or exists(
  select 1 from public.social_profiles author join public.social_profiles viewer on viewer.school_id=author.school_id
  where author.user_id=s.user_id and viewer.user_id=auth.uid()))
 and not s.withdrawn and not social_private.star_blocked(s.user_id,auth.uid())
 and not exists(
  select 1 from public.star_reports reports join auth.users u on u.id=reports.user_id
  where reports.star_id=s.id and not social_private.star_blocked(s.user_id,reports.user_id)
  having count(*) filter(where u.is_anonymous is false)>=3
   or bool_or(reports.user_id=auth.uid() and u.is_anonymous is not false))
 group by s.id order by s.id limit 200;
$$;

create or replace function public.resonate(star uuid) returns void
 language plpgsql security definer set search_path = '' as $$
 begin
  if auth.uid() is null then raise exception 'Sign in anonymously first'; end if;
  if not exists(select 1 from public.sky_stars where id=star and day=(now() at time zone 'UTC')::date and not social_private.star_blocked(user_id,auth.uid())) then raise exception 'This star has faded'; end if;
  insert into public.sky_resonances values(star,auth.uid()) on conflict do nothing;
 end;
$$;

create index star_reports_by_reporter on public.star_reports(user_id,star_id);

create or replace function public.report_star(star uuid) returns void
 language plpgsql security definer set search_path = '' as $$
 begin
  if auth.uid() is null then raise exception 'Sign in anonymously first'; end if;
  if not exists(select 1 from public.sky_stars where id=star and day=(now() at time zone 'UTC')::date
   and not social_private.star_blocked(user_id,auth.uid())) then raise exception 'This star is unavailable'; end if;
  insert into public.social_profiles(user_id) values(auth.uid()) on conflict do nothing;
  perform 1 from public.social_profiles where user_id=auth.uid() for update;
  if exists(select 1 from public.star_reports where user_id=auth.uid() and star_id=star) then return; end if;
  if (select count(*) from public.star_reports r join public.sky_stars s on s.id=r.star_id
      where r.user_id=auth.uid() and s.day=(now() at time zone 'UTC')::date)>=5 then
   raise exception 'Daily report limit reached';
  end if;
  insert into public.star_reports values(star,auth.uid()) on conflict do nothing;
 end;
$$;

-- Clearing a school is always allowed, but cannot reset the selection cooldown.
alter table public.social_profiles add column school_changed_at timestamptz,
 add column was_adult boolean not null default false;

create or replace function public.set_school(chosen_school text) returns void
 language plpgsql security definer set search_path = '' as $$
 begin
  if auth.uid() is null then raise exception 'Sign in anonymously first'; end if;
  insert into public.social_profiles as p(user_id,school_id,school_changed_at)
   values(auth.uid(),chosen_school,case when chosen_school is not null then now() end)
  on conflict(user_id) do update set school_id=excluded.school_id,
   school_changed_at=case when p.school_id is not distinct from chosen_school then p.school_changed_at
    when chosen_school is null then coalesce(p.school_changed_at,now()) else now() end
  where chosen_school is null or p.school_id=chosen_school or p.school_changed_at is null
   or p.school_changed_at<=now()-interval '30 days';
  if not found then raise exception 'School can be changed once every 30 days'; end if;
 end;
$$;

create or replace function public.sync_social_profile(viewer uuid,band text,sign text,mock_plus boolean default null) returns void
 language sql security definer set search_path = '' as $$
 insert into public.social_profiles(user_id,age_band,sun_sign,plus) values(viewer,coalesce(band,'unknown'),sign,coalesce(mock_plus,false))
 on conflict(user_id) do update set was_adult=social_profiles.was_adult or social_profiles.age_band='adult',
 age_band=case when excluded.age_band='teen' and (social_profiles.age_band='adult' or social_profiles.was_adult)
  then social_profiles.age_band else excluded.age_band end,
 sun_sign=excluded.sun_sign,
 friends_can_ask=case when excluded.age_band='adult' then social_profiles.friends_can_ask else false end,
 plus=coalesce(mock_plus,social_profiles.plus);
$$;

create or replace function public.search_handles(prefix text) returns table(handle text,display_name text,avatar text)
 language sql stable security definer set search_path='' as $$
 select p.handle,p.display_name,p.avatar from public.social_profiles p
 cross join (select lower(ltrim(trim(prefix),'@')) as normalized) q
 where length(q.normalized)>=2 and starts_with(p.handle,q.normalized) and social_private.discoverable(p.user_id)
 order by p.handle limit 20;
$$;

-- Retain quota and cooldown history when the last member leaves. Orphans are never actionable.
alter table public.circle_requests
 drop constraint circle_requests_circle_id_fkey,
 alter column circle_id drop not null,
 add foreign key(circle_id) references public.circles on delete set null,
 add column declined_at timestamptz;
update public.circle_requests set declined_at=created_at where status='declined';
create index circle_requests_by_sender on public.circle_requests(sender_id,created_at);

create or replace function public.circle_inbox() returns table(id uuid,circle_id uuid,handle text,display_name text,avatar text)
 language sql stable security definer set search_path='' as $$
 select r.id,r.circle_id,p.handle,p.display_name,p.avatar from public.circle_requests r join public.social_profiles p on p.user_id=r.sender_id
 where r.recipient_id=auth.uid() and r.circle_id is not null and r.status='pending' and r.expires_at>now() and not social_private.blocked(r.sender_id);
$$;

create or replace function public.answer_circle_invite(request_id uuid,accept boolean) returns void
 language plpgsql security definer set search_path='' as $$
 declare invitation public.circle_requests; target uuid;
 begin
  select circle_id into target from public.circle_requests where id=request_id and recipient_id=auth.uid();
  if target is null then raise exception 'This invitation is unavailable'; end if;
  insert into public.social_profiles(user_id) values(auth.uid()) on conflict do nothing;
  perform 1 from public.social_profiles where user_id=auth.uid() for update;
  perform 1 from public.circles where id=target for update;
  select * into invitation from public.circle_requests where id=request_id and circle_id=target and recipient_id=auth.uid() and status='pending' and expires_at>now() for update;
  if invitation.id is null or social_private.blocked(invitation.sender_id) then raise exception 'This invitation is unavailable'; end if;
  if accept then
   if not exists(select 1 from public.circles where id=invitation.circle_id and owner_id=invitation.sender_id) or exists(select 1 from public.circle_members where circle_id=invitation.circle_id and social_private.blocked(user_id)) then raise exception 'This invitation is unavailable'; end if;
   insert into public.circle_members(circle_id,user_id) values(invitation.circle_id,auth.uid());
  end if;
  update public.circle_requests set status=case when accept then 'accepted' else 'declined' end,
   declined_at=case when accept then null else now() end where id=request_id;
 end;
$$;

create or replace function public.request_circle_invite(target uuid,target_handle text) returns void
 language plpgsql security definer set search_path='' as $$
 declare person uuid; request_id uuid;
 begin
  perform 1 from public.social_profiles where user_id=auth.uid() and handle is not null for update;
  if not found then raise exception 'Choose your handle first'; end if;
  perform 1 from public.circles where id=target and owner_id=auth.uid() for update;
  if not found then raise exception 'Only the owner can invite'; end if;
  select user_id into person from public.social_profiles where handle=target_handle and social_private.discoverable(user_id);
  if person is null or exists(select 1 from public.circle_members where circle_id=target and user_id=person) then raise exception 'This person is unavailable'; end if;
  if (select count(*) from public.circle_requests where sender_id=auth.uid() and created_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')>=20 then raise exception 'You have sent 20 invites today'; end if;
  if exists(select 1 from public.circle_requests where sender_id=auth.uid() and recipient_id=person
   and declined_at>now()-interval '24 hours') then
   raise exception 'This person is unavailable';
  end if;
  update public.circle_requests set status='declined' where circle_id=target and recipient_id=person and status='pending' and expires_at<=now();
  insert into public.circle_requests(circle_id,sender_id,recipient_id) values(target,auth.uid(),person) returning id into request_id;
  insert into public.social_notifications(user_id,actor_id,circle_id,kind,reference_id) values(person,auth.uid(),target,'invite',request_id);
 end;
$$;

-- The server supplies the verified viewer. Only scheduled Sky can use global capacity
-- without a daily viewer limit. Unmarked calls without a viewer share a bounded allowance.
create function social_private.ai_viewer() returns uuid language sql stable set search_path='' as $$
 select coalesce(auth.uid(),(nullif(current_setting('request.headers',true),'')::jsonb->>'x-crystal-viewer')::uuid);
$$;
create function social_private.is_sky_call() returns boolean language sql stable set search_path='' as $$
 select current_setting('role')='service_role' and auth.uid() is null
  and not (headers ? 'x-crystal-viewer') and lower(btrim(coalesce(headers->>'x-crystal-caller',''),E' \t\r\n'))='sky'
 from (select nullif(current_setting('request.headers',true),'')::jsonb as headers) request;
$$;
revoke all on function social_private.ai_viewer(),social_private.is_sky_call() from public,anon,authenticated;
alter table public.ai_spend_reservations add column user_id uuid references auth.users on delete set null,
 add column day date, add column system_sky boolean not null default false;
alter table public.ai_neuron_reservations add column user_id uuid references auth.users on delete set null,
 add column system_sky boolean not null default false;
create index ai_spend_by_viewer on public.ai_spend_reservations(day,user_id);
create index ai_neurons_by_viewer on public.ai_neuron_reservations(day,user_id);

create or replace function public.reserve_ai_spend(reservation uuid,amount bigint) returns uuid
 language plpgsql security definer set search_path='' as $$
 declare target date:=date_trunc('month',now() at time zone 'UTC')::date; total public.ai_monthly_spend; viewer uuid:=social_private.ai_viewer();
  sky boolean:=social_private.is_sky_call();
  today date:=(now() at time zone 'UTC')::date;
 begin
  if amount is null or amount<=0 or amount>39591600 then raise exception 'Invalid AI reservation'; end if;
  -- No inference may straddle the billing month (attempts time out within 90s).
  if now() at time zone 'UTC'>=target+interval '1 month'-interval '5 minutes' then raise exception 'AI monthly budget reached'; end if;
  insert into public.ai_monthly_spend(month) values(target) on conflict do nothing;
  select * into total from public.ai_monthly_spend where month=target for update;
  if total.reserved+total.actual+amount>25000000000 then raise exception 'AI monthly budget reached'; end if;
  -- The monthly row lock serializes the daily check and insert, including the first hold.
  if not sky and (select coalesce(sum(coalesce(actual,reserved)),0) from public.ai_spend_reservations
      where day=today and not system_sky and user_id is not distinct from viewer)+amount>250000000 then
   raise exception 'AI daily quota reached';
  end if;
  insert into public.ai_spend_reservations(id,month,reserved,user_id,day,system_sky) values(reservation,target,amount,viewer,today,sky);
  update public.ai_monthly_spend set reserved=ai_monthly_spend.reserved+amount where month=target;
  return reservation;
 end;
$$;

create or replace function public.reserve_ai_neurons(reservation uuid,account text,amount bigint) returns uuid
 language plpgsql security definer set search_path='' as $$
 declare target date:=(now() at time zone 'UTC')::date; total public.ai_daily_neurons; viewer uuid:=social_private.ai_viewer();
  sky boolean:=social_private.is_sky_call();
 begin
  if account is null or account !~ '^[a-f0-9]{32}$' or amount is null or amount<=0 or amount>885798000 then raise exception 'Invalid neuron reservation'; end if;
  -- A 90-second attempt must finish before the provider resets at midnight UTC.
  if now() at time zone 'UTC'>=target+interval '1 day'-interval '5 minutes' then return null; end if;
  insert into public.ai_daily_neurons(account,day) values(account,target) on conflict do nothing;
  select * into total from public.ai_daily_neurons n where n.provider='cloudflare' and n.account=reserve_ai_neurons.account and n.day=target for update;
  if total.reserved+total.actual+amount>10000000000 then return null; end if;
  -- A viewer's allowance spans provider accounts, whose global ledger rows lock separately.
  if not sky then
   perform pg_advisory_xact_lock(hashtextextended(coalesce(viewer::text,'system'),1));
   if (select coalesce(sum(coalesce(actual,reserved)),0) from public.ai_neuron_reservations
       where day=target and not system_sky and user_id is not distinct from viewer)+amount>2000000000 then return null; end if;
  end if;
  insert into public.ai_neuron_reservations(id,account,day,reserved,user_id,system_sky) values(reservation,account,target,amount,viewer,sky);
  update public.ai_daily_neurons n set reserved=n.reserved+amount where n.provider='cloudflare' and n.account=reserve_ai_neurons.account and n.day=target;
  return reservation;
 end;
$$;

-- Only actions that charge a reading scale with starter questions and packs.
create or replace function public.admit_ai_request(viewer uuid,action text) returns void
 language plpgsql security definer set search_path='' as $$
 declare b jsonb; slots integer; daily integer; allowance integer; bucket text; used integer;
 begin
  -- reading_balance locks the profile, serializing admission against entitlement and reading charges.
  b:=public.reading_balance(viewer);
  daily:=case when (b->>'plus')::boolean then 10 else 1 end;
  slots:=(b->>'used')::integer+(b->>'packs')::integer+case
   when (b->>'plus')::boolean then greatest(0,10-(b->>'used')::integer)
   when (b->>'starter')::integer>0 then (b->>'starter')::integer
   else greatest(0,1-(b->>'used')::integer) end;
  case
   when action in ('predict','bond','social:friend') then bucket:='reading'; allowance:=2*slots;
   when action='social:circle' then bucket:='circle'; allowance:=2*daily;
   when action='plan' then bucket:='plan'; allowance:=6*daily;
   when action='social:draft' then bucket:='draft'; allowance:=4*daily;
   when action='omen' then bucket:='omen'; allowance:=2;
   when action='insight' then bucket:='insight'; allowance:=3;
   when action='chart' then bucket:='chart'; allowance:=2;
   when action='year' then bucket:='year'; allowance:=2;
   else raise exception 'Unknown AI action';
  end case;
  insert into public.ai_daily_requests(user_id,day,category,requests)
   values(viewer,(now() at time zone 'UTC')::date,bucket,1)
   on conflict(user_id,day,category) do update set requests=ai_daily_requests.requests+1
   returning requests into used;
  if used>allowance then raise exception 'AI daily quota reached'; end if;
 end;
$$;

-- Ignore unknown clocks as before, including previously accepted POSIX offsets.
update public.social_profiles p set time_zone=null where p.time_zone is not null and not exists(
 select 1 from pg_catalog.pg_timezone_names z where z.name=p.time_zone and z.utc_offset between interval '-12 hours' and interval '14 hours');

create or replace function public.open_sky(zone text) returns table(week date,school_id text,circle_id uuid,omen text)
 language plpgsql security definer set search_path='' as $$
 declare saved text;
 begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if zone is not null and exists(select 1 from pg_catalog.pg_timezone_names z
    where z.name=zone and z.utc_offset between interval '-12 hours' and interval '14 hours') then
   insert into public.social_profiles(user_id,time_zone) values(auth.uid(),zone)
    on conflict(user_id) do update set time_zone=excluded.time_zone;
  end if;
  select p.time_zone into saved from public.social_profiles p where p.user_id=auth.uid();
  return query select o.week,o.school_id,o.circle_id,o.omen from social_private.sky_omens_for(auth.uid(),social_private.sky_week(coalesce(saved,'UTC'),now())) o;
 end;
$$;

create or replace function public.sky_omen_targets(target_week date) returns table(school_id text,circle_id uuid)
 language sql stable security definer set search_path='' as $$
 select t.school,t.circle from (
  select s.id as school,null::uuid as circle,null::timestamptz as oldest,null::bigint as members from public.schools s
  where exists(select 1 from public.social_profiles p where p.school_id=s.id)
   and not exists(select 1 from public.sky_omens o where o.week=target_week and o.school_id=s.id)
  union all
  select null,m.circle_id,min(m.joined_at),count(*) from public.circle_members m
  where not exists(select 1 from public.sky_omens o where o.week=target_week and o.circle_id=m.circle_id)
  group by m.circle_id having count(*)>=2
 ) t order by t.school nulls last,t.oldest,t.members desc,t.circle limit 500;
$$;

-- A token belongs to one account. Serialize registrations for the same APNs device.
alter table public.social_push_tokens add constraint normalized_apns_token check(token=lower(token)) not valid;
-- Legacy rows have no updated_at. Prefer commit time when tracked, then transaction age and row order.
with ranked as (
 select user_id,row_number() over(partition by lower(token) order by
  case when current_setting('track_commit_timestamp')='on' then pg_xact_commit_timestamp(xmin) end desc nulls last,
  age(xmin),cmin::text::bigint desc,ctid desc) as position
 from public.social_push_tokens
)
delete from public.social_push_tokens t using ranked r where t.user_id=r.user_id and r.position>1;
-- Resolve ownership before honoring opt-outs so an older account cannot regain the device.
delete from public.social_push_tokens t where not t.circle_push
 and not exists(select 1 from public.social_profiles p where p.user_id=t.user_id and p.sky_push);
update public.social_push_tokens set token=lower(token) where token<>lower(token);
alter table public.social_push_tokens validate constraint normalized_apns_token;

create function social_private.register_push(push_token text,enable_circle boolean) returns void
 language plpgsql set search_path='' as $$
 begin
  perform pg_advisory_xact_lock(hashtextextended(lower(push_token),0));
  delete from public.social_push_tokens where token=lower(push_token) and user_id<>auth.uid();
  insert into public.social_push_tokens as t(user_id,token,circle_push) values(auth.uid(),lower(push_token),enable_circle)
   on conflict(user_id) do update set token=excluded.token,circle_push=t.circle_push or excluded.circle_push;
 end;
$$;
revoke all on function social_private.register_push(text,boolean) from public,anon,authenticated;

create or replace function public.set_social_push(push_token text) returns void
 language plpgsql security definer set search_path='' as $$
 begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if push_token is null then
   perform 1 from public.social_profiles where user_id=auth.uid() for update;
   if exists(select 1 from public.social_profiles where user_id=auth.uid() and sky_push) then
    update public.social_push_tokens set circle_push=false where user_id=auth.uid();
   else
    delete from public.social_push_tokens where user_id=auth.uid();
   end if;
  else
   perform social_private.register_push(push_token,true);
  end if;
 end;
$$;

create or replace function public.set_sky_push(enabled boolean,push_token text default null) returns void
 language plpgsql security definer set search_path='' as $$
 begin
  if auth.uid() is null or enabled is null then raise exception 'Choose whether the Sky may notify you'; end if;
  insert into public.social_profiles(user_id,sky_push,sky_push_answered) values(auth.uid(),enabled,true)
   on conflict(user_id) do update set sky_push=excluded.sky_push,sky_push_answered=true;
  if enabled and push_token is not null then
   perform social_private.register_push(push_token,false);
  elsif not enabled then
   delete from public.social_push_tokens where user_id=auth.uid() and not circle_push;
  end if;
 end;
$$;

-- Vote reminders can be scheduled months ahead. Their TTL starts at deliver_after.
alter table public.social_notifications
 add column attempts smallint not null default 0 check(attempts between 0 and 5),
 add column next_attempt_at timestamptz not null default now();
alter table public.sky_pushes
 add column attempts smallint not null default 0 check(attempts between 0 and 5),
 add column next_attempt_at timestamptz not null default now(),
 add column created_at timestamptz not null default now();

-- The serial worker claims both queues up front. Two 15s claims plus two 10s sends
-- and two 15s acknowledgments fit its 100s window even at the timeout bounds.
create or replace function public.claim_social_pushes() returns table(id uuid,token text,kind text,circle_id uuid)
 language plpgsql security definer set search_path='' as $$
 begin
  return query with pending as (
   select n.id,t.token from public.social_notifications n join public.social_push_tokens t on t.user_id=n.user_id
   where t.circle_push and n.delivered_at is null and n.attempts<5 and n.next_attempt_at<=now()
    and n.deliver_after<=now() and n.deliver_after>now()-interval '24 hours' and (n.claimed_until is null or n.claimed_until<now())
   and not exists(select 1 from public.social_blocks b where (b.user_id=n.user_id and b.blocked_id=n.actor_id) or (b.blocked_id=n.user_id and b.user_id=n.actor_id))
   and ((n.kind='invite' and exists(select 1 from public.circle_requests r where r.id=n.reference_id and r.status='pending' and r.expires_at>now()))
    or (n.kind='seal' and exists(select 1 from public.sealed_forecasts s where s.id=n.reference_id and not s.revoked and s.opened_at is null))
    or (n.kind in ('joined','forecast','vote') and exists(select 1 from public.circle_members m where m.circle_id=n.circle_id and m.user_id=n.user_id)))
   order by n.deliver_after,n.id limit 1 for update of n skip locked
  ), claimed as (update public.social_notifications n set claimed_until=now()+interval '5 minutes',
    attempts=n.attempts+1,next_attempt_at=now()+interval '5 minutes'*power(2,n.attempts)
   from pending p where n.id=p.id returning n.id,n.kind,n.circle_id)
  select c.id,p.token,c.kind,c.circle_id from claimed c join pending p on p.id=c.id;
 end;
$$;

create or replace function public.claim_sky_pushes() returns table(id uuid,token text,kind text,circle_id uuid)
 language plpgsql security definer set search_path='' as $$
 begin
  perform social_private.queue_sky_pushes(now());
  return query with pending as (
   select s.id,t.token from public.sky_pushes s
   join public.social_push_tokens t on t.user_id=s.user_id join public.social_profiles pr on pr.user_id=s.user_id
   where s.delivered_at is null and s.attempts<5 and s.next_attempt_at<=now()
    and s.created_at>now()-interval '24 hours' and (s.claimed_until is null or s.claimed_until<now())
    and pr.sky_push and s.week=(now() at time zone pr.time_zone)::date
    and extract(isodow from now() at time zone pr.time_zone)=5 and (now() at time zone pr.time_zone)::time>='20:00'
    and exists(select 1 from social_private.sky_omens_for(pr.user_id,s.week))
   order by s.week,s.created_at,s.id limit 1 for update of s skip locked
  ), claimed as (update public.sky_pushes s set claimed_until=now()+interval '5 minutes',
    attempts=s.attempts+1,next_attempt_at=now()+interval '5 minutes'*power(2,s.attempts)
   from pending p where s.id=p.id returning s.id)
  select c.id,p.token,'sky'::text,null::uuid from claimed c join pending p on p.id=c.id;
 end;
$$;

-- Retire without counting extra attempts or a delivery. A late response must not clear
-- a replacement device or a token subsequently registered to another account.
create function public.retire_push(notification uuid,kind text,invalid_token text default null) returns boolean
 language plpgsql security definer set search_path='' as $$
 declare recipient uuid;
 begin
  if kind='sky' then
   update public.sky_pushes set next_attempt_at='infinity',claimed_until=null
    where id=notification and delivered_at is null and claimed_until is not null returning user_id into recipient;
  else
   update public.social_notifications n set next_attempt_at='infinity',claimed_until=null
    where n.id=notification and n.kind=retire_push.kind and n.delivered_at is null and n.claimed_until is not null returning n.user_id into recipient;
  end if;
  delete from public.social_push_tokens where user_id=recipient and token=lower(invalid_token);
  return recipient is not null;
 end;
$$;
revoke all on function public.retire_push(uuid,text,text) from public,anon,authenticated;
grant execute on function public.retire_push(uuid,text,text) to service_role;
