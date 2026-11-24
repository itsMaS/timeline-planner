/**
 * MCP (Model Context Protocol) server for one project, so that any AI client
 * that speaks MCP (Claude, ChatGPT, Gemini CLI, Cursor, VS Code, …) can read
 * and update a timeline as a "connector". Served by the `mcp` Edge Function
 * (`supabase/functions/mcp/src.ts`), which only wires `handleMcp` to
 * `Deno.serve`; everything here is plain fetch / Request / Response, so it
 * also runs under Node for testing.
 *
 * Transport: MCP "Streamable HTTP", stateless. Every JSON-RPC message is a
 * POST answered with a JSON body (no SSE stream, no session id), which every
 * current client accepts.
 *
 * Auth: the project's API token, normally the last path segment of the
 * connector URL (`…/functions/v1/mcp/<token>`); `?token=` and
 * `Authorization: Bearer <token>` work too. Each tool calls the same
 * token-checked `api_*` RPCs as any other API client, so the connector can do
 * exactly what the token can (see API.md) and nothing more.
 */
import { isoOfPos, posOfISO } from '../model/calendar'
import { attachmentsFor, fieldDisplayName, formatValue, isDerived, locationOf, readValue, type Owner } from '../model/fields'
import { processorResults } from '../model/processors'
import { timelineView } from '../model/timelines'
import { typeOf } from '../model/layout'
import type { Id, Project } from '../model/types'
import { prepare, queryItems } from './compute'
import { outlineOf } from './outline'

export const MCP_SERVER_VERSION = '1.0.0'
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const DEFAULT_AUTHOR = 'AI connector'

export interface McpEnv {
  supabaseUrl: string
  /** The project's publishable key (public; access is decided by the API token). */
  apikey: string
  fetch?: typeof fetch
}

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, accept, apikey, x-client-info, mcp-session-id, mcp-protocol-version, last-event-id',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'mcp-session-id, mcp-protocol-version',
}

const jsonResponse = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', ...extra } })

/** The API token from the URL path (segment after `mcp`), `?token=` or a Bearer header. */
export function tokenOf(req: Request): string {
  const url = new URL(req.url)
  const q = url.searchParams.get('token')
  if (q) return q.trim()
  const segs = url.pathname.split('/').filter(Boolean)
  const at = segs.lastIndexOf('mcp')
  if (at >= 0 && segs[at + 1]) return decodeURIComponent(segs[at + 1]).trim()
  const auth = req.headers.get('authorization') ?? ''
  const m = /^Bearer\s+(.+)$/i.exec(auth)
  // A Supabase key or JWT in the header is the gateway's business, not ours.
  if (m && !/^(sb_|eyJ)/.test(m[1])) return m[1].trim()
  return ''
}

// ---------------------------------------------------------------- RPC

class ToolError extends Error {}

async function rpc<T = Record<string, unknown>>(env: McpEnv, token: string, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!token) throw new ToolError('This connector URL carries no API token. In Timeline Planner open Share, create an API token and copy the "AI connector URL" next to it.')
  const f = env.fetch ?? fetch
  const res = await f(`${env.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: env.apikey, Authorization: `Bearer ${env.apikey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_api_token: token, ...args }),
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text
    try { msg = (JSON.parse(text) as { message?: string }).message ?? text } catch { /* raw */ }
    throw new ToolError(msg)
  }
  return JSON.parse(text) as T
}

async function readDoc(env: McpEnv, token: string): Promise<{ version: number; doc: Project }> {
  const r = await rpc<{ version: number; doc: unknown }>(env, token, 'api_read')
  return { version: r.version, doc: prepare(r.doc) }
}

// ---------------------------------------------------------------- lookups

const norm = (s: string) => s.trim().toLowerCase()

function pickTimeline(d: Project, wanted: unknown): Project['timelines'][number] | undefined {
  if (typeof wanted !== 'string' || !wanted.trim()) return undefined
  const hit = d.timelines.find(t => t.id === wanted) ?? d.timelines.find(t => norm(t.name) === norm(wanted))
  if (!hit) throw new ToolError(`No timeline "${wanted}" (have: ${d.timelines.map(t => t.name).join(', ')})`)
  return hit
}

interface SchemaField { id: Id; name: string; parentId?: Id | null; kind: string }

/** A field by id, by name, or by "Group.child" (case-insensitive); errors list the candidates. */
function pickField(fields: SchemaField[], wanted: string): SchemaField {
  const byId = fields.find(f => f.id === wanted)
  if (byId) return byId
  const w = norm(wanted)
  const full = (f: SchemaField) => {
    const parent = f.parentId ? fields.find(g => g.id === f.parentId) : undefined
    return parent ? `${parent.name}.${f.name}` : f.name
  }
  let hits = fields.filter(f => norm(full(f)) === w)
  if (!hits.length) hits = fields.filter(f => norm(f.name) === w)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) throw new ToolError(`Several fields are called "${wanted}": ${hits.map(f => `${full(f)} [${f.id}]`).join(', ')}. Pass the id.`)
  throw new ToolError(`No field "${wanted}". Fields: ${fields.map(f => full(f)).join(', ')}`)
}

async function schemaFields(env: McpEnv, token: string): Promise<SchemaField[]> {
  const s = await rpc<{ fields: SchemaField[] }>(env, token, 'api_schema')
  return s.fields ?? []
}

// ---------------------------------------------------------------- views for the model

/** Effective field values of an item or section by display name, formatted as the app shows them. */
function fieldsOf(view: Project, owner: Owner): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { att, field } of attachmentsFor(view, owner)) {
    if (field.kind === 'group') continue
    const v = readValue(view, owner, field, att)
    if (v === null) continue
    const name = fieldDisplayName(view, field) + (isDerived(field) ? ' (derived)' : '')
    out[name] = formatValue(view, field, v)
  }
  return out
}

function itemSummary(d: Project, id: Id, fullDescription: boolean) {
  const it = d.items.find(i => i.id === id)!
  const view = timelineView(d, it.timelineId)
  const settings = d.timelines.find(t => t.id === it.timelineId)?.settings ?? d.settings
  const owner: Owner = { kind: 'item', entity: it }
  const desc = it.description.trim()
  return {
    id: it.id,
    title: it.title,
    type: typeOf(d, it)?.name ?? null,
    timeline: d.timelines.length > 1 ? d.timelines.find(t => t.id === it.timelineId)?.name : undefined,
    location: locationOf(d, owner),
    pos: it.pos,
    ...(settings.unit.preset === 'calendar' ? { date: isoOfPos(it.pos, settings.unit.baseDate) } : {}),
    duration: it.duration,
    layer: it.layerId ? d.layers.find(l => l.id === it.layerId)?.name : undefined,
    tags: it.tags,
    link: it.link || undefined,
    description: fullDescription || desc.length <= 300 ? desc || undefined : desc.slice(0, 300) + '…',
    fields: fieldsOf(view, owner),
  }
}

function sectionSummary(d: Project, sc: Project['sections'][number]) {
  const view = timelineView(d, sc.timelineId)
  const owner: Owner = { kind: 'section', entity: sc }
  const settings = d.timelines.find(t => t.id === sc.timelineId)?.settings ?? d.settings
  const processors: Record<string, string> = {}
  for (const r of processorResults(view, sc)) processors[r.proc.name] = r.error ? `error: ${r.error}` : r.text
  return {
    id: sc.id,
    name: sc.name,
    level: d.hierarchyLevels[sc.depth]?.name ?? `depth ${sc.depth}`,
    timeline: d.timelines.length > 1 ? d.timelines.find(t => t.id === sc.timelineId)?.name : undefined,
    location: locationOf(d, owner),
    start: sc.start,
    end: sc.end,
    ...(settings.unit.preset === 'calendar' ? { startDate: isoOfPos(sc.start, settings.unit.baseDate), endDate: isoOfPos(sc.end, settings.unit.baseDate) } : {}),
    description: sc.description?.trim() || undefined,
    fields: fieldsOf(view, owner),
    processors,
  }
}

// ---------------------------------------------------------------- tools

type Args = Record<string, unknown>
interface Tool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  readOnly: boolean
  run: (env: McpEnv, token: string, a: Args) => Promise<unknown>
}

const str = (description: string) => ({ type: 'string', description })
const strList = (description: string) => ({ type: 'array', items: { type: 'string' }, description })
const author = { author: str(`Name shown in the project's history for this change (default "${DEFAULT_AUTHOR}"). Use something like "Claude for Martin".`) }
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
const s = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

const EXPR_HELP = 'Rule expression in the app\'s filter language. Names are field names (case-insensitive, [brackets] for spaces/symbols, Group.child for composites) or built-ins: title, type, tags, layer, pos, duration, end, description, link, id, section, sections, timeline. Operators: and, or, not, = != < <= > >=, contains, has, one of (a, b), is set, is empty, + - * /. Functions: if, min, max, abs, round, floor, ceil, len, sum, avg, coalesce, lower, upper. Bare words are text, so Status = Done works. Examples: "type = Checkpoint and Implemented = no", "tags has boss or [VFX Scope] >= 10", "section contains Forest". Empty matches every item.'

const TOOLS: Tool[] = [
  {
    name: 'get_outline', title: 'Project outline', readOnly: true,
    description: 'Start here. A plain-text outline of the project: hierarchy levels, fields (with kinds, composites and formulas), processors, types, layers, then every timeline with its sections (nested by level, with position ranges) and the items inside them (type, title, [id], position, tags, short description). Ids in [brackets] are what the other tools take.',
    inputSchema: obj({ timeline: str('Optional timeline name or id to outline only that one.') }),
    run: async (env, token, a) => {
      const { version, doc } = await readDoc(env, token)
      const tl = pickTimeline(doc, a.timeline)
      const d = tl ? { ...doc, timelines: [tl] } : doc
      return `version ${version}\n${outlineOf(d)}`
    },
  },
  {
    name: 'get_schema', title: 'Project schema', readOnly: true,
    description: 'The schema as JSON: timelines (with unit settings), fields (kind, dropdown options, min/max, composites, formulas, which types/levels they attach to via types[].fields and hierarchyLevels[].fields), field folders, types, type folders, hierarchy levels, layers, processors and every tag in use. Use it before writing field values to know the allowed options.',
    inputSchema: obj({}),
    run: (env, token) => rpc(env, token, 'api_schema'),
  },
  {
    name: 'query_items', title: 'Find items', readOnly: true,
    description: 'Find items with a rule expression and/or by id, and return each with its type, location (timeline › sections · position), tags, link, description and every field value (defaults and derived values included, formatted as the app shows them).',
    inputSchema: obj({
      where: str(EXPR_HELP),
      ids: strList('Optional item ids to return (combined with where).'),
      timeline: str('Optional timeline name or id.'),
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum items returned (default 100).' },
      full_descriptions: { type: 'boolean', description: 'Return descriptions in full instead of cut at 300 characters.' },
    }),
    run: async (env, token, a) => {
      const { version, doc } = await readDoc(env, token)
      const tl = pickTimeline(doc, a.timeline)
      let ids: Id[]
      try { ids = queryItems(doc, s(a.where) ?? '', tl ? [tl.id] : undefined) } catch (e) { throw new ToolError((e as Error).message) }
      if (Array.isArray(a.ids) && a.ids.length) {
        const want = new Set(a.ids.map(String))
        ids = ids.filter(id => want.has(id))
      }
      const limit = typeof a.limit === 'number' ? Math.max(1, Math.min(500, Math.floor(a.limit))) : 100
      return {
        version,
        total: ids.length,
        ...(ids.length > limit ? { note: `Showing the first ${limit}; narrow the query or raise limit.` } : {}),
        items: ids.slice(0, limit).map(id => itemSummary(doc, id, a.full_descriptions === true)),
      }
    },
  },
  {
    name: 'list_sections', title: 'List sections', readOnly: true,
    description: 'Every section (chapters, levels, … as the project names its hierarchy) with its level, location, range, description, field values and processor results (computed aggregates such as "Remaining VFX: 12 / 30").',
    inputSchema: obj({
      timeline: str('Optional timeline name or id.'),
      level: str('Optional hierarchy level name to list only that level.'),
    }),
    run: async (env, token, a) => {
      const { version, doc } = await readDoc(env, token)
      const tl = pickTimeline(doc, a.timeline)
      const lvl = s(a.level)
      const depth = lvl ? doc.hierarchyLevels.findIndex(l => norm(l.name) === norm(lvl)) : -1
      if (lvl && depth < 0) throw new ToolError(`No hierarchy level "${lvl}" (have: ${doc.hierarchyLevels.map(l => l.name).join(', ')})`)
      const secs = doc.sections
        .filter(sc => (!tl || sc.timelineId === tl.id) && (depth < 0 || sc.depth === depth))
        .sort((x, y) => doc.timelines.findIndex(t => t.id === x.timelineId) - doc.timelines.findIndex(t => t.id === y.timelineId) || x.start - y.start || x.depth - y.depth)
      return { version, sections: secs.map(sc => sectionSummary(doc, sc)) }
    },
  },
  {
    name: 'get_version', title: 'Project version', readOnly: true,
    description: 'Cheap freshness check: { id, name, version, updatedAt }. version goes up by one on every save from the app or the API.',
    inputSchema: obj({}),
    run: (env, token) => rpc(env, token, 'api_version'),
  },
  {
    name: 'set_field', title: 'Set a field value', readOnly: false,
    description: 'Set one field on an item or a section. The field must be attached to the item\'s type (or its folders) or the section\'s level. Values: text → string; int/float → number within min/max; toggle → true/false; select → one option or a list of options (exact option names from get_schema); ref → one id or a list of item/section ids. null unsets (the default applies again). Derived fields and composites cannot be set (set a composite\'s children).',
    inputSchema: obj({
      entity_id: str('Item or section id.'),
      field: str('Field id or name ("Group.child" for a composite\'s child).'),
      value: { type: ['string', 'number', 'boolean', 'array', 'null'], items: { type: 'string' }, description: 'The new value, or null to unset.' },
      ...author,
    }, ['entity_id', 'field', 'value']),
    run: async (env, token, a) => {
      const field = pickField(await schemaFields(env, token), String(a.field ?? ''))
      return rpc(env, token, 'api_set_field', { p_entity_id: a.entity_id, p_field_id: field.id, p_value: a.value ?? null, p_author: s(a.author) ?? DEFAULT_AUTHOR })
    },
  },
  {
    name: 'set_tags', title: 'Add or remove tags', readOnly: false,
    description: 'Add and/or remove tags on an item. Existing order is kept; duplicates and blanks are dropped.',
    inputSchema: obj({ item_id: str('Item id.'), add: strList('Tags to add.'), remove: strList('Tags to remove.'), ...author }, ['item_id']),
    run: (env, token, a) => rpc(env, token, 'api_set_tags', { p_item_id: a.item_id, p_add: a.add ?? [], p_remove: a.remove ?? [], p_author: s(a.author) ?? DEFAULT_AUTHOR }),
  },
  {
    name: 'update_item', title: 'Edit item text', readOnly: false,
    description: 'Change an item\'s title, description (Markdown) and/or link. Position, type, layer and timeline cannot be changed through the connector.',
    inputSchema: obj({ item_id: str('Item id.'), title: str('New title.'), description: str('New description (Markdown); replaces the old one.'), link: str('New link (URL).'), ...author }, ['item_id']),
    run: (env, token, a) => {
      const patch: Args = {}
      for (const k of ['title', 'description', 'link']) if (typeof a[k] === 'string') patch[k] = a[k]
      if (!Object.keys(patch).length) throw new ToolError('Nothing to change: give title, description or link.')
      return rpc(env, token, 'api_update_item', { p_item_id: a.item_id, p_patch: patch, p_author: s(a.author) ?? DEFAULT_AUTHOR })
    },
  },
  {
    name: 'create_item', title: 'Create an item', readOnly: false,
    description: 'Create an item of an existing type. Without pos/date it lands after the last item of the given section (or of the timeline). On calendar timelines pass date (YYYY-MM-DD) instead of pos.',
    inputSchema: obj({
      type: str('Type name or id (must exist; the connector cannot create types).'),
      title: str('Title.'),
      timeline: str('Optional timeline name or id (default: the section\'s, else the first).'),
      section: str('Optional section name or id to place it in.'),
      pos: { type: 'number', description: 'Optional position in timeline units.' },
      date: str('Optional date YYYY-MM-DD, calendar timelines only.'),
      duration: { type: 'number', description: 'Optional length (default 0 = a point).' },
      description: str('Optional description (Markdown).'),
      link: str('Optional link.'),
      tags: strList('Optional tags.'),
      fields: { type: 'object', additionalProperties: true, description: 'Optional field values keyed by field name or id, validated like set_field.' },
      ...author,
    }, ['type', 'title']),
    run: async (env, token, a) => {
      const item: Args = { title: a.title }
      const schema = await rpc<{ types: { id: Id }[]; fields: SchemaField[]; timelines: { id: Id; name: string; settings: Project['settings'] }[] }>(env, token, 'api_schema')
      const type = String(a.type ?? '')
      if (schema.types.some(t => t.id === type)) item.typeId = type; else item.typeName = type
      const tlWanted = s(a.timeline)
      const tl = tlWanted ? schema.timelines.find(t => t.id === tlWanted) ?? schema.timelines.find(t => norm(t.name) === norm(tlWanted)) : undefined
      if (tlWanted && !tl) throw new ToolError(`No timeline "${tlWanted}" (have: ${schema.timelines.map(t => t.name).join(', ')})`)
      if (tl) item.timelineId = tl.id
      const sec = s(a.section)
      if (sec) {
        // Ids look like ids; anything else is a name (the API resolves names, case-insensitively).
        if (/^[A-Za-z0-9_-]{6,}$/.test(sec) && !/\s/.test(sec)) {
          const { doc } = await readDoc(env, token)
          if (doc.sections.some(x => x.id === sec)) item.sectionId = sec; else item.sectionName = sec
        } else item.sectionName = sec
      }
      if (typeof a.pos === 'number') item.pos = a.pos
      else if (s(a.date)) {
        const t = tl ?? schema.timelines[0]
        const unit = t?.settings?.unit
        if (unit?.preset !== 'calendar') throw new ToolError(`Timeline "${t?.name}" does not use calendar dates; pass pos instead.`)
        const p = posOfISO(String(a.date), unit.baseDate)
        if (p === null) throw new ToolError(`Not a date: "${a.date}" (use YYYY-MM-DD).`)
        item.pos = p
      }
      if (typeof a.duration === 'number') item.duration = a.duration
      for (const k of ['description', 'link']) if (typeof a[k] === 'string') item[k] = a[k]
      if (Array.isArray(a.tags)) item.tags = a.tags
      if (a.fields && typeof a.fields === 'object') {
        const fv: Args = {}
        for (const [k, v] of Object.entries(a.fields as Args)) fv[pickField(schema.fields, k).id] = v
        item.fieldValues = fv
      }
      return rpc(env, token, 'api_create_item', { p_item: item, p_author: s(a.author) ?? DEFAULT_AUTHOR })
    },
  },
  {
    name: 'create_field', title: 'Create a field', readOnly: false,
    description: 'Create a project-wide field and optionally attach it to types and/or hierarchy levels, file it in a folder or inside a composite. kind is text | int | float | toggle | select | ref | group. Extra settings (options, min, max, decimals, unit, help, required, selectMultiple, refMultiple, refTargets, defaultValue, formula, badge, template, …) go in settings.',
    inputSchema: obj({
      name: str('Field name.'),
      kind: { type: 'string', enum: ['text', 'int', 'float', 'toggle', 'select', 'ref', 'group'], description: 'Field kind (default text). Cannot be changed later through the connector.' },
      attach: strList('Type or hierarchy level names/ids to attach it to (not with group).'),
      folder: str('Optional field folder name or id.'),
      group: str('Optional composite (group field) name or id to put it in.'),
      settings: { type: 'object', additionalProperties: true, description: 'Any settings update_field accepts, e.g. { "options": ["Planned", "Done"], "defaultValue": "Planned" }.' },
      ...author,
    }, ['name']),
    run: (env, token, a) => {
      const field: Args = { ...(a.settings && typeof a.settings === 'object' ? a.settings as Args : {}), name: a.name }
      if (s(a.kind)) field.kind = a.kind
      if (Array.isArray(a.attach) && a.attach.length) field.attach = a.attach
      if (s(a.folder)) field.folder = a.folder
      if (s(a.group)) field.group = a.group
      return rpc(env, token, 'api_create_field', { p_field: field, p_author: s(a.author) ?? DEFAULT_AUTHOR })
    },
  },
  {
    name: 'update_field', title: 'Change field settings', readOnly: false,
    description: 'Change a field\'s settings: name, help, unit, formula, template, required, showInTooltip, showName, selectMultiple, refMultiple, refShowLinks, badge, min, max, decimals, maxLength, options, refTargets, defaultValue. Kind, children, parent and folder cannot be changed. Changing options does not rewrite stored values.',
    inputSchema: obj({
      field: str('Field id or name.'),
      patch: { type: 'object', additionalProperties: true, description: 'The settings to change, e.g. { "options": ["Planned", "In progress", "Done", "Shipped"] }.' },
      ...author,
    }, ['field', 'patch']),
    run: async (env, token, a) => {
      const field = pickField(await schemaFields(env, token), String(a.field ?? ''))
      return rpc(env, token, 'api_update_field', { p_field_id: field.id, p_patch: a.patch ?? {}, p_author: s(a.author) ?? DEFAULT_AUTHOR })
    },
  },
]

export const MCP_TOOL_NAMES = TOOLS.map(t => t.name)

const INSTRUCTIONS = `Timeline Planner project: a planning timeline (for example a game's levels and checkpoints, a film, a project plan or a life story).
Model: a project has one or more timelines (tabs). Each timeline holds sections (nested by hierarchy level, e.g. Chapter > Level, each with a start-end range) and items (points or spans at a position; each item has a type, title, description, tags, link and field values). Fields, types, levels, layers and processors are shared by the whole project. Processors are computed per section (sums, counts, … over the items inside).
Start with get_outline for orientation (ids are in [brackets]), get_schema for exact field options, query_items to find items with a rule expression and read their field values, list_sections for section fields and processor results.
You can: set field values on items and sections, add/remove tags, edit an item's title/description/link, create items of existing types, create fields and change field settings. You cannot delete anything, move items, or change types, levels, layers or timelines; tell the user to do that in the app.
Every write is recorded in the project's history with an author name; pass author to say who asked for it. Changes reach open browser tabs within a few seconds.`

// ---------------------------------------------------------------- JSON-RPC

interface RpcMsg { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const ok = (id: RpcMsg['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const err = (id: RpcMsg['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

async function callTool(env: McpEnv, token: string, name: string, args: Args) {
  const tool = TOOLS.find(t => t.name === name)
  if (!tool) return null
  try {
    const out = await tool.run(env, token, args ?? {})
    return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }], isError: false }
  } catch (e) {
    const msg = e instanceof ToolError ? e.message : `Unexpected error: ${(e as Error)?.message ?? String(e)}`
    return { content: [{ type: 'text', text: msg }], isError: true }
  }
}

async function dispatch(env: McpEnv, token: string, m: RpcMsg): Promise<object | null> {
  const isNotification = m.id === undefined
  if (!m || typeof m.method !== 'string') return isNotification ? null : err(m?.id, -32600, 'Invalid request')
  if (isNotification) return null // notifications/initialized, notifications/cancelled, …
  const p = m.params ?? {}
  switch (m.method) {
    case 'initialize': {
      const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : ''
      return ok(m.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'timeline-planner', title: 'Timeline Planner', version: MCP_SERVER_VERSION },
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping': return ok(m.id, {})
    case 'tools/list':
      return ok(m.id, {
        tools: TOOLS.map(t => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: t.readOnly, openWorldHint: false },
        })),
      })
    case 'tools/call': {
      const res = await callTool(env, token, String(p.name ?? ''), (p.arguments ?? {}) as Args)
      return res ? ok(m.id, res) : err(m.id, -32602, `Unknown tool: ${String(p.name)}`)
    }
    // Capabilities we do not declare; answered empty for clients that ask anyway.
    case 'resources/list': return ok(m.id, { resources: [] })
    case 'resources/templates/list': return ok(m.id, { resourceTemplates: [] })
    case 'prompts/list': return ok(m.id, { prompts: [] })
    default: return err(m.id, -32601, `Method not found: ${m.method}`)
  }
}

/** Handle one HTTP request to the connector URL. */
export async function handleMcp(req: Request, env: McpEnv): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (req.method !== 'POST') {
    // No server-initiated stream and no sessions: GET / DELETE are not offered.
    return jsonResponse(err(null, -32000, 'Timeline Planner MCP connector: POST JSON-RPC messages to this URL. Add it as a custom connector (MCP server, Streamable HTTP) in your AI client.'), 405, { Allow: 'POST, OPTIONS' })
  }
  let body: unknown
  try { body = await req.json() } catch { return jsonResponse(err(null, -32700, 'Parse error: body must be JSON'), 400) }
  const token = tokenOf(req)
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(m => dispatch(env, token, m as RpcMsg)))).filter(Boolean)
    return out.length ? jsonResponse(out) : new Response(null, { status: 202, headers: CORS })
  }
  const out = await dispatch(env, token, body as RpcMsg)
  return out ? jsonResponse(out) : new Response(null, { status: 202, headers: CORS })
}

