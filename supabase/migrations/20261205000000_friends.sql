-- Friends, party invites and friend presence.
--
-- * friendships: one row per pair (user_low < user_high), pending or accepted.
--   Either side can read it; every write goes through the RPCs below.
-- * party_invites: "join my party <CODE>", only between accepted friends,
--   delivered live by a trigger that broadcasts on the recipient's private
--   Realtime topic 'user:<to_id>'.
-- * Realtime: 'user:<uid>' is that player's own channel. The owner tracks
--   presence there (online / in party / in match) and receives invites and
--   friend-list pokes; accepted friends may read its presence, nothing else.
--
-- Runs after 20261119110000_realtime_coop_channels.sql. Safe on a fresh project.

-- 1. Tables ----------------------------------------------------------------------
create table if not exists public.friendships (
  user_low     uuid not null references public.profiles (id) on delete cascade,
  user_high    uuid not null references public.profiles (id) on delete cascade,
  requested_by uuid not null,
  status       text not null default 'pending',
  created_at   timestamptz not null default now(),
  primary key (user_low, user_high),
  constraint friendships_ordered check (user_low < user_high),
  constraint friendships_requester check (requested_by in (user_low, user_high)),
  constraint friendships_status check (status in ('pending', 'accepted'))
);

-- The primary key covers lookups by user_low; this one covers user_high.
create index if not exists friendships_user_high_idx on public.friendships (user_high);
-- Flood guard scans recent requests by sender.
create index if not exists friendships_requested_by_idx on public.friendships (requested_by, created_at);

create table if not exists public.party_invites (
  id         bigint generated always as identity primary key,
  from_id    uuid not null references public.profiles (id) on delete cascade,
  to_id      uuid not null references public.profiles (id) on delete cascade,
  code       text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '5 minutes',
  -- Same alphabet as makeRoomCode() in src/game/net/transport.ts (no I, O, 0, 1).
  constraint party_invites_code check (code ~ '^[A-HJ-NP-Z2-9]{5}$'),
  constraint party_invites_not_self check (from_id <> to_id)
);

create index if not exists party_invites_to_idx on public.party_invites (to_id, expires_at);
create index if not exists party_invites_from_idx on public.party_invites (from_id, created_at);

alter table public.friendships enable row level security;
alter table public.party_invites enable row level security;

-- 2. Privileges and RLS ----------------------------------------------------------
-- Clients only ever read; writes are the security definer RPCs below.
revoke all on table public.friendships, public.party_invites from anon;
revoke insert, update, delete, truncate, references, trigger on table public.friendships, public.party_invites from authenticated;
grant select on table public.friendships, public.party_invites to authenticated;

drop policy if exists "Friendships are readable by either party" on public.friendships;
create policy "Friendships are readable by either party"
  on public.friendships for select to authenticated
  using ((select auth.uid()) in (user_low, user_high));

drop policy if exists "Party invites are readable by sender and recipient" on public.party_invites;
create policy "Party invites are readable by sender and recipient"
  on public.party_invites for select to authenticated
  using ((select auth.uid()) in (from_id, to_id));

-- 3. Helpers ---------------------------------------------------------------------
-- True when a and b are accepted friends. Only answers for pairs that include
-- the caller, so nobody can probe other people's friend graphs with it.
create or replace function public.is_friend(a uuid, b uuid)
returns boolean
language sql
stable
security definer set search_path = ''
as $$
  select a is not null and b is not null and a <> b
     and (select auth.uid()) in (a, b)
     and exists (
       select 1 from public.friendships f
       where f.user_low = least(a, b) and f.user_high = greatest(a, b) and f.status = 'accepted'
     );
$$;

revoke execute on function public.is_friend(uuid, uuid) from public, anon;
grant execute on function public.is_friend(uuid, uuid) to authenticated;

-- 'user:<uuid>' -> uuid, null for anything else. CASE keeps the cast from
-- running (and raising) on topics that aren't user topics.
create or replace function public.user_topic_id(p_topic text)
returns uuid
language sql
immutable
set search_path = ''
as $$
  select case
    when p_topic ~ '^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then substr(p_topic, 6)::uuid
  end;
$$;

revoke execute on function public.user_topic_id(text) from public, anon;
grant execute on function public.user_topic_id(text) to authenticated;

-- 4. RPCs --------------------------------------------------------------------------
-- Exact, case-insensitive callsign lookup (no prefix search: no scraping).
create or replace function public.find_player(p_callsign text)
returns table (id uuid, callsign text)
language sql
stable
security definer set search_path = ''
as $$
  select p.id, p.callsign
  from public.profiles p
  where (select auth.uid()) is not null
    and p_callsign ~ '^[A-Za-z0-9_-]{3,16}$'
    and lower(p.callsign) = lower(p_callsign)
  limit 1;
$$;

revoke execute on function public.find_player(text) from public, anon;
grant execute on function public.find_player(text) to authenticated;

-- Returns 'requested', 'accepted' (they had already asked you, so you're now
-- friends), 'pending' (you already asked them) or 'friends' (nothing to do).
create or replace function public.send_friend_request(p_callsign text)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  uid    uuid := auth.uid();
  target uuid;
  lo     uuid;
  hi     uuid;
  existing public.friendships%rowtype;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '42501'; end if;

  select p.id into target from public.profiles p
  where p_callsign ~ '^[A-Za-z0-9_-]{3,16}$' and lower(p.callsign) = lower(p_callsign);
  if target is null then raise exception 'no player with that callsign' using errcode = 'P0002'; end if;
  if target = uid then raise exception 'that is you' using errcode = '22023'; end if;

  lo := least(uid, target);
  hi := greatest(uid, target);

  select * into existing from public.friendships f where f.user_low = lo and f.user_high = hi for update;
  if found then
    if existing.status = 'accepted' then return 'friends'; end if;
    if existing.requested_by = uid then return 'pending'; end if;
    -- They asked first: this request is the acceptance.
    if (select count(*) from public.friendships f
        where f.status = 'accepted' and uid in (f.user_low, f.user_high)) >= 100
       or (select count(*) from public.friendships f
           where f.status = 'accepted' and target in (f.user_low, f.user_high)) >= 100 then
      raise exception 'friend list is full (100)' using errcode = '54000';
    end if;
    update public.friendships f set status = 'accepted'
    where f.user_low = lo and f.user_high = hi;
    return 'accepted';
  end if;

  -- Flood guards: a burst limit and a cap on outstanding outgoing requests.
  if (select count(*) from public.friendships f
      where f.requested_by = uid and f.created_at > now() - interval '1 minute') >= 10 then
    raise exception 'too many friend requests, slow down' using errcode = '54000';
  end if;
  if (select count(*) from public.friendships f
      where f.requested_by = uid and f.status = 'pending') >= 50 then
    raise exception 'too many pending requests' using errcode = '54000';
  end if;
  if (select count(*) from public.friendships f
      where f.status = 'accepted' and uid in (f.user_low, f.user_high)) >= 100 then
    raise exception 'friend list is full (100)' using errcode = '54000';
  end if;

  insert into public.friendships (user_low, user_high, requested_by)
  values (lo, hi, uid)
  on conflict (user_low, user_high) do nothing;
  -- Lost a race with the other player's simultaneous request: theirs stands.
  if not found then return 'pending'; end if;
  return 'requested';
end;
$$;

revoke execute on function public.send_friend_request(text) from public, anon;
grant execute on function public.send_friend_request(text) to authenticated;

-- Accept or decline a request that p_other sent you.
create or replace function public.respond_friend_request(p_other uuid, p_accept boolean)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  uid uuid := auth.uid();
  lo  uuid := least(auth.uid(), p_other);
  hi  uuid := greatest(auth.uid(), p_other);
begin
  if uid is null then raise exception 'not authenticated' using errcode = '42501'; end if;

  perform 1 from public.friendships f
  where f.user_low = lo and f.user_high = hi and f.status = 'pending' and f.requested_by = p_other
  for update;
  if not found then raise exception 'no such friend request' using errcode = 'P0002'; end if;

  if not p_accept then
    delete from public.friendships f where f.user_low = lo and f.user_high = hi;
    return;
  end if;

  if (select count(*) from public.friendships f
      where f.status = 'accepted' and uid in (f.user_low, f.user_high)) >= 100
     or (select count(*) from public.friendships f
         where f.status = 'accepted' and p_other in (f.user_low, f.user_high)) >= 100 then
    raise exception 'friend list is full (100)' using errcode = '54000';
  end if;

  update public.friendships f set status = 'accepted'
  where f.user_low = lo and f.user_high = hi;
end;
$$;

revoke execute on function public.respond_friend_request(uuid, boolean) from public, anon;
grant execute on function public.respond_friend_request(uuid, boolean) to authenticated;

-- Unfriend, or cancel a request you sent. Also drops invites between the two.
create or replace function public.remove_friend(p_other uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  delete from public.friendships f
  where f.user_low = least(uid, p_other) and f.user_high = greatest(uid, p_other);
  delete from public.party_invites i
  where (i.from_id = uid and i.to_id = p_other) or (i.from_id = p_other and i.to_id = uid);
end;
$$;

revoke execute on function public.remove_friend(uuid) from public, anon;
grant execute on function public.remove_friend(uuid) to authenticated;

-- Your friends and requests. Callsigns aren't readable cross-user through
-- profiles, so this is where the list gets them.
create or replace function public.list_friends()
returns table (id uuid, callsign text, status text, incoming boolean, created_at timestamptz)
language sql
stable
security definer set search_path = ''
as $$
  select p.id,
         p.callsign,
         f.status,
         (f.status = 'pending' and f.requested_by <> (select auth.uid())) as incoming,
         f.created_at
  from public.friendships f
  join public.profiles p
    on p.id = case when f.user_low = (select auth.uid()) then f.user_high else f.user_low end
  where (select auth.uid()) in (f.user_low, f.user_high)
  order by f.status, lower(p.callsign);
$$;

revoke execute on function public.list_friends() from public, anon;
grant execute on function public.list_friends() to authenticated;

-- Invite an accepted friend to your party. Delivery is the trigger below.
create or replace function public.send_party_invite(p_to uuid, p_code text)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  if p_code is null or p_code !~ '^[A-HJ-NP-Z2-9]{5}$' then
    raise exception 'invalid party code' using errcode = '22023';
  end if;
  if not public.is_friend(uid, p_to) then
    raise exception 'you can only invite friends' using errcode = '42501';
  end if;
  if exists (select 1 from public.party_invites i
             where i.from_id = uid and i.to_id = p_to and i.created_at > now() - interval '10 seconds') then
    raise exception 'already invited, wait a moment' using errcode = '54000';
  end if;
  if (select count(*) from public.party_invites i
      where i.from_id = uid and i.created_at > now() - interval '1 minute') >= 20 then
    raise exception 'too many invites, slow down' using errcode = '54000';
  end if;

  -- Keep the table small: invites are only useful for a few minutes.
  delete from public.party_invites i where i.from_id = uid and i.expires_at < now() - interval '1 hour';

  insert into public.party_invites (from_id, to_id, code) values (uid, p_to, upper(p_code));
end;
$$;

revoke execute on function public.send_party_invite(uuid, text) from public, anon;
grant execute on function public.send_party_invite(uuid, text) to authenticated;

-- Unexpired invites to you, for a client that (re)connects after they were sent.
create or replace function public.list_party_invites()
returns table (id bigint, from_id uuid, from_name text, code text, created_at timestamptz, expires_at timestamptz)
language sql
stable
security definer set search_path = ''
as $$
  select i.id, i.from_id, p.callsign, i.code, i.created_at, i.expires_at
  from public.party_invites i
  join public.profiles p on p.id = i.from_id
  where i.to_id = (select auth.uid())
    and i.expires_at > now()
    and public.is_friend(i.from_id, i.to_id)
  order by i.created_at desc
  limit 20;
$$;

revoke execute on function public.list_party_invites() from public, anon;
grant execute on function public.list_party_invites() to authenticated;

-- 5. Live delivery -----------------------------------------------------------------
-- realtime.send(payload, event, topic, private) writes a Broadcast message to
-- the recipient's private topic. Only the owner can read broadcasts there.
create or replace function public.deliver_party_invite()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  perform realtime.send(
    jsonb_build_object(
      'id', new.id,
      'from_id', new.from_id,
      'from_name', (select p.callsign from public.profiles p where p.id = new.from_id),
      'code', new.code,
      'created_at', new.created_at,
      'expires_at', new.expires_at
    ),
    'invite',
    'user:' || new.to_id::text,
    true
  );
  return null;
end;
$$;

revoke execute on function public.deliver_party_invite() from public, anon, authenticated;

drop trigger if exists party_invites_deliver on public.party_invites;
create trigger party_invites_deliver
  after insert on public.party_invites
  for each row execute function public.deliver_party_invite();

-- Pokes both players so open clients refetch list_friends() (new request,
-- accepted, removed). The payload carries nothing: the list comes from the RPC.
create or replace function public.notify_friendship_change()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  lo uuid;
  hi uuid;
begin
  if tg_op = 'DELETE' then
    lo := old.user_low; hi := old.user_high;
  else
    lo := new.user_low; hi := new.user_high;
  end if;
  perform realtime.send('{}'::jsonb, 'friends', 'user:' || lo::text, true);
  perform realtime.send('{}'::jsonb, 'friends', 'user:' || hi::text, true);
  return null;
end;
$$;

revoke execute on function public.notify_friendship_change() from public, anon, authenticated;

drop trigger if exists friendships_notify on public.friendships;
create trigger friendships_notify
  after insert or update or delete on public.friendships
  for each row execute function public.notify_friendship_change();

-- 6. Realtime authorization for 'user:<uid>' topics --------------------------------
-- The owner reads and writes Broadcast and Presence on their own topic.
-- Accepted friends may join it to read Presence only (never the invites).
-- Note: Realtime checks these when a client joins (and when its token is
-- refreshed), so an unfriended player can keep a live subscription until then.
drop policy if exists "user topics: owner and friends can receive" on realtime.messages;
create policy "user topics: owner and friends can receive"
  on realtime.messages for select to authenticated
  using (
    starts_with((select realtime.topic()), 'user:')
    and (
      (
        (select realtime.topic()) = 'user:' || (select auth.uid())::text
        and realtime.messages.extension in ('broadcast', 'presence')
      )
      or (
        realtime.messages.extension = 'presence'
        and public.is_friend((select auth.uid()), public.user_topic_id((select realtime.topic())))
      )
    )
  );

drop policy if exists "user topics: owner can send" on realtime.messages;
create policy "user topics: owner can send"
  on realtime.messages for insert to authenticated
  with check (
    (select realtime.topic()) = 'user:' || (select auth.uid())::text
    and realtime.messages.extension in ('broadcast', 'presence')
  );
