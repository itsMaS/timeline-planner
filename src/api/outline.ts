/**
 * Plain-text outline of a whole document (timelines → sections → items, with
 * ids), shared by the agent CLI's `outline` / `query` and the MCP connector's
 * `get_outline` / `query_items`, so an agent sees the same text either way.
 */
import { isoOfPos } from '../model/calendar'
import { childrenOf, isDerived, rootFields } from '../model/fields'
import { foldersOf } from '../model/folders'
import { typeOf } from '../model/layout'
import { sortByPosition, stackRuns } from '../model/stacks'
import { timelineView } from '../model/timelines'
import type { FieldDef, Project } from '../model/types'

export const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2))

/** Position printer for a timeline: calendar-date timelines add the date, e.g. "-931 (2024-03-12)". */
export function posFmt(d: Project, timelineId: string): (n: number) => string {
  const unit = d.timelines.find(t => t.id === timelineId)?.settings.unit
  if (unit?.preset !== 'calendar') return num
  return n => `${num(n)} (${isoOfPos(n, unit.baseDate)})`
}

export function unitLine(tl: Project['timelines'][number]): string {
  const u = tl.settings.unit
  if (u.preset === 'calendar') return `calendar dates: 1 unit = 1 day, position 0 = ${u.baseDate}`
  return `${u.preset}${u.preset === 'custom' ? ` ${u.custom}` : ''}`
}

export function outlineOf(d: Project): string {
  const lines: string[] = []
  lines.push(`# ${d.name}`)
  lines.push(`hierarchy: ${d.hierarchyLevels.map(l => `${l.name} [${l.id}]`).join(' > ')}`)
  // Fields: top-level ones with their folder, composites with their children indented, derived ones with the formula.
  const folderName = (kind: 'fields' | 'processors', id: string | null | undefined) => (id ? foldersOf(d, kind).find(f => f.id === id)?.name : undefined)
  const fieldLine = (f: FieldDef): string => {
    const kind = isDerived(f) ? `derived ${f.kind} = ${f.formula}` : f.kind === 'group' ? 'composite' : f.kind
    const folder = folderName('fields', f.folderId)
    const extra = f.kind === 'group' && f.template ? `, template "${f.template}"` : f.badge ? ', badge' : ''
    return `${f.name} (${kind}${extra}) [${f.id}]${folder ? ` in ${folder}` : ''}`
  }
  if (d.fields.length) {
    lines.push('fields:')
    for (const f of rootFields(d)) {
      lines.push(`  ${fieldLine(f)}`)
      if (f.kind === 'group') for (const c of childrenOf(d, f)) lines.push(`    · ${fieldLine(c)}`)
    }
  }
  if (d.processors.length) {
    lines.push(`processors: ${d.processors.map(p => {
      const folder = folderName('processors', p.folderId)
      return `${p.name} (${p.op}${p.where?.trim() ? ` where ${p.where.trim()}` : ''}) [${p.id}]${folder ? ` in ${folder}` : ''}`
    }).join(', ')}`)
  }
  lines.push(`types: ${d.types.map(t => `${t.name} [${t.id}]`).join(', ') || '(none)'}`)
  lines.push(`layers: ${d.layers.map(l => `${l.name} [${l.id}]`).join(', ') || '(none)'}`)
  const multi = d.timelines.length > 1
  if (multi) lines.push(`timelines: ${d.timelines.map(t => `${t.name} [${t.id}]`).join(', ')}`)
  else if (d.timelines[0]?.settings.unit.preset !== 'none') lines.push(`unit: ${unitLine(d.timelines[0])}`)
  // One block per timeline; with a single timeline the headings start one level higher.
  for (const tl of d.timelines) {
    const v = timelineView(d, tl.id)
    lines.push('')
    if (multi) lines.push(`## Timeline: ${tl.name} [${tl.id}]  (unit: ${unitLine(tl)})`)
    const fmt = posFmt(d, tl.id)
    const base = multi ? 3 : 2
    const secs = [...v.sections].sort((a, b) => a.start - b.start || a.depth - b.depth)
    const items = sortByPosition(v, v.items)
    // Items sharing a position: their place in the stack (priority order).
    const stackOf = new Map<string, string>()
    for (const run of stackRuns(items)) if (run.length > 1) run.forEach((it, i) => stackOf.set(it.id, `${i + 1} of ${run.length}`))
    const lineOf = (it: Project['items'][number]) =>
      itemLine(d, it, fmt) + (stackOf.has(it.id) ? `  (stack ${stackOf.get(it.id)} at this position)` : '')
    const placed = new Set<string>()
    for (const sc of secs) {
      lines.push(`${'#'.repeat(sc.depth + base)} ${sc.name || 'Untitled'} [${sc.id}]  (${fmt(sc.start)} → ${fmt(sc.end)})`)
      if (sc.description?.trim()) lines.push(`  ${sc.description.trim().replace(/\n/g, '\n  ')}`)
      // Items directly in this section: inside its range and not inside a deeper section.
      for (const it of items) {
        if (placed.has(it.id) || it.pos < sc.start || it.pos > sc.end) continue
        const deeper = secs.some(o => o.depth > sc.depth && it.pos >= o.start && it.pos <= o.end)
        if (deeper) continue
        placed.add(it.id)
        lines.push(lineOf(it))
      }
    }
    const loose = items.filter(it => !placed.has(it.id))
    if (loose.length) {
      lines.push(secs.length ? `${'#'.repeat(base)} (outside any section)` : '')
      for (const it of loose) lines.push(lineOf(it))
    }
    if (!secs.length && !loose.length) lines.push('(empty)')
  }
  return lines.join('\n')
}

export function itemLine(d: Project, it: Project['items'][number], fmt: (n: number) => string): string {
  const t = typeOf(d, it)
  const span = it.duration > 0 ? `${fmt(it.pos)}–${fmt(it.pos + it.duration)}` : fmt(it.pos)
  const tags = it.tags.length ? ` #${it.tags.join(' #')}` : ''
  const desc = it.description.trim() ? ` — ${it.description.trim().replace(/\s+/g, ' ').slice(0, 140)}` : ''
  return `- (${t?.name ?? '?'}) ${it.title || 'Untitled'} [${it.id}] @${span}${tags}${desc}`
}
