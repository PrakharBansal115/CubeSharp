-- CubeSharp launch hardening (applied 2026-12-15 in the Supabase SQL editor)
-- 1. Removing a friend also clears the old request, so you can add them again later
create or replace function public.remove_friend(p_friend_id uuid)
returns void language sql security definer set search_path to 'public' as $$
  delete from public.friendships where (user_id = auth.uid() and friend_id = p_friend_id) or (user_id = p_friend_id and friend_id = auth.uid());
  delete from public.friend_requests where (from_user = auth.uid() and to_user = p_friend_id) or (from_user = p_friend_id and to_user = auth.uid());
$$;
-- 2. Friend functions only for signed-in users
revoke execute on function public.accept_friend_request(uuid) from public, anon;
revoke execute on function public.remove_friend(uuid) from public, anon;
grant execute on function public.accept_friend_request(uuid) to authenticated;
grant execute on function public.remove_friend(uuid) to authenticated;
-- 3. Let the sign-up form check a username before the account exists (reveals only yes/no)
create or replace function public.username_available(p_username text)
returns boolean language sql stable security definer set search_path to 'public' as $$
  select p_username ~ '^[a-z0-9_]{3,20}$' and not exists (select 1 from public.profiles where lower(username) = lower(p_username));
$$;
revoke execute on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;
-- 4. Data rules the app already follows, enforced for everyone
alter table public.profiles drop constraint if exists profiles_username_format;
alter table public.profiles add constraint profiles_username_format check (username is null or username ~ '^[a-z0-9_]{3,20}$') not valid;
alter table public.competition_lobbies drop constraint if exists competition_lobbies_title_length;
alter table public.competition_lobbies add constraint competition_lobbies_title_length check (char_length(title) <= 40) not valid;
alter table public.competition_players drop constraint if exists competition_players_time_range;
alter table public.competition_players add constraint competition_players_time_range check (last_time is null or (last_time > 0 and last_time < 86400)) not valid;
-- 5. Indexes for lookups that run on every page load
create index if not exists friendships_friend_id_idx on public.friendships (friend_id);
create index if not exists friend_requests_to_user_idx on public.friend_requests (to_user);
create index if not exists competition_players_user_id_idx on public.competition_players (user_id);
create index if not exists competition_lobbies_status_created_idx on public.competition_lobbies (status, created_at desc);
create index if not exists leaderboard_stats_event_idx on public.leaderboard_stats (event);
