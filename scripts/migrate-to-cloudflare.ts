/**
 * Copy everything from the Supabase project to the Cloudflare Worker: every
 * shared project (document, version, all four tokens), its change history,
 * its proposals and its images. Image URLs inside documents, history and
 * proposals are rewritten from Supabase Storage to the Worker (same paths).
 *
 * Safe to run more than once: projects, history and proposals are replaced,
 * images already on the Worker are skipped. Run it once as a rehearsal, then
 * again after freezing Supabase (see worker/README.md, "Cutover").
 *
 *   SUPABASE_SECRET_KEY=sb_secret_…   (or the legacy service_role key; Dashboard → Project Settings → API Keys)
 *   WORKER_URL=https://timeline-planner.<you>.workers.dev
 *   ADMIN_SECRET=…                    (the Worker's ADMIN_SECRET)
 *   npx tsx scripts/migrate-to-cloudflare.ts [--dry-run] [--only <project id>] [--skip-images]
 */

const SB_URL = (process.env.SUPABASE_URL ?? 'https://qrkywsxdujxlognlthts.supabase.co').replace(/\/+$/, '')
const SB_KEY = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
const WORKER = (process.env.WORKER_URL ?? '').replace(/\/+$/, '')
const ADMIN = process.env.ADMIN_SECRET ?? ''
const args = process.argv.slice(2)
const DRY = args.includes('--dry-run')
const SKIP_IMAGES = args.includes('--skip-images')
const ONLY = args.includes('--only') ? args[args.indexOf('--only') + 1] : null

const OLD_IMG = `${SB_URL}/storage/v1/object/public/timeline-images/`
const NEW_IMG = `${WORKER}/storage/v1/object/public/timeline-images/`
const PAGE = 500

function die(msg: string): never { console.error(msg); process.exit(1) }
if (!SB_KEY) die('Set SUPABASE_SECRET_KEY (a secret / service_role key: the tables are only readable with it).')
if (!DRY && (!WORKER || !ADMIN)) die('Set WORKER_URL and ADMIN_SECRET (or pass --dry-run).')

// Secret keys (sb_secret_…) go in `apikey` only; legacy JWT keys also as Bearer.
const sbHeaders: Record<string, string> = { apikey: SB_KEY, ...(SB_KEY.startsWith('eyJ') ? { Authorization: `Bearer ${SB_KEY}` } : {}) }

async function sbGet<T>(path: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${SB_URL}${path}`, { headers: sbHeaders })
    if (res.ok) return res.json() as Promise<T>
    if (attempt >= 4 || res.status < 500) die(`Supabase ${path}: ${res.status} ${await res.text()}`)
    await new Promise(r => setTimeout(r, 1000 * attempt))
  }
}

/** Every row of a table query, page by page. */
async function sbAll<T>(table: string, query: string): Promise<T[]> {
  const out: T[] = []
  for (let offset = 0; ; offset += PAGE) {
    const rows = await sbGet<T[]>(`/rest/v1/${table}?${query}&limit=${PAGE}&offset=${offset}`)
    out.push(...rows)
    if (rows.length < PAGE) return out
  }
}

async function worker(method: string, path: string, body?: unknown, contentType = 'application/json'): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${WORKER}${path}`, {
      method,
      headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': contentType },
      body: body === undefined ? undefined : contentType === 'application/json' ? JSON.stringify(body) : (body as BodyInit),
    })
    if (res.ok) return res.json()
    if (attempt >= 4 || res.status < 500) die(`Worker ${method} ${path}: ${res.status} ${await res.text()}`)
    await new Promise(r => setTimeout(r, 1000 * attempt))
  }
}

/** Point Supabase Storage URLs at the Worker, anywhere inside a JSON value. */
function rehost<T>(x: T): T {
  if (x === null || x === undefined) return x
  const text = JSON.stringify(x)
  return text.includes(OLD_IMG) ? JSON.parse(text.split(OLD_IMG).join(NEW_IMG)) : x
}

interface TimelineRow {
  id: string; name: string; doc: unknown; version: number; created_at: string; updated_at: string
  edit_token: string; suggest_token: string; view_token: string; api_token: string | null
}
interface HistoryRow { id: number; col: string; entity_id: string; kind: string; before: unknown; after: unknown; author: unknown; source: string; at: string }
interface ProposalRow { id: string; title: string; summary: string; author: string; base_version: number; changes: unknown; decisions: unknown; status: string; created_at: string; updated_at: string }
interface StorageObject { name: string; id: string | null; metadata?: { mimetype?: string; size?: number } }

/** Files under one folder of the bucket (Storage lists one level at a time). */
async function listImages(prefix: string): Promise<{ path: string; type: string }[]> {
  const out: { path: string; type: string }[] = []
  for (let offset = 0; ; offset += 1000) {
    const res = await fetch(`${SB_URL}/storage/v1/object/list/timeline-images`, {
      method: 'POST',
      headers: { ...sbHeaders, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }),
    })
    if (!res.ok) die(`Storage list ${prefix}: ${res.status} ${await res.text()}`)
    const rows = (await res.json()) as StorageObject[]
    for (const o of rows) {
      if (o.id === null) out.push(...await listImages(`${prefix}${o.name}/`)) // a sub-folder
      else out.push({ path: `${prefix}${o.name}`, type: o.metadata?.mimetype ?? 'application/octet-stream' })
    }
    if (rows.length < 1000) return out
  }
}

async function copyImages(projectId: string): Promise<{ copied: number; skipped: number }> {
  let copied = 0, skipped = 0
  for (const img of await listImages(`${projectId}/`)) {
    const exists = await fetch(`${NEW_IMG}${img.path}`, { method: 'HEAD' })
    if (exists.ok) { skipped++; continue }
    const src = await fetch(`${OLD_IMG}${img.path}`)
    if (!src.ok) { console.warn(`    ! could not download ${img.path} (${src.status})`); continue }
    await worker('PUT', `/admin/images/${img.path}`, await src.arrayBuffer(), src.headers.get('content-type') ?? img.type)
    copied++
  }
  return { copied, skipped }
}

async function main() {
  console.log(`${DRY ? 'DRY RUN — ' : ''}Supabase ${SB_URL} → ${WORKER || '(no worker)'}`)
  const timelines = await sbAll<TimelineRow>('timelines',
    `select=id,name,doc,version,created_at,updated_at,edit_token,suggest_token,view_token,api_token&order=id${ONLY ? `&id=eq.${ONLY}` : ''}`)
  console.log(`${timelines.length} project(s)`)
  const totals = { projects: 0, history: 0, proposals: 0, images: 0 }
  for (const t of timelines) {
    const history = await sbAll<HistoryRow>('timeline_history', `select=*&timeline_id=eq.${t.id}&order=id`)
    const proposals = await sbAll<ProposalRow>('timeline_proposals', `select=*&timeline_id=eq.${t.id}&order=created_at`)
    console.log(`- ${t.name} [${t.id}] v${t.version}: ${history.length} history, ${proposals.length} proposals`)
    if (DRY) { totals.projects++; totals.history += history.length; totals.proposals += proposals.length; continue }

    await worker('PUT', `/admin/projects/${t.id}`, {
      id: t.id, name: t.name, doc: rehost(t.doc), version: t.version, createdAt: t.created_at, updatedAt: t.updated_at,
      tokens: { edit: t.edit_token, suggest: t.suggest_token, view: t.view_token, api: t.api_token },
    })
    for (let i = 0; i < history.length || i === 0; i += PAGE) {
      const rows = history.slice(i, i + PAGE).map(h => ({
        col: h.col, entityId: h.entity_id, kind: h.kind, before: rehost(h.before), after: rehost(h.after),
        author: h.author ?? {}, source: h.source, at: h.at,
      }))
      await worker('POST', `/admin/projects/${t.id}/history`, { rows, replace: i === 0 })
    }
    if (proposals.length) {
      await worker('POST', `/admin/projects/${t.id}/proposals`, {
        rows: proposals.map(p => ({
          id: p.id, title: p.title, summary: p.summary, author: p.author, baseVersion: p.base_version,
          changes: rehost(p.changes), decisions: p.decisions, status: p.status, createdAt: p.created_at, updatedAt: p.updated_at,
        })),
      })
    }
    const img = SKIP_IMAGES ? { copied: 0, skipped: 0 } : await copyImages(t.id)
    const stats = await worker('GET', `/admin/projects/${t.id}/stats`)
    const okVersion = stats.version === t.version
    const okHistory = stats.history === history.length
    const okProposals = stats.proposals === proposals.length
    console.log(`    → worker v${stats.version} ${okVersion ? '✓' : '✗'}, history ${stats.history} ${okHistory ? '✓' : '✗'}, proposals ${stats.proposals} ${okProposals ? '✓' : '✗'}, images +${img.copied} (${img.skipped} already there)`)
    if (!okVersion || !okHistory || !okProposals) die('    mismatch — stopping')
    totals.projects++; totals.history += history.length; totals.proposals += proposals.length; totals.images += img.copied
  }
  console.log(`\n${DRY ? 'would copy' : 'copied'}: ${totals.projects} projects, ${totals.history} history rows, ${totals.proposals} proposals${DRY ? '' : `, ${totals.images} new images`}`)
}

main().catch(e => { console.error(e); process.exit(1) })
