import { DurableObject } from 'cloudflare:workers'
import type { Env } from './env'
import type { Role } from './directory'
import * as ops from './apiOps'
import { fail, isoOf, nowIso } from './util'

/**
 * One shared project: the document, its version, change history, proposals
 * and the live channel (WebSockets) of everyone who has it open. A Durable
 * Object runs one request at a time and its SQLite calls are synchronous, so
 * every check-then-write below is atomic (what `share_save_if` and the
 * `api_*` writes relied on Postgres row locks for).
 *
 * Storage (SQLite, per object):
 *   meta(k, v)              id, name, version, created_at, updated_at and the four tokens
 *   doc_chunks(seq, data)   the document JSON, split so no row passes SQLite's 2 MB limit
 *   history(…)              entity-level changes, newest 200 per entity
 *   proposals(…)            suggested changes awaiting review
 */

const CHUNK = 400_000 // characters; ≤ 1.6 MB even at 4 bytes per character
const KEEP_PER_ENTITY = 200
const MAX_HISTORY_JSON = 1_500_000
const API_COLOR = '#0ea5e9'

type Json = Record<string, unknown>
interface Meta { id: string; name: string; version: number; created_at: string; updated_at: string; edit: string | null; suggest: string | null; view: string | null; api: string | null }
interface Attachment { role: Role; token: string; key: string | null; meta: { name?: string; color?: string; role?: string } | null }

export interface ProjectRecord {
  id: string; name: string; doc: unknown; version: number; createdAt?: string | null; updatedAt?: string | null
  tokens: { edit: string; suggest: string; view: string; api: string | null }
}

export interface HistoryRow { col: string; entityId: string; kind: string; before: unknown; after: unknown; author?: unknown; source?: string; at?: string | null }
export interface ProposalRecord {
  id: string; title: string; summary: string; author: string; baseVersion: number; changes: unknown; decisions: unknown; status: string; createdAt?: string | null; updatedAt?: string | null
}

const parse = (s: string | null): any => (s === null ? null : JSON.parse(s))

export class ProjectDO extends DurableObject<Env> {
  private sql: SqlStorage
  private docText: string | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`create table if not exists meta (k text primary key, v text)`)
    this.sql.exec(`create table if not exists doc_chunks (seq integer primary key, data text not null)`)
    this.sql.exec(`create table if not exists history (
      id integer primary key autoincrement, col text not null, entity_id text not null, kind text not null,
      before text, after text, author text not null, source text not null, at text not null)`)
    this.sql.exec(`create index if not exists history_entity on history (entity_id, at desc, id desc)`)
    this.sql.exec(`create table if not exists proposals (
      id text primary key, title text not null, summary text not null, author text not null, base_version integer not null,
      changes text not null, decisions text not null, status text not null, created_ms integer not null, updated_ms integer not null)`)
    this.sql.exec(`create index if not exists proposals_created on proposals (created_ms)`)
    // Sockets that sent "ping" get "pong" without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'))
  }

  // ---------------------------------------------------------------- storage

  private meta(): Meta | null {
    const rows = this.sql.exec<{ k: string; v: string | null }>(`select k, v from meta`).toArray()
    if (!rows.length) return null
    const m: Record<string, string | null> = {}
    for (const r of rows) m[r.k] = r.v
    return {
      id: m.id ?? '', name: m.name ?? 'Untitled', version: Number(m.version ?? 1),
      created_at: m.created_at ?? nowIso(), updated_at: m.updated_at ?? nowIso(),
      edit: m.edit ?? null, suggest: m.suggest ?? null, view: m.view ?? null, api: m.api ?? null,
    }
  }

  private setMeta(patch: Partial<Record<keyof Meta, string | number | null>>): void {
    for (const [k, v] of Object.entries(patch)) this.sql.exec(`insert or replace into meta (k, v) values (?, ?)`, k, v === null ? null : String(v))
  }

  private must(): Meta {
    return this.meta() ?? fail('This project does not exist')
  }

  private readDocText(): string {
    if (this.docText === null) {
      const parts = this.sql.exec<{ data: string }>(`select data from doc_chunks order by seq`).toArray()
      this.docText = parts.length ? parts.map(p => p.data).join('') : '{}'
    }
    return this.docText
  }

  private writeDocText(text: string): void {
    this.sql.exec(`delete from doc_chunks`)
    for (let i = 0, seq = 0; i < text.length; i += CHUNK, seq++) this.sql.exec(`insert into doc_chunks (seq, data) values (?, ?)`, seq, text.slice(i, i + CHUNK))
    this.docText = text
  }

  /** Save a whole document and bump the version; returns the new version. */
  private commitDoc(text: string, name?: string | null): number {
    const m = this.must()
    const version = m.version + 1
    this.ctx.storage.transactionSync(() => {
      this.writeDocText(text)
      this.setMeta({ version, updated_at: nowIso(), ...(name ? { name } : {}) })
    })
    return version
  }

  /** `{…fields, "doc": <stored JSON>}` without parsing and re-serialising the document. */
  private withDoc(fields: Json): string {
    const head = JSON.stringify(fields)
    return `${head.slice(0, -1)}${head.length > 2 ? ',' : ''}"doc":${this.readDocText()}}`
  }

  // ---------------------------------------------------------------- lifecycle

  /** Create or overwrite the project (new share, or the Supabase import). */
  init(rec: ProjectRecord): void {
    this.ctx.storage.transactionSync(() => {
      this.writeDocText(JSON.stringify(rec.doc ?? {}))
      this.setMeta({
        id: rec.id, name: rec.name || 'Untitled', version: rec.version,
        created_at: isoOf(rec.createdAt) ?? nowIso(), updated_at: isoOf(rec.updatedAt) ?? nowIso(),
        edit: rec.tokens.edit, suggest: rec.tokens.suggest, view: rec.tokens.view, api: rec.tokens.api,
      })
    })
  }

  info(): { id: string; name: string; version: number; updatedAt: string; tokens: Record<Role, string | null> } | null {
    const m = this.meta()
    if (!m) return null
    return { id: m.id, name: m.name, version: m.version, updatedAt: m.updated_at, tokens: { edit: m.edit, suggest: m.suggest, view: m.view, api: m.api } }
  }

  setToken(role: Role, token: string | null): void {
    const m = this.must()
    const old = m[role]
    this.setMeta({ [role]: token })
    // Whoever is connected with the old link loses the live channel too.
    if (old && old !== token) for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null
      if (a?.token === old) try { ws.close(4001, 'link regenerated') } catch { /* gone */ }
    }
  }

  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) try { ws.close(4004, 'deleted') } catch { /* gone */ }
    this.docText = null
    await this.ctx.storage.deleteAll()
  }

  // ---------------------------------------------------------------- share_* (JSON text answers)

  open(role: Role): string {
    const m = this.must()
    return this.withDoc({
      id: m.id, name: m.name, version: m.version,
      editToken: role === 'edit' ? m.edit : null,
      suggestToken: role === 'edit' || role === 'suggest' ? m.suggest : null,
      viewToken: m.view,
      // Without accounts, whoever holds the edit link administers the project
      // (what the live Supabase project did, with anonymous sign-ins off).
      apiToken: role === 'edit' ? m.api : null,
      role,
      owner: role === 'edit',
    })
  }

  pull(version: number): string {
    const m = this.meta()
    if (!m) return '{"gone":true}'
    if (m.version <= Number(version ?? 0)) return JSON.stringify({ version: m.version })
    return this.withDoc({ version: m.version, name: m.name })
  }

  save(name: string | null, doc: unknown): Json {
    if (!this.meta()) return { gone: true }
    return { version: this.commitDoc(JSON.stringify(doc ?? {}), name) }
  }

  saveIf(expected: number, name: string | null, doc: unknown): Json {
    const m = this.meta()
    if (!m) return { gone: true }
    if (m.version !== Number(expected)) return { conflict: true, version: m.version }
    return { version: this.commitDoc(JSON.stringify(doc ?? {}), name) }
  }

  // ---------------------------------------------------------------- history

  private trimHistory(entityIds: Iterable<string>): void {
    for (const id of new Set(entityIds)) {
      this.sql.exec(`delete from history where entity_id = ? and id not in (
        select id from history where entity_id = ? order by at desc, id desc limit ?)`, id, id, KEEP_PER_ENTITY)
    }
  }

  private insertHistory(rows: HistoryRow[], author: unknown, source: string): number {
    let n = 0
    const fit = (v: unknown) => {
      const s = v === undefined || v === null ? null : JSON.stringify(v)
      return s !== null && s.length > MAX_HISTORY_JSON ? JSON.stringify({ truncated: true }) : s
    }
    this.ctx.storage.transactionSync(() => {
      for (const e of rows) {
        if (!['add', 'update', 'remove', 'set'].includes(e.kind) || !e.entityId) continue
        this.sql.exec(`insert into history (col, entity_id, kind, before, after, author, source, at) values (?, ?, ?, ?, ?, ?, ?, ?)`,
          String(e.col ?? ''), String(e.entityId), e.kind, fit(e.before), fit(e.after),
          JSON.stringify(e.author ?? author ?? {}), e.source ?? source, isoOf(e.at) ?? nowIso())
        n++
      }
      this.trimHistory(rows.map(r => String(r.entityId)))
    })
    return n
  }

  historyAppend(author: unknown, source: string | null, entries: unknown): number {
    if (!Array.isArray(entries)) return 0
    return this.insertHistory(entries as HistoryRow[], author && typeof author === 'object' ? author : {}, source || 'edit')
  }

  historyList(entityId: string, limit: number | null): Json[] {
    const n = Math.max(1, Math.min(Number(limit ?? 50) || 50, 200))
    return this.sql.exec<Record<string, any>>(`select * from history where entity_id = ? order by at desc, id desc limit ?`, entityId, n).toArray().map(h => ({
      id: h.id, col: h.col, entityId: h.entity_id, kind: h.kind, before: parse(h.before), after: parse(h.after),
      author: parse(h.author), source: h.source, at: h.at,
    }))
  }

  // ---------------------------------------------------------------- proposals

  private row(p: Record<string, any>): Json {
    return {
      id: p.id, timelineId: this.must().id, title: p.title, summary: p.summary, author: p.author,
      baseVersion: p.base_version, changes: parse(p.changes), decisions: parse(p.decisions), status: p.status,
      createdAt: new Date(p.created_ms).toISOString(), updatedAt: new Date(p.updated_ms).toISOString(),
    }
  }

  private getRow(id: string): Record<string, any> | undefined {
    return this.sql.exec(`select * from proposals where id = ?`, id).toArray()[0]
  }

  proposalCreate(title: string | null, summary: string | null, author: string | null, baseVersion: number | null, changes: unknown): Json {
    const m = this.must()
    if (!Array.isArray(changes) || !changes.length) fail('A proposal needs at least one change')
    const id = crypto.randomUUID()
    const now = Date.now()
    this.sql.exec(`insert into proposals (id, title, summary, author, base_version, changes, decisions, status, created_ms, updated_ms) values (?, ?, ?, ?, ?, ?, '{}', 'open', ?, ?)`,
      id, title || 'Untitled proposal', summary ?? '', author || 'Someone', baseVersion ?? m.version, JSON.stringify(changes), now, now)
    return this.row(this.getRow(id)!)
  }

  proposalList(since: string | null): Json {
    const m = this.must()
    const all = this.sql.exec<Record<string, any>>(`select * from proposals order by created_ms`).toArray()
    const t = since ? Date.parse(since) : NaN
    return {
      version: m.version,
      ids: all.map(p => p.id),
      rows: all.filter(p => !Number.isFinite(t) || p.updated_ms > t).map(p => this.row(p)),
    }
  }

  proposalGet(id: string): Json | null {
    const p = this.getRow(id)
    return p ? this.row(p) : null
  }

  proposalDecide(id: string, decisions: unknown): Json | null {
    const p = this.getRow(id)
    if (!p) return null
    const merged = { ...(parse(p.decisions) ?? {}), ...(decisions && typeof decisions === 'object' && !Array.isArray(decisions) ? decisions : {}) }
    const changes = (parse(p.changes) ?? []) as { id?: string }[]
    const done = changes.filter(c => c && typeof c.id === 'string' && c.id in merged).length >= changes.length
    // Like the SQL: updated_at moves on every decision, ms-later than the last one so `since` never misses it.
    const now = Math.max(Date.now(), Number(p.updated_ms) + 1)
    this.sql.exec(`update proposals set decisions = ?, status = ?, updated_ms = ? where id = ?`,
      JSON.stringify(merged), done ? 'done' : p.status, now, id)
    return this.row(this.getRow(id)!)
  }

  proposalDelete(id: string): boolean {
    return this.sql.exec(`delete from proposals where id = ?`, id).rowsWritten > 0
  }

  // ---------------------------------------------------------------- import (admin)

  importHistory(rows: HistoryRow[], replace: boolean): number {
    if (replace) this.sql.exec(`delete from history`)
    return this.insertHistory(rows, {}, 'edit')
  }

  importProposals(rows: ProposalRecord[]): number {
    this.ctx.storage.transactionSync(() => {
      for (const p of rows) {
        const created = Date.parse(isoOf(p.createdAt) ?? nowIso())
        const updated = Date.parse(isoOf(p.updatedAt) ?? nowIso())
        this.sql.exec(`insert or replace into proposals (id, title, summary, author, base_version, changes, decisions, status, created_ms, updated_ms) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          p.id, p.title, p.summary ?? '', p.author ?? 'Someone', Number(p.baseVersion ?? 0), JSON.stringify(p.changes ?? []), JSON.stringify(p.decisions ?? {}), p.status ?? 'open', created, updated)
      }
    })
    return rows.length
  }

  stats(): Json {
    const m = this.meta()
    const count = (t: string) => Number(this.sql.exec<{ n: number }>(`select count(*) as n from ${t}`).one().n)
    return { id: m?.id, name: m?.name, version: m?.version, history: count('history'), proposals: count('proposals'), docChars: this.readDocText().length }
  }

  // ---------------------------------------------------------------- api_*

  apiRead(): string {
    const m = this.must()
    return this.withDoc({ id: m.id, name: m.name, version: m.version, updatedAt: m.updated_at })
  }

  apiVersion(): Json {
    const m = this.must()
    return { id: m.id, name: m.name, version: m.version, updatedAt: m.updated_at }
  }

  apiSchema(): Json {
    const m = this.must()
    return { id: m.id, name: m.name, version: m.version, ...ops.schemaOf(JSON.parse(this.readDocText())) }
  }

  /** Run one `api_*` write; returns the JSON answer. */
  apiWrite(op: string, a: Json): Json {
    const m = this.must()
    const doc = JSON.parse(this.readDocText()) as ops.Doc
    let out: ops.WriteOutcome
    switch (op) {
      case 'api_set_field': out = ops.setField(doc, String(a.p_entity_id ?? ''), String(a.p_field_id ?? ''), a.p_value ?? null); break
      case 'api_set_tags': out = ops.setTags(doc, String(a.p_item_id ?? ''), a.p_add ?? null, a.p_remove ?? null); break
      case 'api_update_item': out = ops.updateItem(doc, String(a.p_item_id ?? ''), a.p_patch ?? null); break
      case 'api_create_item': out = ops.createItem(doc, a.p_item ?? null, typeof a.p_author === 'string' ? a.p_author : null); break
      case 'api_create_field': out = ops.createField(doc, a.p_field ?? null); break
      case 'api_update_field': out = ops.updateField(doc, String(a.p_field_id ?? ''), a.p_patch ?? null); break
      default: return fail(`Unknown API function ${op}`)
    }
    if ('unchanged' in out) return { version: m.version, changed: false, ...out.unchanged }
    const c = out.commit
    const who = { name: (typeof a.p_author === 'string' ? a.p_author.trim() : '') || 'API', color: API_COLOR }
    let version = 0
    this.ctx.storage.transactionSync(() => {
      version = this.commitDoc(JSON.stringify(c.doc))
      this.insertHistory(c.history, who, 'api')
    })
    // The same message a tab broadcasts after a local edit; open tabs apply it by id.
    this.broadcast({ t: 'patch', payload: { from: 'api', patch: c.patch } })
    return { version, changed: true, ...c.result }
  }

  // ---------------------------------------------------------------- live channel

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426 })
    const role = (req.headers.get('x-role') ?? 'view') as Role
    const token = req.headers.get('x-token') ?? ''
    const pair = new WebSocketPair()
    const [client, server] = [pair[0], pair[1]]
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment({ role, token, key: null, meta: null } satisfies Attachment)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return
    let msg: { t?: string; key?: unknown; meta?: { name?: unknown; color?: unknown } | null; payload?: unknown }
    try { msg = JSON.parse(message) } catch { return }
    if (!msg || typeof msg !== 'object') return
    const a = ws.deserializeAttachment() as Attachment
    if (msg.t === 'track') {
      const key = typeof msg.key === 'string' ? msg.key.slice(0, 64) : null
      const meta = msg.meta && typeof msg.meta === 'object' ? { name: String(msg.meta.name ?? '').slice(0, 60), color: String(msg.meta.color ?? '').slice(0, 20), role: a.role } : null
      ws.serializeAttachment({ ...a, key, meta } satisfies Attachment)
      this.sendPresence()
    } else if (msg.t === 'patch') {
      // Only editors broadcast edits (the Realtime policy of the old setup).
      if (a.role !== 'edit') return
      this.broadcast({ t: 'patch', payload: msg.payload }, ws)
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try { ws.close(code === 1005 ? 1000 : code, 'bye') } catch { /* already closed */ }
    this.sendPresence(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.sendPresence(ws)
  }

  private broadcast(msg: unknown, except?: WebSocket): void {
    const text = JSON.stringify(msg)
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue
      try { ws.send(text) } catch { /* closing */ }
    }
  }

  private sendPresence(gone?: WebSocket): void {
    const peers = new Map<string, Json>()
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === gone) continue
      const a = ws.deserializeAttachment() as Attachment | null
      if (a?.key && a.meta && !peers.has(a.key)) peers.set(a.key, { key: a.key, ...a.meta })
    }
    const text = JSON.stringify({ t: 'presence', peers: [...peers.values()] })
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === gone) continue
      try { ws.send(text) } catch { /* closing */ }
    }
  }
}

