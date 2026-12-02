/**
 * Timeline Planner backend on Cloudflare: a drop-in for the Supabase project.
 * It answers the same URLs with the same JSON, so the app, the agent CLI, the
 * Unity plugin and AI connectors only change their base URL.
 *
 *   POST /rest/v1/rpc/<fn>                      every share_* / proposal_* / history_* / api_* function
 *   POST /functions/v1/api-query                rule queries + computed values (src/api/query.ts)
 *   POST /functions/v1/mcp/<api token>          the AI connector (src/api/mcp.ts)
 *   GET  /realtime/v1/<token>                   WebSocket: live patches + presence (replaces Supabase Realtime)
 *   POST /storage/v1/object/timeline-images/<project id>/<file>      image upload (edit token in x-timeline-token)
 *   GET  /storage/v1/object/public/timeline-images/<project id>/<file>
 *   /admin/*                                    import from Supabase (Bearer ADMIN_SECRET)
 *
 * Data: a Directory Durable Object maps tokens to projects; each project is
 * its own ProjectDO (document, version, history, proposals, live sockets).
 * Images live in R2.
 */
import { handleMcp } from '../../src/api/mcp'
import { handleApiQuery } from '../../src/api/query'
import { Directory, type Role } from './directory'
import type { Env } from './env'
import { ProjectDO, type HistoryRow, type ProjectRecord, type ProposalRecord } from './project'
import { apiMessage, fail, genToken } from './util'

export { Directory, ProjectDO }

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, prefer, accept, x-timeline-token, mcp-session-id, mcp-protocol-version, last-event-id',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
  'Access-Control-Max-Age': '86400',
}

const json = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body ?? null), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
const pgError = (message: string, status = 400, code = 'P0001') => json({ code, message, details: null, hint: null }, status)

const MOVING = 'Timeline Planner is moving to a new server. Your edits are kept in this browser; try again in a minute.'

const ALL3: Role[] = ['edit', 'suggest', 'view']

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'])
const MAX_IMAGE = 5 * 1024 * 1024

// ---------------------------------------------------------------- lookups

const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'))
const projectStub = (env: Env, id: string) => env.PROJECT.get(env.PROJECT.idFromName(id))

async function resolve(env: Env, token: unknown, roles: Role[]) {
  if (typeof token !== 'string' || !token) return null
  const hit = await directory(env).lookup(token)
  if (!hit || !roles.includes(hit.role)) return null
  return { id: hit.project, role: hit.role, stub: projectStub(env, hit.project) }
}

async function apiProject(env: Env, token: unknown) {
  if (typeof token !== 'string' || !token) fail('API token required')
  const p = await resolve(env, token, ['api'])
  return p ?? fail('Invalid or revoked API token')
}

const s = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const nonEmpty = (v: unknown, fallback: string) => (typeof v === 'string' && v !== '' ? v : fallback)

// ---------------------------------------------------------------- RPC functions

type Fn = (a: Record<string, any>, env: Env) => Promise<unknown>

const FUNCTIONS: Record<string, Fn> = {
  async share_create(a, env) {
    const id = crypto.randomUUID()
    const name = nonEmpty(a.p_name, 'Untitled')
    const tokens = { edit: genToken(), suggest: genToken(), view: genToken(), api: null }
    await projectStub(env, id).init({ id, name, doc: a.p_doc ?? {}, version: 1, tokens })
    await directory(env).setTokens(id, tokens)
    return { id, name, version: 1, editToken: tokens.edit, suggestToken: tokens.suggest, viewToken: tokens.view, role: 'edit', owner: true }
  },
  async share_open(a, env) {
    const p = await resolve(env, a.p_token, ALL3)
    return p ? new RawJson(await p.stub.open(p.role)) : null
  },
  async share_pull(a, env) {
    const p = await resolve(env, a.p_token, ALL3)
    return p ? new RawJson(await p.stub.pull(Number(a.p_version ?? 0))) : { gone: true }
  },
  async share_save(a, env) {
    const p = await resolve(env, a.p_token, ['edit'])
    return p ? p.stub.save(s(a.p_name), a.p_doc) : { gone: true }
  },
  async share_save_if(a, env) {
    const p = await resolve(env, a.p_token, ['edit'])
    return p ? p.stub.saveIf(Number(a.p_expected_version), s(a.p_name), a.p_doc) : { gone: true }
  },
  async share_regenerate(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    const which = a.p_which as Role
    if (!p || !['edit', 'suggest', 'view'].includes(which)) return null
    const token = genToken()
    await directory(env).setToken(p.id, which, token)
    await p.stub.setToken(which, token)
    return { token }
  },
  async share_api_token(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    if (!p) return null
    const info = await p.stub.info()
    if (!info) return null
    let token = info.tokens.api
    switch (a.p_action) {
      case 'get': return { token }
      case 'create': if (!token) token = genToken(); break
      case 'rotate': token = genToken(); break
      case 'revoke': token = null; break
      default: return null
    }
    if (token !== info.tokens.api) {
      await directory(env).setToken(p.id, 'api', token)
      await p.stub.setToken('api', token)
    }
    return { token }
  },
  async share_delete(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    if (!p) return false
    await directory(env).removeProject(p.id)
    await p.stub.destroy()
    await deleteImages(env, p.id)
    return true
  },

  async proposal_create(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit', 'suggest'])
    return p ? p.stub.proposalCreate(s(a.p_title), s(a.p_summary), s(a.p_author), a.p_base_version ?? null, a.p_changes) : null
  },
  async proposal_list(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit', 'suggest'])
    return p ? p.stub.proposalList(s(a.p_since)) : null
  },
  async proposal_get(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit', 'suggest'])
    return p ? p.stub.proposalGet(String(a.p_id ?? '')) : null
  },
  async proposal_decide(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    return p ? p.stub.proposalDecide(String(a.p_id ?? ''), a.p_decisions ?? {}) : null
  },
  async proposal_delete(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    return p ? p.stub.proposalDelete(String(a.p_id ?? '')) : false
  },

  async history_append(a, env) {
    const p = await resolve(env, a.p_edit_token, ['edit'])
    return p ? p.stub.historyAppend(a.p_author ?? {}, s(a.p_source), a.p_entries) : null
  },
  async history_list(a, env) {
    const p = await resolve(env, a.p_token, ALL3)
    return p ? p.stub.historyList(String(a.p_entity_id ?? ''), a.p_limit ?? 50) : null
  },

  async api_read(a, env) { return new RawJson(await (await apiProject(env, a.p_api_token)).stub.apiRead()) },
  async api_version(a, env) { return (await apiProject(env, a.p_api_token)).stub.apiVersion() },
  async api_schema(a, env) { return (await apiProject(env, a.p_api_token)).stub.apiSchema() },
}
for (const op of ['api_set_field', 'api_set_tags', 'api_update_item', 'api_create_item', 'api_create_field', 'api_update_field']) {
  FUNCTIONS[op] = async (a, env) => (await apiProject(env, a.p_api_token)).stub.apiWrite(op, a)
}

/** A JSON answer that is already text (documents are passed through without re-parsing). */
class RawJson { constructor(readonly text: string) {} }

async function rpc(fn: string, req: Request, env: Env): Promise<Response> {
  const handler = FUNCTIONS[fn]
  if (!handler) return pgError(`Could not find the function public.${fn} in the schema cache`, 404, 'PGRST202')
  let args: Record<string, any> = {}
  const text = await req.text()
  if (text.trim()) {
    try { args = JSON.parse(text) } catch { return pgError('Body must be JSON', 400, 'PGRST102') }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return pgError('Body must be a JSON object of parameters', 400, 'PGRST102')
  }
  try {
    const out = await handler(args, env)
    return out instanceof RawJson ? json(out.text) : json(out ?? null)
  } catch (e) {
    const msg = apiMessage(e)
    if (msg !== null) return pgError(msg)
    console.error(`[rpc] ${fn}`, e)
    return pgError('Internal error', 500, 'XX000')
  }
}

// ---------------------------------------------------------------- images (R2)

const IMAGE_PREFIX = '/storage/v1/object/public/timeline-images/'
const UPLOAD_PREFIX = '/storage/v1/object/timeline-images/'

async function getImage(path: string, env: Env): Promise<Response> {
  const obj = await env.IMAGES.get(path)
  if (!obj) return new Response('Not found', { status: 404, headers: CORS })
  const headers = new Headers(CORS)
  obj.writeHttpMetadata(headers)
  headers.set('ETag', obj.httpEtag)
  // Paths are random and never overwritten.
  headers.set('Cache-Control', 'public, max-age=31536000, immutable')
  return new Response(obj.body, { headers })
}

async function uploadImage(path: string, req: Request, env: Env): Promise<Response> {
  const p = await resolve(env, req.headers.get('x-timeline-token'), ['edit'])
  if (!p || path.split('/')[0] !== p.id || path.includes('..')) return json({ message: 'Only editors of this project can upload here' }, 403)
  const type = (req.headers.get('content-type') ?? '').split(';')[0].trim()
  if (!IMAGE_TYPES.has(type)) return json({ message: `Unsupported image type "${type}"` }, 415)
  const body = await req.arrayBuffer()
  if (body.byteLength > MAX_IMAGE) return json({ message: 'Images are limited to 5 MB' }, 413)
  if (await env.IMAGES.head(path)) return json({ message: 'The resource already exists' }, 409)
  await env.IMAGES.put(path, body, { httpMetadata: { contentType: type } })
  return json({ Key: `timeline-images/${path}` })
}

async function deleteImages(env: Env, projectId: string): Promise<void> {
  let cursor: string | undefined
  do {
    const list = await env.IMAGES.list({ prefix: `${projectId}/`, cursor })
    if (list.objects.length) await env.IMAGES.delete(list.objects.map(o => o.key))
    cursor = list.truncated ? list.cursor : undefined
  } while (cursor)
}

// ---------------------------------------------------------------- live channel

async function realtime(token: string, req: Request, env: Env): Promise<Response> {
  if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426, headers: CORS })
  const p = await resolve(env, token, ALL3)
  if (!p) return new Response('Unknown or revoked link', { status: 404, headers: CORS })
  const headers = new Headers(req.headers)
  headers.set('x-role', p.role)
  headers.set('x-token', token)
  return p.stub.fetch(new Request(req.url, { headers }))
}

// ---------------------------------------------------------------- admin (Supabase import)

async function admin(path: string, req: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_SECRET || req.headers.get('authorization') !== `Bearer ${env.ADMIN_SECRET}`) return json({ message: 'Forbidden' }, 403)
  if (path === 'projects' && req.method === 'GET') return json(await directory(env).projects())
  const m = path.match(/^projects\/([0-9a-f-]{8,})(?:\/(history|proposals|stats))?$/i)
  if (m) {
    const [, id, what] = m
    const stub = projectStub(env, id)
    if (!what && req.method === 'PUT') {
      // { id, name, doc, version, createdAt, updatedAt, tokens: {edit, suggest, view, api} }
      const rec = (await req.json()) as ProjectRecord
      if (rec.id !== id) return json({ message: 'id mismatch' }, 400)
      await stub.init(rec)
      await directory(env).setTokens(id, rec.tokens)
      return json({ ok: true })
    }
    if (what === 'history' && req.method === 'POST') {
      const body = (await req.json()) as { rows: HistoryRow[]; replace?: boolean }
      return json({ inserted: await stub.importHistory(body.rows ?? [], body.replace === true) })
    }
    if (what === 'proposals' && req.method === 'POST') {
      const body = (await req.json()) as { rows: ProposalRecord[] }
      return json({ inserted: await stub.importProposals(body.rows ?? []) })
    }
    if (what === 'stats' && req.method === 'GET') return json(await stub.stats())
  }
  const img = path.match(/^images\/(.+)$/)
  if (img && req.method === 'PUT') {
    const type = (req.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim()
    await env.IMAGES.put(img[1], await req.arrayBuffer(), { httpMetadata: { contentType: type } })
    return json({ ok: true })
  }
  return json({ message: 'Not found' }, 404)
}

// ---------------------------------------------------------------- entry

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })

  if (path.startsWith(IMAGE_PREFIX) && (req.method === 'GET' || req.method === 'HEAD')) return getImage(decodeURIComponent(path.slice(IMAGE_PREFIX.length)), env)
  if (path.startsWith('/admin/')) return admin(path.slice('/admin/'.length), req, env)
  if (path === '/' || path === '/health') return json({ service: 'timeline-planner', ok: true, maintenance: env.MAINTENANCE === '1' })

  if (env.MAINTENANCE === '1') return pgError(MOVING, 503)

  // Internal calls (MCP and api-query reading through api_read) skip the network.
  const internal = ((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init), env)) as typeof fetch

  if (path.startsWith('/rest/v1/rpc/') && req.method === 'POST') return rpc(path.slice('/rest/v1/rpc/'.length), req, env)
  if (path === '/functions/v1/api-query') return handleApiQuery(req, { apiUrl: url.origin, apikey: '', fetch: internal })
  if (path === '/functions/v1/mcp' || path.startsWith('/functions/v1/mcp/')) return handleMcp(req, { apiUrl: url.origin, apikey: '', fetch: internal })
  if (path.startsWith('/realtime/v1/')) return realtime(decodeURIComponent(path.slice('/realtime/v1/'.length)), req, env)
  if (path.startsWith(UPLOAD_PREFIX) && req.method === 'POST') return uploadImage(decodeURIComponent(path.slice(UPLOAD_PREFIX.length)), req, env)
  return json({ message: 'Not found' }, 404)
}

export default {
  fetch: handle,
} satisfies ExportedHandler<Env>
