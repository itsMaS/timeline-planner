-- Cutover to Cloudflare, step "freeze Supabase" (see worker/README.md).
--
-- NOT a migration: run it once, by hand, at cutover (Supabase SQL editor or
-- the Supabase MCP). Every RPC the app, the CLI and API tools call is
-- replaced by one that raises "moved", so nothing can write here any more
-- while the data is copied, and old tabs go "offline" (keeping their edits
-- locally; the new app saves them on reload) instead of writing to the old
-- backend. The original definitions are saved in public.cutover_backup;
-- supabase/cutover/unfreeze.sql puts them back (rollback).
--
-- The migration script reads the tables directly with the secret key, so it
-- keeps working after this.

create table if not exists public.cutover_backup (name text primary key, def text not null, saved_at timestamptz not null default now());
alter table public.cutover_backup enable row level security;

do $$
declare
  f record;
  msg constant text := 'Timeline Planner moved to a new server. Reload the page; API tools: use the new base URL from the Share dialog (API.md).';
begin
  for f in
    select p.oid, p.proname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'share_create', 'share_open', 'share_pull', 'share_save', 'share_save_if', 'share_regenerate', 'share_delete', 'share_api_token',
        'proposal_create', 'proposal_list', 'proposal_get', 'proposal_decide', 'proposal_delete',
        'history_append', 'history_list',
        'api_read', 'api_version', 'api_schema', 'api_set_field', 'api_set_tags', 'api_update_item', 'api_create_item',
        'api_create_field', 'api_update_field')
  loop
    insert into public.cutover_backup (name, def) values (f.proname, pg_get_functiondef(f.oid))
      on conflict (name) do nothing; -- a second run must not overwrite the originals with the frozen bodies
    execute format(
      'create or replace function public.%I(%s) returns %s language plpgsql security definer set search_path = public as $f$ begin raise exception %L; end $f$',
      f.proname, pg_get_function_arguments(f.oid), pg_get_function_result(f.oid), msg);
  end loop;
end $$;

select name from public.cutover_backup order by name;
