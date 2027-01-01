-- Musical Bingo without Render.
--
-- Supabase is the source of truth for rooms/players/cards/songs.
-- Browsers may only SELECT the public game tables (enough for Realtime).
-- Every write goes through a bingo_* RPC that validates a presenter or
-- player secret. Secrets are stored only as SHA-256 hashes in tables with
-- RLS enabled and no policies, so the anon key cannot read them.
--
-- Rooms are never destroyed by a disconnect. Only bingo_close_room marks a
-- room CLOSED, and even then rows are kept so identities/cards survive.

-- Supabase installs pgcrypto in the extensions schema. If it already exists
-- in another schema, create extension if not exists is a no-op and digest()
-- stays invisible to functions whose search_path is only public, so make
-- sure the extension really lives in extensions.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
do $$
begin
  if exists (
    select 1 from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pgcrypto' and n.nspname <> 'extensions'
  ) then
    alter extension pgcrypto set schema extensions;
  end if;
end;
$$;

create table if not exists public.bingo_rooms (
  id text primary key check (id ~ '^[A-Z0-9]{4,6}$'),
  status text not null default 'WAITING'
    check (status in ('WAITING', 'PLAYING', 'FINISHED', 'CLOSED')),
  playlist jsonb not null default '[]'::jsonb,
  playlist_name text,
  played_songs jsonb not null default '[]'::jsonb,
  played_song_ids jsonb not null default '[]'::jsonb,
  current_song jsonb,
  hide_song_info boolean not null default false,
  line_locked boolean not null default false,
  line_winner_player_id text,
  bingo_winner_player_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  closed_at timestamptz
);

create table if not exists public.bingo_players (
  room_id text not null references public.bingo_rooms(id) on delete cascade,
  id text not null,
  name text not null check (char_length(name) between 1 and 40),
  card jsonb not null default '[]'::jsonb,
  marked_indexes jsonb not null default '[]'::jsonb,
  has_line boolean not null default false,
  has_bingo boolean not null default false,
  line_attempts integer not null default 3 check (line_attempts >= 0),
  bingo_attempts integer not null default 3 check (bingo_attempts >= 0),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (room_id, id)
);

create index if not exists bingo_players_room_idx
  on public.bingo_players (room_id, created_at);

create table if not exists public.bingo_room_secrets (
  room_id text primary key references public.bingo_rooms(id) on delete cascade,
  presenter_secret_hash text not null
);

create table if not exists public.bingo_player_secrets (
  room_id text not null,
  player_id text not null,
  player_secret_hash text not null,
  primary key (room_id, player_id),
  foreign key (room_id, player_id)
    references public.bingo_players(room_id, id) on delete cascade
);

create or replace function public.bingo_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists bingo_rooms_touch on public.bingo_rooms;
create trigger bingo_rooms_touch
  before update on public.bingo_rooms
  for each row execute function public.bingo_touch_updated_at();

drop trigger if exists bingo_players_touch on public.bingo_players;
create trigger bingo_players_touch
  before update on public.bingo_players
  for each row execute function public.bingo_touch_updated_at();

alter table public.bingo_rooms enable row level security;
alter table public.bingo_players enable row level security;
alter table public.bingo_room_secrets enable row level security;
alter table public.bingo_player_secrets enable row level security;

-- Public read is intentional: anyone with the room PIN can watch the game,
-- and Realtime postgres_changes needs SELECT. There are deliberately no
-- INSERT/UPDATE/DELETE policies; writes only happen inside the RPCs below.
drop policy if exists bingo_rooms_public_read on public.bingo_rooms;
create policy bingo_rooms_public_read
  on public.bingo_rooms for select to anon, authenticated using (true);

drop policy if exists bingo_players_public_read on public.bingo_players;
create policy bingo_players_public_read
  on public.bingo_players for select to anon, authenticated using (true);

grant select on public.bingo_rooms, public.bingo_players to anon, authenticated;
revoke all on public.bingo_room_secrets, public.bingo_player_secrets
  from public, anon, authenticated;

-- Publish both tables to Realtime (idempotent).
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'bingo_rooms'
  ) then
    alter publication supabase_realtime add table public.bingo_rooms;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'bingo_players'
  ) then
    alter publication supabase_realtime add table public.bingo_players;
  end if;
end;
$$;

create or replace function public.bingo_hash_secret(p_secret text)
returns text
language sql
immutable
set search_path = public, extensions
as $$
  select encode(extensions.digest(coalesce(p_secret, ''), 'sha256'), 'hex');
$$;

create or replace function public.bingo_require_presenter(p_room_id text, p_secret text)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
  v_hash text;
begin
  select * into v_room from public.bingo_rooms
    where id = upper(trim(p_room_id)) for update;
  if not found then raise exception 'Room not found'; end if;
  select presenter_secret_hash into v_hash
    from public.bingo_room_secrets where room_id = v_room.id;
  if v_hash is null or v_hash <> public.bingo_hash_secret(p_secret) then
    raise exception 'Presenter session not valid';
  end if;
  return v_room;
end;
$$;

create or replace function public.bingo_require_player(
  p_room_id text, p_player_id text, p_secret text
)
returns public.bingo_players
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_player public.bingo_players;
  v_hash text;
begin
  select * into v_player from public.bingo_players
    where room_id = upper(trim(p_room_id)) and id = p_player_id for update;
  if not found then raise exception 'Player not found in this room'; end if;
  select player_secret_hash into v_hash from public.bingo_player_secrets
    where room_id = v_player.room_id and player_id = v_player.id;
  if v_hash is null or v_hash <> public.bingo_hash_secret(p_secret) then
    raise exception 'Player session not valid';
  end if;
  return v_player;
end;
$$;

create or replace function public.bingo_create_room(
  p_presenter_secret text,
  p_playlist jsonb default '[]'::jsonb,
  p_playlist_name text default null
)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_room public.bingo_rooms;
  v_id text;
  i integer;
  attempt integer;
begin
  if coalesce(char_length(p_presenter_secret), 0) < 16 then
    raise exception 'Presenter session not valid';
  end if;
  if jsonb_typeof(coalesce(p_playlist, '[]'::jsonb)) <> 'array'
     or jsonb_array_length(coalesce(p_playlist, '[]'::jsonb)) < 16 then
    raise exception 'Playlist needs at least 16 songs';
  end if;

  for attempt in 1..50 loop
    v_id := '';
    for i in 1..4 loop
      v_id := v_id || substr(v_alphabet, 1 + floor(random() * char_length(v_alphabet))::int, 1);
    end loop;
    begin
      insert into public.bingo_rooms (id, playlist, playlist_name)
      values (v_id, p_playlist, p_playlist_name)
      returning * into v_room;
      insert into public.bingo_room_secrets (room_id, presenter_secret_hash)
      values (v_id, public.bingo_hash_secret(p_presenter_secret));
      return v_room;
    exception when unique_violation then
      -- PIN collision: try another one.
    end;
  end loop;
  raise exception 'Failed to generate a unique room ID';
end;
$$;

create or replace function public.bingo_verify_presenter(p_room_id text, p_presenter_secret text)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  perform public.bingo_require_presenter(p_room_id, p_presenter_secret);
  return true;
end;
$$;

create or replace function public.bingo_join_room(
  p_room_id text,
  p_player_id text,
  p_player_secret text,
  p_player_name text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
  v_player public.bingo_players;
  v_hash text;
  v_name text := left(trim(coalesce(p_player_name, '')), 40);
begin
  if coalesce(char_length(p_player_id), 0) < 8
     or coalesce(char_length(p_player_secret), 0) < 16
     or v_name = '' then
    raise exception 'Invalid player session';
  end if;

  select * into v_room from public.bingo_rooms
    where id = upper(trim(p_room_id)) for update;
  if not found then raise exception 'Room not found'; end if;
  if v_room.status = 'CLOSED' then raise exception 'Room is closed'; end if;

  select * into v_player from public.bingo_players
    where room_id = v_room.id and id = p_player_id for update;

  if found then
    select player_secret_hash into v_hash from public.bingo_player_secrets
      where room_id = v_room.id and player_id = p_player_id;
    if v_hash is null or v_hash <> public.bingo_hash_secret(p_player_secret) then
      raise exception 'Player session not valid';
    end if;
    update public.bingo_players
      set name = v_name, last_seen_at = now()
      where room_id = v_room.id and id = p_player_id
      returning * into v_player;
    return jsonb_build_object(
      'room', to_jsonb(v_room), 'player', to_jsonb(v_player), 'reconnect', true
    );
  end if;

  if v_room.status <> 'WAITING' then
    raise exception 'Game already in progress';
  end if;

  insert into public.bingo_players (room_id, id, name)
  values (v_room.id, p_player_id, v_name)
  returning * into v_player;
  insert into public.bingo_player_secrets (room_id, player_id, player_secret_hash)
  values (v_room.id, p_player_id, public.bingo_hash_secret(p_player_secret));

  return jsonb_build_object(
    'room', to_jsonb(v_room), 'player', to_jsonb(v_player), 'reconnect', false
  );
end;
$$;

create or replace function public.bingo_touch_player(
  p_room_id text, p_player_id text, p_player_secret text
)
returns public.bingo_players
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_player public.bingo_players;
begin
  v_player := public.bingo_require_player(p_room_id, p_player_id, p_player_secret);
  update public.bingo_players set last_seen_at = now()
    where room_id = v_player.room_id and id = v_player.id
    returning * into v_player;
  return v_player;
end;
$$;

create or replace function public.bingo_sanitize_marks(p_marks jsonb)
returns jsonb
language sql
immutable
as $$
  select coalesce(jsonb_agg(distinct mark order by mark), '[]'::jsonb)
  from (
    select (value #>> '{}')::integer as mark
    from jsonb_array_elements(
      case when jsonb_typeof(coalesce(p_marks, '[]'::jsonb)) = 'array'
           then p_marks else '[]'::jsonb end
    )
  ) marks
  where mark between 0 and 15;
$$;

create or replace function public.bingo_update_marks(
  p_room_id text, p_player_id text, p_player_secret text, p_marked_indexes jsonb
)
returns public.bingo_players
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_player public.bingo_players;
begin
  v_player := public.bingo_require_player(p_room_id, p_player_id, p_player_secret);
  update public.bingo_players
    set marked_indexes = public.bingo_sanitize_marks(p_marked_indexes),
        last_seen_at = now()
    where room_id = v_player.room_id and id = v_player.id
    returning * into v_player;
  return v_player;
end;
$$;

create or replace function public.bingo_start_game(
  p_room_id text,
  p_presenter_secret text,
  p_playlist jsonb default null,
  p_playlist_name text default null
)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
  v_playlist jsonb;
  v_player record;
  v_card jsonb;
begin
  v_room := public.bingo_require_presenter(p_room_id, p_presenter_secret);
  if v_room.status = 'CLOSED' then raise exception 'Room is closed'; end if;
  if v_room.status = 'PLAYING' then raise exception 'Game already in progress'; end if;

  v_playlist := coalesce(p_playlist, v_room.playlist);
  if jsonb_typeof(v_playlist) <> 'array' or jsonb_array_length(v_playlist) < 16 then
    raise exception 'Playlist needs at least 16 songs';
  end if;
  if not exists (select 1 from public.bingo_players where room_id = v_room.id) then
    raise exception 'Wait for at least 1 player to join';
  end if;

  -- Every joined player gets a card, connected or not, so a phone that was
  -- locked during the start still rejoins with its card intact.
  for v_player in
    select id from public.bingo_players where room_id = v_room.id
  loop
    select jsonb_agg(card_song order by ord) into v_card
    from (
      select jsonb_build_object(
               'songId', track ->> 'id',
               'name', track ->> 'name',
               'artist', track ->> 'artist',
               'imageUrl', track ->> 'imageUrl',
               'marked', false
             ) as card_song,
             row_number() over () as ord
      from (
        select track
        from jsonb_array_elements(v_playlist) as track
        where coalesce(track ->> 'id', '') <> ''
        order by random()
        limit 16
      ) picked
    ) cards;

    update public.bingo_players
      set card = coalesce(v_card, '[]'::jsonb),
          marked_indexes = '[]'::jsonb,
          has_line = false,
          has_bingo = false,
          line_attempts = 3,
          bingo_attempts = 3
      where room_id = v_room.id and id = v_player.id;
  end loop;

  update public.bingo_rooms
    set status = 'PLAYING',
        playlist = v_playlist,
        playlist_name = coalesce(p_playlist_name, playlist_name),
        played_songs = '[]'::jsonb,
        played_song_ids = '[]'::jsonb,
        current_song = null,
        hide_song_info = false,
        line_locked = false,
        line_winner_player_id = null,
        bingo_winner_player_id = null,
        started_at = now(),
        finished_at = null,
        closed_at = null
    where id = v_room.id
    returning * into v_room;
  return v_room;
end;
$$;

create or replace function public.bingo_play_next_song(
  p_room_id text, p_presenter_secret text, p_song jsonb
)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
  v_song_id text := p_song ->> 'id';
begin
  v_room := public.bingo_require_presenter(p_room_id, p_presenter_secret);
  if v_room.status <> 'PLAYING' then raise exception 'Game is not in progress'; end if;
  if coalesce(v_song_id, '') = '' then raise exception 'Invalid song'; end if;
  if v_room.played_song_ids @> jsonb_build_array(v_song_id) then
    raise exception 'Song already played';
  end if;
  if not exists (
    select 1 from jsonb_array_elements(v_room.playlist) track
    where track ->> 'id' = v_song_id
  ) then
    raise exception 'Song is not in this playlist';
  end if;

  update public.bingo_rooms
    set current_song = p_song,
        played_songs = played_songs || jsonb_build_array(p_song),
        played_song_ids = played_song_ids || jsonb_build_array(v_song_id)
    where id = v_room.id
    returning * into v_room;
  return v_room;
end;
$$;

create or replace function public.bingo_set_hide_song_info(
  p_room_id text, p_presenter_secret text, p_hide_song_info boolean
)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
begin
  v_room := public.bingo_require_presenter(p_room_id, p_presenter_secret);
  update public.bingo_rooms set hide_song_info = coalesce(p_hide_song_info, false)
    where id = v_room.id
    returning * into v_room;
  return v_room;
end;
$$;

create or replace function public.bingo_close_room(p_room_id text, p_presenter_secret text)
returns public.bingo_rooms
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
begin
  v_room := public.bingo_require_presenter(p_room_id, p_presenter_secret);
  update public.bingo_rooms
    set status = 'CLOSED', closed_at = now()
    where id = v_room.id
    returning * into v_room;
  return v_room;
end;
$$;

create or replace function public.bingo_claim_win(
  p_room_id text,
  p_player_id text,
  p_player_secret text,
  p_type text,
  p_marked_indexes jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_room public.bingo_rooms;
  v_player public.bingo_players;
  v_marks jsonb := public.bingo_sanitize_marks(p_marked_indexes);
  v_mark_set integer[];
  v_invalid integer[];
  v_attempts integer;
  v_success boolean := false;
  v_reason text;
  r integer;
  c integer;
  line_ok boolean;
begin
  if p_type not in ('LINE', 'BINGO') then raise exception 'Unknown claim type'; end if;

  select * into v_room from public.bingo_rooms
    where id = upper(trim(p_room_id)) for update;
  if not found then raise exception 'Room not found'; end if;
  v_player := public.bingo_require_player(p_room_id, p_player_id, p_player_secret);

  select coalesce(array_agg((value #>> '{}')::integer), '{}')
    into v_mark_set from jsonb_array_elements(v_marks);

  update public.bingo_players
    set marked_indexes = v_marks, last_seen_at = now()
    where room_id = v_room.id and id = v_player.id
    returning * into v_player;

  if p_type = 'LINE' and v_player.has_line then
    v_reason := 'ALREADY_CLAIMED';
  elsif p_type = 'BINGO' and v_player.has_bingo then
    v_reason := 'ALREADY_CLAIMED';
  elsif p_type = 'LINE' and v_room.line_locked then
    v_reason := 'LINE_ALREADY_TAKEN';
  else
    v_attempts := case when p_type = 'LINE'
      then v_player.line_attempts else v_player.bingo_attempts end;
    if v_attempts <= 0 then
      v_reason := 'OUT_OF_ATTEMPTS';
    else
      select coalesce(array_agg(mark), '{}') into v_invalid
      from unnest(v_mark_set) as mark
      where not (
        v_room.played_song_ids @>
          jsonb_build_array(v_player.card -> mark ->> 'songId')
      );

      if coalesce(array_length(v_invalid, 1), 0) > 0 then
        v_reason := 'INVALID_MARKS';
      elsif p_type = 'BINGO' then
        v_success := coalesce(array_length(v_mark_set, 1), 0) >= 16;
        if not v_success then v_reason := 'INCOMPLETE_BINGO'; end if;
      else
        -- Rows, columns and diagonals of the 4x4 card.
        for r in 0..3 loop
          line_ok := true;
          for c in 0..3 loop
            if not ((r * 4 + c) = any (v_mark_set)) then line_ok := false; end if;
          end loop;
          if line_ok then v_success := true; end if;
        end loop;
        for c in 0..3 loop
          line_ok := true;
          for r in 0..3 loop
            if not ((r * 4 + c) = any (v_mark_set)) then line_ok := false; end if;
          end loop;
          if line_ok then v_success := true; end if;
        end loop;
        if 0 = any (v_mark_set) and 5 = any (v_mark_set)
           and 10 = any (v_mark_set) and 15 = any (v_mark_set) then
          v_success := true;
        end if;
        if 3 = any (v_mark_set) and 6 = any (v_mark_set)
           and 9 = any (v_mark_set) and 12 = any (v_mark_set) then
          v_success := true;
        end if;
        if not v_success then v_reason := 'INCOMPLETE_LINE'; end if;
      end if;

      if v_success then
        if p_type = 'LINE' then
          update public.bingo_players set has_line = true
            where room_id = v_room.id and id = v_player.id
            returning * into v_player;
          update public.bingo_rooms
            set line_locked = true, line_winner_player_id = v_player.id
            where id = v_room.id returning * into v_room;
        else
          update public.bingo_players set has_bingo = true
            where room_id = v_room.id and id = v_player.id
            returning * into v_player;
          update public.bingo_rooms
            set status = 'FINISHED', bingo_winner_player_id = v_player.id,
                finished_at = now()
            where id = v_room.id returning * into v_room;
        end if;
      else
        if p_type = 'LINE' then
          update public.bingo_players
            set line_attempts = greatest(line_attempts - 1, 0)
            where room_id = v_room.id and id = v_player.id
            returning * into v_player;
        else
          update public.bingo_players
            set bingo_attempts = greatest(bingo_attempts - 1, 0)
            where room_id = v_room.id and id = v_player.id
            returning * into v_player;
        end if;
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'success', v_success,
    'reason', v_reason,
    'type', p_type,
    'invalidIndexes', coalesce(to_jsonb(v_invalid), '[]'::jsonb),
    'attemptsLeft', case when p_type = 'LINE'
      then v_player.line_attempts else v_player.bingo_attempts end,
    'room', to_jsonb(v_room),
    'player', to_jsonb(v_player)
  );
end;
$$;

-- Only the public RPCs are callable from the browser. The require_* helpers
-- and the hash function stay internal to the security-definer functions.
revoke all on function public.bingo_hash_secret(text) from public, anon, authenticated;
revoke all on function public.bingo_require_presenter(text, text) from public, anon, authenticated;
revoke all on function public.bingo_require_player(text, text, text) from public, anon, authenticated;
revoke all on function public.bingo_sanitize_marks(jsonb) from public, anon, authenticated;

grant execute on function public.bingo_create_room(text, jsonb, text) to anon, authenticated;
grant execute on function public.bingo_verify_presenter(text, text) to anon, authenticated;
grant execute on function public.bingo_join_room(text, text, text, text) to anon, authenticated;
grant execute on function public.bingo_touch_player(text, text, text) to anon, authenticated;
grant execute on function public.bingo_update_marks(text, text, text, jsonb) to anon, authenticated;
grant execute on function public.bingo_start_game(text, text, jsonb, text) to anon, authenticated;
grant execute on function public.bingo_play_next_song(text, text, jsonb) to anon, authenticated;
grant execute on function public.bingo_set_hide_song_info(text, text, boolean) to anon, authenticated;
grant execute on function public.bingo_close_room(text, text) to anon, authenticated;
grant execute on function public.bingo_claim_win(text, text, text, text, jsonb) to anon, authenticated;

comment on table public.bingo_rooms is
  'Musical Bingo rooms. Public SELECT for Realtime; writes only via bingo_* RPCs. Disconnects never delete a room.';
comment on table public.bingo_players is
  'Musical Bingo players, cards and marks. Public SELECT for Realtime; writes only via bingo_* RPCs.';

-- Make PostgREST pick up the bingo_* RPCs immediately.
notify pgrst, 'reload schema';
