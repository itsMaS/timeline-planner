/**
 * End-to-end check of a Timeline Planner backend (the Cloudflare Worker, or
 * Supabase for comparison): creates a throwaway shared project, exercises
 * every RPC the app, the CLI and the API use, the live channel (when the
 * backend has one), images, api-query and the MCP connector, then deletes it.
 *
 *   npx tsx scripts/backend-smoke.ts http://127.0.0.1:8787
 *   npx tsx scripts/backend-smoke.ts https://timeline-planner.<you>.workers.dev
 *
 * Exits non-zero on the first failed expectation.
 */
import { linearGameTemplate } from '../src/model/templates'

const BASE = (process.argv[2] ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const KEY = 'sb_publishable_kACkHPr69j5z8IQoMostxg_Ync3Z4If'
let failures = 0

function check(cond: unknown, what: string, extra?: unknown) {
  if (cond) { console.log(`  ok  ${what}`); return }
  failures++
  console.log(`  FAIL ${what}`, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400))
}

async function rpc(fn: string, args: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`${BASE}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function ok(fn: string, args: Record<string, unknown>) {
  const r = await rpc(fn, args)
  if (r.status !== 200) throw new Error(`${fn} → ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}

async function main() {
  console.log(`backend: ${BASE}`)
  const doc = linearGameTemplate()
  doc.name = 'Smoke test'

  console.log('share')
  const created = await ok('share_create', { p_name: doc.name, p_doc: doc })
  check(created.editToken && created.viewToken && created.suggestToken && created.role === 'edit', 'share_create returns tokens', created)
  const { editToken: edit, suggestToken: suggest, viewToken: view, id } = created
  const opened = await ok('share_open', { p_token: edit })
  check(opened.id === id && opened.doc?.items?.length === doc.items.length && opened.owner === true, 'share_open (edit) returns the doc')
  const asView = await ok('share_open', { p_token: view })
  check(asView.role === 'view' && asView.editToken === null && asView.suggestToken === null && asView.owner === false, 'share_open (view) hides edit tokens', asView.role)
  const asSuggest = await ok('share_open', { p_token: suggest })
  check(asSuggest.role === 'suggest' && asSuggest.suggestToken === suggest && asSuggest.editToken === null, 'share_open (suggest)')
  check((await ok('share_open', { p_token: 'nope-nope-nope' })) === null, 'share_open unknown token → null')
  check((await ok('share_pull', { p_token: view, p_version: 1 })).version === 1, 'share_pull up to date → version only')
  check((await ok('share_pull', { p_token: 'nope-nope-nope', p_version: 1 })).gone === true, 'share_pull unknown → gone')

  const v1 = opened.version
  const edited = { ...opened.doc, name: 'Smoke test 2' }
  const saved = await ok('share_save_if', { p_token: edit, p_expected_version: v1, p_name: 'Smoke test 2', p_doc: edited })
  check(saved.version === v1 + 1, 'share_save_if bumps the version', saved)
  const conflict = await ok('share_save_if', { p_token: edit, p_expected_version: v1, p_name: 'x', p_doc: edited })
  check(conflict.conflict === true && conflict.version === v1 + 1, 'stale share_save_if → conflict', conflict)
  check((await ok('share_save_if', { p_token: view, p_expected_version: v1 + 1, p_name: 'x', p_doc: edited })).gone === true, 'view token cannot save')
  const pulled = await ok('share_pull', { p_token: suggest, p_version: v1 })
  check(pulled.version === v1 + 1 && pulled.name === 'Smoke test 2' && pulled.doc, 'share_pull behind → doc')

  console.log('links')
  const regen = await ok('share_regenerate', { p_edit_token: edit, p_which: 'view' })
  check(typeof regen?.token === 'string' && regen.token !== view, 'share_regenerate view')
  check((await ok('share_open', { p_token: view })) === null, 'old view link stops working')
  check((await ok('share_open', { p_token: regen.token })).role === 'view', 'new view link works')
  check((await ok('share_regenerate', { p_edit_token: view, p_which: 'view' })) === null, 'regenerate needs the edit link')

  console.log('history')
  const item = opened.doc.items[0]
  const n = await ok('history_append', { p_edit_token: edit, p_author: { name: 'Smoke', color: '#000' }, p_source: 'edit', p_entries: [
    { col: 'items', entityId: item.id, kind: 'update', before: item, after: { ...item, title: 'Changed' } },
    { col: 'items', entityId: '', kind: 'update', before: null, after: null },
  ] })
  check(n === 1, 'history_append counts valid entries', n)
  const hist = await ok('history_list', { p_token: regen.token, p_entity_id: item.id, p_limit: 10 })
  check(Array.isArray(hist) && hist[0]?.after?.title === 'Changed' && hist[0].author?.name === 'Smoke', 'history_list (any link)', hist[0])
  check((await ok('history_append', { p_edit_token: suggest, p_author: {}, p_source: 'edit', p_entries: [] })) === null, 'history_append needs the edit link')

  console.log('proposals')
  const change = { id: 'c1', col: 'items', kind: 'update', entityId: item.id, before: item, after: { ...item, title: 'Proposed' } }
  const prop = await ok('proposal_create', { p_edit_token: suggest, p_title: 'Rename', p_summary: '', p_author: 'Agent', p_base_version: v1 + 1, p_changes: [change] })
  check(prop?.id && prop.status === 'open' && prop.changes.length === 1, 'proposal_create with the suggest link')
  const bad = await rpc('proposal_create', { p_edit_token: edit, p_title: 'x', p_summary: '', p_author: 'a', p_base_version: 1, p_changes: [] })
  check(bad.status === 400 && /at least one change/.test(bad.body.message), 'empty proposal → 400 with message', bad)
  const list = await ok('proposal_list', { p_edit_token: suggest, p_since: null })
  check(list.ids.includes(prop.id) && list.rows.length === 1, 'proposal_list')
  const since = await ok('proposal_list', { p_edit_token: edit, p_since: prop.updatedAt })
  check(since.rows.length === 0 && since.ids.length === 1, 'proposal_list since → only newer rows')
  check((await ok('proposal_decide', { p_edit_token: suggest, p_id: prop.id, p_decisions: { c1: 'applied' } })) === null, 'suggest link cannot decide')
  const decided = await ok('proposal_decide', { p_edit_token: edit, p_id: prop.id, p_decisions: { c1: 'applied' } })
  check(decided.status === 'done' && decided.decisions.c1 === 'applied', 'proposal_decide marks done')
  check((await ok('proposal_list', { p_edit_token: edit, p_since: prop.updatedAt })).rows.length === 1, 'decided proposal shows up in since-refresh')
  check((await ok('proposal_get', { p_edit_token: edit, p_id: prop.id })).id === prop.id, 'proposal_get')
  check((await ok('proposal_delete', { p_edit_token: edit, p_id: prop.id })) === true, 'proposal_delete')

  console.log('api')
  check((await rpc('api_read', { p_api_token: 'nope' })).body.message === 'Invalid or revoked API token', 'api with a bad token → message')
  check((await rpc('api_version', {})).body.message === 'API token required', 'api without token → message')
  const tok = (await ok('share_api_token', { p_edit_token: edit, p_action: 'create' })).token
  check(typeof tok === 'string', 'share_api_token create')
  check((await ok('share_api_token', { p_edit_token: edit, p_action: 'create' })).token === tok, 'create again keeps the token')
  check((await ok('share_open', { p_token: edit })).apiToken === tok, 'share_open shows the API token to editors')
  const ver = await ok('api_version', { p_api_token: tok })
  check(ver.id === id && ver.version === v1 + 1, 'api_version')
  const schema = await ok('api_schema', { p_api_token: tok })
  check(schema.fields.length === doc.fields.length && Array.isArray(schema.tags) && schema.timelines.length === 1, 'api_schema')
  const read = await ok('api_read', { p_api_token: tok })
  check(read.doc.items.length === doc.items.length, 'api_read')

  const coins = doc.fields.find(f => f.name === 'Coins')!
  const coinType = doc.types.find(t => t.fields.some(a => a.fieldId === coins.id))
  const coinItem = read.doc.items.find((i: any) => i.typeId === coinType?.id)
  if (coinItem) {
    const set = await ok('api_set_field', { p_api_token: tok, p_entity_id: coinItem.id, p_field_id: coins.id, p_value: 5, p_author: 'Smoke' })
    check(set.changed === true && set.entity.fieldValues[coins.id] === 5 && set.version === v1 + 2, 'api_set_field', set)
    check((await ok('api_set_field', { p_api_token: tok, p_entity_id: coinItem.id, p_field_id: coins.id, p_value: 5 })).changed === false, 'same value → changed: false')
    const frac = await rpc('api_set_field', { p_api_token: tok, p_entity_id: coinItem.id, p_field_id: coins.id, p_value: 1.5 })
    check(frac.status === 400 && frac.body.message === 'Field "Coins" expects a whole number', 'int field rejects 1.5', frac.body)
    const h = await ok('history_list', { p_token: edit, p_entity_id: coinItem.id, p_limit: 5 })
    check(h[0]?.source === 'api' && h[0]?.author?.name === 'Smoke', 'API write recorded in history', h[0])
  } else check(false, 'template has an item with the Coins field')
  const other = read.doc.items.find((i: any) => i.typeId !== coinType?.id)
  const notAttached = await rpc('api_set_field', { p_api_token: tok, p_entity_id: other.id, p_field_id: coins.id, p_value: 1 })
  check(notAttached.status === 400 && /is not attached/.test(notAttached.body.message), 'unattached field → message', notAttached.body)
  const tags = await ok('api_set_tags', { p_api_token: tok, p_item_id: other.id, p_add: [' b ', 'a', 'b'], p_remove: [] })
  check(JSON.stringify(tags.item.tags) === '["b","a"]', 'api_set_tags dedupes and trims', tags.item.tags)
  const upd = await ok('api_update_item', { p_api_token: tok, p_item_id: other.id, p_patch: { link: 'unity://x' } })
  check(upd.changed && upd.item.link === 'unity://x', 'api_update_item')
  const badKey = await rpc('api_update_item', { p_api_token: tok, p_item_id: other.id, p_patch: { pos: 3 } })
  check(badKey.status === 400 && /Unsupported key "pos"/.test(badKey.body.message), 'api_update_item refuses pos')
  const sec = read.doc.sections.find((x: any) => x.depth === 1)
  const made = await ok('api_create_item', { p_api_token: tok, p_author: 'Smoke', p_item: { typeName: doc.types[0].name.toUpperCase(), title: ' New ', sectionName: sec.name, tags: ['x', 'x'] } })
  check(made.item.title === 'New' && made.item.pos >= sec.start && made.item.pos <= sec.end && made.item.timelineId === sec.timelineId && made.item.createdBy.name === 'Smoke', 'api_create_item by names', made.item)
  const field = await ok('api_create_field', { p_api_token: tok, p_field: { name: 'Stage', kind: 'select', options: ['Planned', 'Done', 'Planned'], defaultValue: 'Planned', attach: [doc.types[0].name] } })
  check(field.field.kind === 'select' && JSON.stringify(field.field.options) === '["Planned","Done"]' && field.field.defaultValue?.[0] === 'Planned', 'api_create_field', field.field)
  const uf = await ok('api_update_field', { p_api_token: tok, p_field_id: field.field.id, p_patch: { options: ['Planned', 'Done', 'Shipped'] } })
  check(uf.changed && uf.field.options.length === 3, 'api_update_field')
  const kind = await rpc('api_update_field', { p_api_token: tok, p_field_id: field.field.id, p_patch: { kind: 'text' } })
  check(kind.status === 400 && /cannot be changed through the API/.test(kind.body.message), 'api_update_field refuses kind')

  console.log('functions')
  const q = await fetch(`${BASE}/functions/v1/api-query`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_api_token: tok, p_query: 'type = Checkpoint', p_compute: true }) })
  const qb = await q.json() as any
  check(q.status === 200 && qb.matches.length === doc.items.filter(i => doc.types.find(t => t.id === i.typeId)?.name === 'Checkpoint').length && qb.computed, 'api-query', qb)
  const mcp = await fetch(`${BASE}/functions/v1/mcp/${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_outline', arguments: {} } }) })
  const mb = await mcp.json() as any
  check(mcp.status === 200 && mb.result?.isError === false && /Smoke test 2/.test(mb.result.content[0].text), 'MCP get_outline', mb)

  if (!BASE.includes('supabase.co')) {
    console.log('images')
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0))
    const path = `${id}/smoke.png`
    const denied = await fetch(`${BASE}/storage/v1/object/timeline-images/${path}`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-timeline-token': view }, body: png })
    check(denied.status === 403, 'upload with a view token → 403', denied.status)
    const up = await fetch(`${BASE}/storage/v1/object/timeline-images/${path}`, { method: 'POST', headers: { 'Content-Type': 'image/png', 'x-timeline-token': edit }, body: png })
    check(up.status === 200, 'upload with the edit token', await up.text())
    const got = await fetch(`${BASE}/storage/v1/object/public/timeline-images/${path}`)
    check(got.status === 200 && got.headers.get('content-type') === 'image/png' && (await got.arrayBuffer()).byteLength === png.length, 'public image read')

    console.log('live channel')
    await liveChannel(edit, regen.token, tok)
  }

  console.log('cleanup')
  check((await ok('share_api_token', { p_edit_token: edit, p_action: 'revoke' })).token === null, 'revoke API token')
  check((await rpc('api_version', { p_api_token: tok })).status === 400, 'revoked token stops working')
  check((await ok('share_delete', { p_edit_token: view })) === false, 'view link cannot delete')
  check((await ok('share_delete', { p_edit_token: edit })) === true, 'share_delete')
  check((await ok('share_open', { p_token: edit })) === null, 'deleted project is gone')
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
  process.exit(failures ? 1 : 0)
}

/** Two sockets: presence lists both, an editor's patch reaches the viewer, a viewer's does not, an API write is broadcast. */
async function liveChannel(edit: string, view: string, apiToken: string) {
  const wsUrl = (t: string) => `${BASE.replace(/^http/, 'ws')}/realtime/v1/${t}`
  const open = (t: string) => new Promise<WebSocket>((res, rej) => {
    const ws = new WebSocket(wsUrl(t))
    ws.onopen = () => res(ws)
    ws.onerror = e => rej(e)
  })
  const inbox = (ws: WebSocket) => {
    const msgs: any[] = []
    ws.onmessage = e => msgs.push(JSON.parse(String(e.data)))
    return msgs
  }
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  const a = await open(edit)
  const b = await open(view)
  const am = inbox(a)
  const bm = inbox(b)
  a.send(JSON.stringify({ t: 'track', key: 'A', meta: { name: 'Editor', color: '#f00' } }))
  b.send(JSON.stringify({ t: 'track', key: 'B', meta: { name: 'Viewer', color: '#00f' } }))
  await wait(400)
  const pres = [...bm].reverse().find(m => m.t === 'presence')
  check(pres?.peers?.length === 2 && pres.peers.some((p: any) => p.key === 'A' && p.role === 'edit'), 'presence lists both peers with roles', pres)
  a.send(JSON.stringify({ t: 'patch', payload: { from: 'A', patch: { set: { name: 'Live' } } } }))
  b.send(JSON.stringify({ t: 'patch', payload: { from: 'B', patch: { set: { name: 'Nope' } } } }))
  await wait(400)
  check(bm.some(m => m.t === 'patch' && m.payload.from === 'A'), 'editor patch reaches the viewer')
  check(!am.some(m => m.t === 'patch' && m.payload.from === 'B'), 'viewer patch is not relayed')
  check(!am.some(m => m.t === 'patch' && m.payload.from === 'A'), 'sender does not get its own patch back')
  const read = await ok('api_read', { p_api_token: apiToken })
  await ok('api_update_item', { p_api_token: apiToken, p_item_id: read.doc.items[0].id, p_patch: { title: 'From API' } })
  await wait(400)
  check(am.some(m => m.t === 'patch' && m.payload.from === 'api' && m.payload.patch.cols.items.upsert[0].title === 'From API'), 'API write is broadcast to open tabs')
  b.close()
  await wait(400)
  const after = [...am].reverse().find(m => m.t === 'presence')
  check(after?.peers?.length === 1, 'presence drops a closed socket', after)
  a.close()
}

main().catch(e => { console.error(e); process.exit(1) })
