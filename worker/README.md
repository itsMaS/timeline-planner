# Timeline Planner backend on Cloudflare

A drop-in replacement for the Supabase project. The Worker answers the same
URLs with the same JSON (`/rest/v1/rpc/<fn>`, `/functions/v1/api-query`,
`/functions/v1/mcp/<token>`, `/storage/v1/object/…`), so the app, the agent
CLI, the Unity plugin and AI connectors only change their base URL. Every
existing share link and API token keeps working: tokens are copied as they
are.

| Piece | Where |
|-------|-------|
| Router, RPC functions, images, admin import | `src/index.ts` |
| Token → project map (singleton Durable Object) | `src/directory.ts` |
| One shared project: document, version, history, proposals, live WebSockets | `src/project.ts` (`ProjectDO`, SQLite storage) |
| The `api_*` writes (port of the SQL in `supabase/migrations/0004…0009`) | `src/apiOps.ts` |
| api-query and MCP (shared with the Supabase functions) | `../src/api/query.ts`, `../src/api/mcp.ts` |
| Images | R2 bucket `timeline-planner-images` |

What changes for people using the app: nothing visible, except live updates
and presence now work for everyone (the Supabase project had anonymous
sign-ins off, so tabs polled every 4 s). Whoever holds the edit link can
manage links and the API token, which is what the live Supabase project
already did.

## Local development

```bash
echo 'ADMIN_SECRET=local-admin-secret' > worker/.dev.vars
npm run dev:worker -- --port 8787          # Durable Objects + R2 run locally
npm run smoke -- http://127.0.0.1:8787     # every RPC, api-query, MCP, images, live channel
VITE_BACKEND_URL=http://127.0.0.1:8787 npx vite build --outDir /tmp/app-cf --emptyOutDir   # an app build on the local Worker
npm run typecheck:worker
```

## Cutover runbook

Use your **personal** Cloudflare account. Log wrangler into it with
`npx wrangler login`, or export `CLOUDFLARE_API_TOKEN` (a token with
*Workers Scripts*, *Workers R2 Storage* and *Account Settings: Read*) and
`CLOUDFLARE_ACCOUNT_ID`. Check with `npx wrangler whoami` that it shows the
right account before deploying.

### 1. Deploy and rehearse (no user impact)

```bash
npx wrangler r2 bucket create timeline-planner-images
npx wrangler secret put ADMIN_SECRET --config worker/wrangler.toml   # any long random string
npm run deploy:worker                                                 # note the URL: https://timeline-planner.<you>.workers.dev
npm run smoke -- https://timeline-planner.<you>.workers.dev          # creates and deletes a throwaway project
```

Copy the data once as a rehearsal. The tables are only readable with the
Supabase **secret** key (Dashboard → Project Settings → API Keys); it never
leaves your machine.

```bash
export SUPABASE_SECRET_KEY=sb_secret_…  WORKER_URL=https://timeline-planner.<you>.workers.dev  ADMIN_SECRET=…
npx tsx scripts/migrate-to-cloudflare.ts --dry-run
npx tsx scripts/migrate-to-cloudflare.ts
```

Open a copied project on a test build to look around:
`VITE_BACKEND_URL=$WORKER_URL npm run dev`, then `#/s/<an edit token>`.
Edits there land on the Worker only; the next import overwrites them.

### 2. Switch (a few minutes)

1. In `src/sync/client.ts` set `CLOUDFLARE_URL` to the Worker URL. Run
   `npm run build`, `npm run build:skill`, and bump the plugin version in
   `plugins/timeline-agent/.claude-plugin/plugin.json` and
   `.claude-plugin/marketplace.json`. Replace the Supabase base URL in
   `API.md` with the Worker URL. Commit, **don't push yet**.
2. Freeze Supabase: run `supabase/cutover/freeze.sql` (SQL editor or the
   Supabase MCP). From here every old RPC answers "moved". Open tabs show
   *offline* and keep their edits locally.
3. Final copy: `npx tsx scripts/migrate-to-cloudflare.ts`. Every project
   should report ✓ for version, history and proposals.
4. Push to `main`. GitHub Pages serves the new app within a minute or two.
5. `npm run smoke -- $WORKER_URL`, then open a real project and check that
   the status says *Live*.

Tabs that were open during the switch save their pending edits when they
are reloaded: the app compares the server document with its own copy at the
same version, and anything that differs is saved (image URL changes from the
move are ignored).

Tell API users (Unity plugin, scripts, AI connectors) to swap
`https://qrkywsxdujxlognlthts.supabase.co` for the Worker URL. Paths,
parameters, tokens and answers stay the same. Users of the AI connector
copy the new *AI connector URL* from the Share dialog.

### Rollback

Before step 4: run `supabase/cutover/unfreeze.sql` and discard the commit.
After step 4: revert the commit, push, and run `unfreeze.sql`. Edits made on
the Worker in between are **not** copied back.

### Maintenance switch

`MAINTENANCE = "1"` in `wrangler.toml` (then `npm run deploy:worker`) makes
every API call answer 503 while images still load. Use it to re-import data
after people are already on the Worker. Tabs show *offline* and keep their
edits until it is switched off.

### Afterwards

Once the Worker has run for a while: pause the Supabase project, then remove
`@supabase/supabase-js`, the Supabase branches in `src/sync/client.ts` and
`src/sync/realtime.ts`, and `supabase/functions`. Keep `supabase/migrations`
as the record of what the Worker ports.
