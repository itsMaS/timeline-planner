import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Public project coordinates (the publishable key is safe to ship; all access
// is enforced server-side via token-checked RPCs, RLS and Realtime policies).
export const SUPABASE_URL = 'https://qrkywsxdujxlognlthts.supabase.co'
export const SUPABASE_KEY = 'sb_publishable_kACkHPr69j5z8IQoMostxg_Ync3Z4If'

/**
 * The Cloudflare Worker that replaces Supabase (`worker/`). Empty until the
 * cutover; a build can also point at one with `VITE_BACKEND_URL=…`. The
 * Worker answers the same paths (`/rest/v1/rpc/…`, `/functions/v1/…`,
 * `/storage/v1/…`), so everything below only swaps the base URL.
 */
export const CLOUDFLARE_URL = ''

const viteEnv = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {})
const cfUrl = (viteEnv.VITE_BACKEND_URL || CLOUDFLARE_URL).replace(/\/+$/, '')

export const BACKEND: 'supabase' | 'cloudflare' = cfUrl ? 'cloudflare' : 'supabase'
/** Base URL of every RPC, function and image: the Worker, or the Supabase project. */
export const API_URL = cfUrl || SUPABASE_URL
/** Sent as `apikey` like Supabase wants; the Worker ignores it, so tools keep working unchanged. */
export const API_KEY = SUPABASE_KEY

/** Public image URLs: where uploads live now, and where they lived on Supabase. */
export const IMAGE_BASE = `${API_URL}/storage/v1/object/public/timeline-images/`
export const LEGACY_IMAGE_BASE = `${SUPABASE_URL}/storage/v1/object/public/timeline-images/`

/** A copy of `x` with Supabase image URLs pointing at the current backend (the move copies the files). */
export function rehostImages<T>(x: T): T {
  if (IMAGE_BASE === LEGACY_IMAGE_BASE) return x
  const text = JSON.stringify(x)
  return text.includes(LEGACY_IMAGE_BASE) ? JSON.parse(text.split(LEGACY_IMAGE_BASE).join(IMAGE_BASE)) as T : x
}

/** The AI connector (MCP server) URL for a project's API token. */
export const mcpUrl = (apiToken: string) => `${API_URL}/functions/v1/mcp/${encodeURIComponent(apiToken)}`

let client: SupabaseClient | null = null

export function supabase(): SupabaseClient {
  if (!client) {
    client = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      realtime: { params: { eventsPerSecond: 20 } },
    })
  }
  return client
}

type RpcResult<T> = { data: T | null; error: { message: string } | null }

/** Call a backend RPC; throws with the server message on error. */
export async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  if (BACKEND === 'supabase') {
    const { data, error } = (await supabase().rpc(fn, args)) as RpcResult<T>
    if (error) throw new Error(error.message)
    return data as T
  }
  const res = await fetch(`${API_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`
    try { msg = (JSON.parse(text) as { message?: string }).message ?? msg } catch { /* not JSON */ }
    throw new Error(msg)
  }
  return (text ? JSON.parse(text) : null) as T
}

let sessionPromise: Promise<boolean> | null = null

/**
 * Make sure this browser has a (silent, anonymous) Supabase user. Resolves
 * false when anonymous sign-ins are disabled or the network is down; the app
 * then falls back to token-only access with periodic refresh.
 */
export function ensureSession(): Promise<boolean> {
  // The Worker needs no sign-in: the share token authorises the live channel too.
  if (BACKEND === 'cloudflare') return Promise.resolve(true)
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const sb = supabase()
      try {
        const { data } = await sb.auth.getSession()
        if (data.session) { await sb.realtime.setAuth(); return true }
        const { error } = await sb.auth.signInAnonymously()
        if (error) { console.warn('[sync] anonymous sign-in unavailable:', error.message); return false }
        await sb.realtime.setAuth()
        return true
      } catch (e) {
        console.warn('[sync] auth failed', e)
        return false
      }
    })()
    // Allow a retry later if the first attempt failed.
    sessionPromise.then(ok => { if (!ok) sessionPromise = null })
  }
  return sessionPromise
}

// ---------------------------------------------------------------- identity shown to collaborators

export interface Identity { name: string; color: string }

const LS_ID = 'tp.identity.v1'
const ADJ = ['Amber', 'Blue', 'Coral', 'Dusky', 'Emerald', 'Fuchsia', 'Golden', 'Hazel', 'Indigo', 'Jade', 'Lilac', 'Mint', 'Navy', 'Olive', 'Pearl', 'Ruby', 'Sage', 'Teal', 'Violet']
const ANIMAL = ['Fox', 'Owl', 'Otter', 'Lynx', 'Heron', 'Bison', 'Koala', 'Panda', 'Raven', 'Tiger', 'Wolf', 'Moth', 'Crane', 'Newt', 'Hare', 'Seal', 'Wren', 'Yak', 'Ibis']
const COLORS = ['#ef4444', '#f97316', '#f59e0b', '#84cc16', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#8b5cf6', '#d946ef', '#ec4899']

const pick = <T,>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)]

export function getIdentity(): Identity {
  try {
    const raw = localStorage.getItem(LS_ID)
    if (raw) {
      const id = JSON.parse(raw) as Identity
      if (id && id.name && id.color) return id
    }
  } catch { /* fall through */ }
  const id = { name: `${pick(ADJ)} ${pick(ANIMAL)}`, color: pick(COLORS) }
  try { localStorage.setItem(LS_ID, JSON.stringify(id)) } catch { /* ok */ }
  return id
}

/** The creator stamp for a new item: this browser's current display identity. */
export function creatorStamp(): Identity {
  const { name, color } = getIdentity()
  return { name, color }
}

export function setIdentity(id: Identity) {
  try { localStorage.setItem(LS_ID, JSON.stringify(id)) } catch { /* ok */ }
}

/** Stable per-tab id so we can ignore our own broadcast echoes. */
export const CLIENT_ID = Math.random().toString(36).slice(2, 12)
