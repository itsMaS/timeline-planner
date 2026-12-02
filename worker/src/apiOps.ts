/**
 * The `api_*` writes and reads as pure functions over a stored document: a
 * TypeScript port of `supabase/migrations/0004_api.sql` … `0009_*.sql`
 * (api_coerce, api_field_values, api_create_item, api_create_field, …), with
 * the same validation rules and the same error messages. The Project Durable
 * Object calls these and commits the result (version, history, broadcast).
 *
 * Deliberate differences from the SQL: tag and option lists keep the order
 * they were given in (Postgres' `jsonb_agg(distinct …)` sorted them).
 */
import { ApiError, apiUid, canon, fail, sameJson } from './util'

type J = Record<string, any>
export type Doc = J

/** What a write produces: the new document plus history rows and the patch open tabs apply. */
export interface Commit {
  doc: Doc
  history: { col: string; entityId: string; kind: string; before: unknown; after: unknown }[]
  patch: { cols: Record<string, { upsert: unknown[] }> }
  /** Fields of the JSON answer besides `version` / `changed`. */
  result: J
}
/** Either a commit, or "nothing changed" with the answer to return as is. */
export type WriteOutcome = { commit: Commit } | { unchanged: J }

const arr = (v: unknown): J[] => (Array.isArray(v) ? (v as J[]) : [])
const isObj = (v: unknown): v is J => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : v === null || v === undefined ? null : String(v))
const blank = (v: unknown) => (str(v) ?? '') === ''
const jtype = (v: unknown) => (v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v)
const clone = <T>(v: T): T => structuredClone(v)

/** Replace (or append) one entity in a collection of the document. */
export function put(doc: Doc, col: string, entity: J): Doc {
  const list = arr(doc[col])
  const i = list.findIndex(e => e?.id === entity.id)
  return { ...doc, [col]: i >= 0 ? list.map((e, k) => (k === i ? entity : e)) : [...list, entity] }
}

/** Find an item or section by id. */
export function entityOf(doc: Doc, id: string): { col: 'items' | 'sections'; entity: J } {
  const it = arr(doc.items).find(e => e.id === id)
  if (it) return { col: 'items', entity: it }
  const sc = arr(doc.sections).find(e => e.id === id)
  if (sc) return { col: 'sections', entity: sc }
  return fail(`No item or section with id "${id}"`)
}

/** One entity of a collection by id or (case-insensitive, trimmed) name; errors when missing or ambiguous. */
export function lookup(doc: Doc, col: string, id: string | null, name: string | null, what: string): J {
  const list = arr(doc[col])
  if (!blank(id)) {
    const hit = list.find(e => e.id === id)
    return hit ?? fail(`No ${what} with id "${id}"`)
  }
  if (blank(name)) return fail(`A ${what} id or name is required`)
  const want = name!.trim().toLowerCase()
  const found = list.filter(e => String(e.name ?? '').trim().toLowerCase() === want)
  if (!found.length) return fail(`No ${what} named "${name}"`)
  if (found.length > 1) return fail(`${found.length} ${what}s are named "${name}" (${found.map(f => f.id).join(', ')}); pass the id instead`)
  return found[0]
}

/** By id when one has it, else by name. */
export function lookupAny(doc: Doc, col: string, ref: string, what: string): J {
  return arr(doc[col]).some(e => e.id === ref) ? lookup(doc, col, ref, null, what) : lookup(doc, col, null, ref, what)
}

/** Top-level ancestor of a field (itself when not inside a composite). */
function fieldRoot(doc: Doc, fieldId: string): string {
  const fields = arr(doc.fields)
  let f = fields.find(x => x.id === fieldId)
  if (!f) return fieldId
  for (let depth = 0; depth < 32 && !blank(f.parentId); depth++) {
    const g = fields.find(x => x.id === f!.parentId && x.kind === 'group')
    if (!g) break
    f = g
  }
  return f.id
}

/** Is the field (or its composite root) attached to the item's type (+ folder chain) or the section's level? */
export function fieldAttached(doc: Doc, col: string, entity: J, fieldId: string): boolean {
  const root = fieldRoot(doc, fieldId)
  const lists: J[][] = []
  if (col === 'items') {
    const type = arr(doc.types).find(t => t.id === entity.typeId)
    if (type) {
      lists.push(arr(type.fields))
      const folders = arr(doc.typeFolders)
      let fo = folders.find(x => x.id === type.folderId)
      for (let d = 1; fo && d <= 64; d++) {
        lists.push(arr(fo.fields))
        const parent: string | null = fo.parentId ?? null
        fo = folders.find(x => x.id === parent)
      }
    }
  } else {
    lists.push(arr(arr(doc.hierarchyLevels)[Number(entity.depth)]?.fields))
  }
  return lists.some(l => l.some(a => a.fieldId === root))
}

const TRUE_WORDS = ['true', 'yes', 'y', 'on', '1', 'x']
const FALSE_WORDS = ['false', 'no', 'n', 'off', '0']

/** Validate and normalise a value for a field (old `api_coerce`); null = unset. */
export function coerce(doc: Doc, field: J, value: unknown): unknown {
  const kind = field.kind
  const fname = field.name ?? field.id
  if (value === null || value === undefined) return null
  switch (kind) {
    case 'text': {
      if (typeof value !== 'string' && typeof value !== 'number') fail(`Field "${fname}" expects a string`)
      const s = String(value)
      if (s === '') return null
      if (field.maxLength !== null && field.maxLength !== undefined && [...s].length > Number(field.maxLength))
        fail(`Field "${fname}" allows at most ${field.maxLength} characters`)
      return s
    }
    case 'toggle': {
      if (typeof value === 'boolean') return value
      if (typeof value === 'number') return value !== 0
      if (typeof value === 'string') {
        const s = value.trim().toLowerCase()
        if (s === '') return null
        if (TRUE_WORDS.includes(s)) return true
        if (FALSE_WORDS.includes(s)) return false
      }
      return fail(`Field "${fname}" expects true or false`)
    }
    case 'int':
    case 'float': {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(`Field "${fname}" expects a number`)
      const n = value as number
      if (kind === 'int' && !Number.isInteger(n)) fail(`Field "${fname}" expects a whole number`)
      if (field.min !== null && field.min !== undefined && n < Number(field.min)) fail(`Field "${fname}" must be at least ${field.min}`)
      if (field.max !== null && field.max !== undefined && n > Number(field.max)) fail(`Field "${fname}" must be at most ${field.max}`)
      return n
    }
    case 'select':
    case 'ref': {
      let list: unknown[]
      if (typeof value === 'string') list = [value]
      else if (Array.isArray(value)) list = value
      else return fail(`Field "${fname}" expects a string or an array of strings`)
      if (!list.length) return null
      if (list.some(e => typeof e !== 'string')) fail(`Field "${fname}" expects strings`)
      const vals = list as string[]
      if (kind === 'select') {
        const options = arr(field.options) as unknown as string[]
        const bad = vals.find(v => !options.includes(v))
        if (bad !== undefined) fail(`"${bad}" is not an option of field "${fname}" (options: ${options.join(', ')})`)
        if (!field.selectMultiple && vals.length > 1) fail(`Field "${fname}" accepts a single option`)
      } else {
        const targets = arr(field.refTargets) as unknown as string[]
        for (const id of vals) {
          const t = entityOf(doc, id)
          if (targets.length) {
            const key = t.col === 'items' ? t.entity.typeId : arr(doc.hierarchyLevels)[Number(t.entity.depth)]?.id
            if (!targets.includes(key)) fail(`Field "${fname}" cannot reference "${t.entity.title ?? t.entity.name ?? id}" (not an allowed target)`)
          }
        }
        if (!field.refMultiple && vals.length > 1) fail(`Field "${fname}" accepts a single reference`)
      }
      return vals
    }
    default:
      return fail(`Field "${fname}" has unsupported kind "${kind}"`)
  }
}

/** Validate a {fieldId: value} object against an entity; returns the fieldValues to store. */
export function fieldValues(doc: Doc, col: string, entity: J, values: unknown): J {
  const out: J = { ...(isObj(entity.fieldValues) ? entity.fieldValues : {}) }
  if (values === null || values === undefined) return out
  if (!isObj(values)) fail('fieldValues must be an object keyed by field id')
  for (const [k, v] of Object.entries(values as J)) {
    const f = arr(doc.fields).find(e => e.id === k)
    if (!f) fail(`Unknown field id "${k}"`)
    const name = f!.name ?? k
    if (f!.kind === 'group') fail(`Field "${name}" is a composite and has no value of its own; set the fields inside it`)
    if (String(f!.formula ?? '').trim() !== '') fail(`Field "${name}" is derived (= ${f!.formula}) and is computed on read; it cannot be set`)
    if (!fieldAttached(doc, col, entity, k)) fail(`Field "${name}" is not attached to this ${col === 'items' ? "item's type" : "section's level"}`)
    const cv = coerce(doc, f!, v)
    if (cv === null) delete out[k]
    else out[k] = cv
  }
  return out
}

const oneEntity = (col: string, id: string, kind: string, before: unknown, after: J, doc: Doc, resultKey: string): Commit => ({
  doc,
  history: [{ col, entityId: id, kind, before, after }],
  patch: { cols: { [col]: { upsert: [after] } } },
  result: { [resultKey]: after },
})

// ---------------------------------------------------------------- reads

export function schemaOf(doc: Doc): J {
  const tags = new Set<string>()
  for (const it of arr(doc.items)) for (const g of arr(it.tags) as unknown as unknown[]) if (typeof g === 'string') tags.add(g)
  return {
    timelines: arr(doc.timelines),
    fields: arr(doc.fields),
    fieldFolders: arr(doc.fieldFolders),
    types: arr(doc.types),
    typeFolders: arr(doc.typeFolders),
    hierarchyLevels: arr(doc.hierarchyLevels),
    layers: arr(doc.layers),
    processors: arr(doc.processors),
    processorFolders: arr(doc.processorFolders),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
  }
}

// ---------------------------------------------------------------- writes

export function setField(doc: Doc, entityId: string, fieldId: string, value: unknown): WriteOutcome {
  const { col, entity } = entityOf(doc, entityId)
  const next = { ...entity, fieldValues: fieldValues(doc, col, entity, { [fieldId]: value ?? null }) }
  if (sameJson(next, entity)) return { unchanged: { entity } }
  return { commit: oneEntity(col, entityId, 'update', entity, next, put(doc, col, next), 'entity') }
}

export function setTags(doc: Doc, itemId: string, add: unknown, remove: unknown): WriteOutcome {
  const { col, entity } = entityOf(doc, itemId)
  if (col !== 'items') fail('Only items have tags')
  if (add !== null && add !== undefined && !Array.isArray(add)) fail('p_add must be an array of strings')
  if (remove !== null && remove !== undefined && !Array.isArray(remove)) fail('p_remove must be an array of strings')
  const text = (g: unknown) => (typeof g === 'string' ? g : JSON.stringify(g)).trim()
  const drop = new Set((Array.isArray(remove) ? remove : []).map(text))
  const tags: string[] = []
  for (const g of [...arr(entity.tags), ...(Array.isArray(add) ? add : [])] as unknown[]) {
    const t = text(g)
    if (t && !drop.has(t) && !tags.includes(t)) tags.push(t)
  }
  const next = { ...entity, tags }
  if (sameJson(next, entity)) return { unchanged: { item: entity } }
  return { commit: oneEntity('items', itemId, 'update', entity, next, put(doc, 'items', next), 'item') }
}

export function updateItem(doc: Doc, itemId: string, patch: unknown): WriteOutcome {
  const { col, entity } = entityOf(doc, itemId)
  if (col !== 'items') fail('api_update_item only edits items')
  if (!isObj(patch)) fail('p_patch must be an object')
  const next: J = { ...entity }
  for (const [k, raw] of Object.entries(patch as J)) {
    if (!['title', 'description', 'link'].includes(k)) fail(`Unsupported key "${k}" (allowed: title, description, link)`)
    const v = raw === null ? '' : raw
    if (typeof v !== 'string') fail(`"${k}" must be a string`)
    next[k] = v
  }
  if (sameJson(next, entity)) return { unchanged: { item: entity } }
  return { commit: oneEntity('items', itemId, 'update', entity, next, put(doc, 'items', next), 'item') }
}

export function createItem(doc: Doc, p: unknown, author: string | null): WriteOutcome {
  if (!isObj(p)) fail('p_item must be an object')
  const pi = p as J
  const typ = lookup(doc, 'types', str(pi.typeId), str(pi.typeName), 'type')
  if (String(pi.title ?? '').trim() === '') fail('title is required')
  let tlId: string | null = null
  if (!blank(pi.timelineId) || !blank(pi.timelineName)) tlId = lookup(doc, 'timelines', str(pi.timelineId), str(pi.timelineName), 'timeline').id
  let sec: J | null = null
  if (!blank(pi.sectionId) || !blank(pi.sectionName)) {
    const scope = tlId === null ? doc : { sections: arr(doc.sections).filter(s => s.timelineId === tlId) }
    sec = lookup(scope, 'sections', str(pi.sectionId), str(pi.sectionName), 'section')
    if (tlId === null) tlId = sec.timelineId ?? null
  }
  const firstTl: string | null = arr(doc.timelines)[0]?.id ?? null
  if (tlId === null) tlId = firstTl
  const onTl = arr(doc.items).filter(i => (i.timelineId ?? firstTl) === tlId)
  let pos: number
  if ('pos' in pi && pi.pos !== null && pi.pos !== undefined) {
    if (typeof pi.pos !== 'number') fail('pos must be a number')
    pos = pi.pos
  } else if (sec) {
    const inside = onTl.map(i => Number(i.pos)).filter(x => x >= Number(sec!.start) && x < Number(sec!.end))
    pos = inside.length ? Math.min(Math.max(...inside) + 1, Number(sec.end)) : Number(sec.start)
  } else {
    const all = onTl.map(i => Number(i.pos))
    pos = all.length ? Math.max(...all) + 1 : 0
  }
  const dur = pi.duration === null || pi.duration === undefined ? 0 : Number(pi.duration)
  if (!Number.isFinite(dur)) fail('duration must be a number')
  if (dur < 0) fail('duration must be >= 0')
  if (!blank(pi.layerId)) lookup(doc, 'layers', str(pi.layerId), null, 'layer')
  if ('tags' in pi && pi.tags !== null && !Array.isArray(pi.tags)) fail('tags must be an array of strings')
  const tags: string[] = []
  for (const g of (Array.isArray(pi.tags) ? pi.tags : []) as unknown[]) {
    const t = (typeof g === 'string' ? g : JSON.stringify(g)).trim()
    if (t && !tags.includes(t)) tags.push(t)
  }
  const who = (author ?? '').trim() || 'API'
  const item: J = {
    id: apiUid(),
    typeId: typ.id,
    timelineId: tlId,
    layerId: blank(pi.layerId) ? null : pi.layerId,
    pos,
    duration: dur,
    title: String(pi.title).trim(),
    description: str(pi.description) ?? '',
    tags,
    link: str(pi.link) ?? '',
    images: [],
    fieldValues: {},
    createdBy: { name: who, color: '#0ea5e9' },
  }
  item.fieldValues = fieldValues(doc, 'items', item, pi.fieldValues)
  return { commit: oneEntity('items', item.id, 'add', null, item, put(doc, 'items', item), 'item') }
}

/** Apply the settable keys of a patch to a field definition (old `api_field_apply`). */
export function fieldApply(doc: Doc, field: J, patch: unknown): J {
  const f: J = clone(field)
  if (patch === null || patch === undefined) return f
  if (!isObj(patch)) fail('field settings must be an object')
  for (const [k, raw] of Object.entries(patch as J)) {
    let v = raw
    switch (k) {
      case 'name':
        if (typeof v !== 'string' || v.trim() === '') fail('name must be a non-empty string')
        f.name = (v as string).trim()
        break
      case 'help': case 'unit': case 'template': case 'formula':
        if (v === null) v = ''
        if (typeof v !== 'string') fail(`${k} must be a string`)
        if (k === 'template' && f.kind !== 'group') fail('template only applies to a composite (kind "group")')
        if (k === 'formula' && f.kind === 'group') fail('a composite cannot have a formula')
        f[k] = v
        break
      case 'required': case 'showInTooltip': case 'showName': case 'selectMultiple': case 'refMultiple': case 'refShowLinks': case 'badge':
        if (typeof v !== 'boolean') fail(`${k} must be true or false`)
        f[k] = v
        break
      case 'min': case 'max': case 'decimals': case 'maxLength':
        if (v !== null && typeof v !== 'number') fail(`${k} must be a number or null`)
        f[k] = v
        break
      case 'options': {
        if (!Array.isArray(v) || v.some(o => typeof o !== 'string')) fail('options must be an array of strings')
        const out: string[] = []
        for (const o of v as string[]) { const t = o.trim(); if (t && !out.includes(t)) out.push(t) }
        f.options = out
        break
      }
      case 'refTargets':
        if (!Array.isArray(v)) fail('refTargets must be an array of type / level ids')
        f.refTargets = v
        break
      case 'defaultValue':
        break // below, once the other settings are in place
      case 'id': case 'kind': case 'children': case 'parentId': case 'folderId':
        fail(`"${k}" cannot be changed through the API (use the app)`)
        break
      default:
        fail(`Unsupported field setting "${k}"`)
    }
  }
  if ('defaultValue' in (patch as J)) {
    if (f.kind === 'group') fail('a composite has no default value')
    f.defaultValue = coerce(doc, f, (patch as J).defaultValue)
  }
  return f
}

const FIELD_KINDS = ['text', 'int', 'float', 'toggle', 'select', 'ref', 'group']

export function createField(doc0: Doc, p: unknown): WriteOutcome {
  if (!isObj(p)) fail('p_field must be an object')
  const pf = p as J
  if (String(pf.name ?? '').trim() === '') fail('name is required')
  const kind = pf.kind === null || pf.kind === undefined ? 'text' : String(pf.kind)
  if (!FIELD_KINDS.includes(kind)) fail('kind must be one of text, int, float, toggle, select, ref, group')
  let doc = doc0
  // Same defaults as newFieldDef in src/model/fields.ts.
  let f: J = {
    id: apiUid(), name: String(pf.name).trim(), kind, help: '', required: false,
    showInTooltip: false, showName: true, defaultValue: null, maxLength: null, min: null, max: null,
    decimals: null, unit: '', options: [], selectMultiple: false, refTargets: [],
    refMultiple: false, refShowLinks: false, folderId: null, badge: false, children: [],
    template: '', parentId: null, formula: '',
  }
  const { name: _n, kind: _k, group: _g, folder: _f, attach: _a, ...settings } = pf
  f = fieldApply(doc, f, settings)
  const history: Commit['history'] = []
  if (!blank(pf.folder)) f.folderId = lookupAny(doc, 'fieldFolders', String(pf.folder), 'field folder').id
  let grp: J | null = null
  if (!blank(pf.group)) {
    if ('attach' in pf && pf.attach !== null) fail('a field inside a composite is attached through its group; drop "attach" or "group"')
    const g0 = lookupAny(doc, 'fields', String(pf.group), 'field')
    if (g0.kind !== 'group') fail(`"${g0.name}" is not a composite`)
    f.parentId = g0.id
    f.folderId = null
    grp = { ...g0, children: [...arr(g0.children), f.id] }
    doc = put(doc, 'fields', grp)
    history.push({ col: 'fields', entityId: grp.id, kind: 'update', before: lookup(doc0, 'fields', grp.id, null, 'field'), after: grp })
  }
  doc = put(doc, 'fields', f)
  history.push({ col: 'fields', entityId: f.id, kind: 'add', before: null, after: f })
  const changedTypes: J[] = []
  const changedLevels: J[] = []
  if (Array.isArray(pf.attach)) {
    for (const a of pf.attach as unknown[]) {
      if (typeof a !== 'string') fail('attach must list type / level ids or names')
      let tgt: J | null = null
      try { tgt = lookupAny(doc, 'types', a as string, 'type') } catch (e) { if (!(e instanceof ApiError)) throw e }
      if (tgt) {
        tgt = { ...tgt, fields: [...arr(tgt.fields), { fieldId: f.id, defaultValue: null }] }
        doc = put(doc, 'types', tgt)
        changedTypes.push(tgt)
        history.push({ col: 'types', entityId: tgt.id, kind: 'update', before: lookup(doc0, 'types', tgt.id, null, 'type'), after: tgt })
      } else {
        let lv = lookupAny(doc, 'hierarchyLevels', a as string, 'type or hierarchy level')
        lv = { ...lv, fields: [...arr(lv.fields), { fieldId: f.id, defaultValue: null }] }
        doc = put(doc, 'hierarchyLevels', lv)
        changedLevels.push(lv)
        history.push({ col: 'hierarchyLevels', entityId: lv.id, kind: 'update', before: lookup(doc0, 'hierarchyLevels', lv.id, null, 'level'), after: lv })
      }
    }
  }
  const cols: Commit['patch']['cols'] = { fields: { upsert: grp ? [f, grp] : [f] } }
  if (changedTypes.length) cols.types = { upsert: changedTypes }
  if (changedLevels.length) cols.hierarchyLevels = { upsert: changedLevels }
  return { commit: { doc, history, patch: { cols }, result: { field: f } } }
}

export function updateField(doc: Doc, fieldId: string, patch: unknown): WriteOutcome {
  const f = arr(doc.fields).find(e => e.id === fieldId)
  if (!f) fail(`No field with id "${fieldId}"`)
  if (!isObj(patch)) fail('p_patch must be an object')
  const next = fieldApply(doc, f!, patch)
  if (canon(next) === canon(f)) return { unchanged: { field: f } }
  return { commit: oneEntity('fields', fieldId, 'update', f, next, put(doc, 'fields', next), 'field') }
}
