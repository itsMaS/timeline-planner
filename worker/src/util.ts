/** Small helpers shared by the Worker's modules. */

const MARK = '[api] '

/**
 * An error whose message is meant for the caller (PostgREST's P0001 /
 * `raise exception`). The message carries a marker so it is still recognised
 * after crossing a Durable Object RPC boundary, where subclasses are lost.
 */
export class ApiError extends Error {
  constructor(msg: string) { super(MARK + msg) }
}

/** The caller-facing message of an ApiError (also after RPC), else null. */
export function apiMessage(e: unknown): string | null {
  const m = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
  const i = m.indexOf(MARK)
  return i >= 0 ? m.slice(i + MARK.length) : null
}

export const fail = (msg: string): never => { throw new ApiError(msg) }

/** 24 url-safe characters, the same shape as the old `gen_token()` (18 random bytes, base64url). */
export function genToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(18))
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 12 lowercase alphanumerics, the same shape as the app's ids (old `api_uid()`). */
export function apiUid(): string {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789'
  return [...crypto.getRandomValues(new Uint8Array(12))].map(x => abc[x % 36]).join('')
}

/** Key-order-insensitive JSON, for jsonb-style equality checks. */
export function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`
}

export const sameJson = (a: unknown, b: unknown) => canon(a) === canon(b)

export const nowIso = () => new Date().toISOString()

/** Normalise any timestamp text (Postgres `…+00:00`, JS `…Z`) to JS ISO; null stays null. */
export function isoOf(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}
