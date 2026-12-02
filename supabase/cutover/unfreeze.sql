-- Rollback of supabase/cutover/freeze.sql: restore the original RPCs.
-- Only needed if the cutover is abandoned and the app goes back to Supabase.
-- Edits made on the Cloudflare Worker in the meantime are NOT copied back.

do $$
declare b record;
begin
  for b in select name, def from public.cutover_backup loop
    execute b.def;
  end loop;
end $$;

drop table public.cutover_backup;
