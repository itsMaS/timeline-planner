import type { RealtimeChannel } from '@supabase/supabase-js'
import type { Patch } from '../model/patch'
import type { Peer, ShareRole } from '../model/store'
import { API_URL, BACKEND, CLIENT_ID, supabase } from './client'

/**
 * The live channel of one shared project: entity patches from collaborators
 * and presence. Two transports behind one interface, picked by `BACKEND`:
 * Supabase Realtime (private channel `timeline:<id>`, needs an anonymous
 * session) or the Cloudflare Worker's WebSocket (`/realtime/v1/<token>`,
 * authorised by the share token itself).
 */

export interface PatchMessage { from: string; patch?: Patch; big?: boolean }
export interface PresenceMeta { name: string; color: string; role: ShareRole }

export interface LiveHandlers {
  onPatch: (msg: PatchMessage) => void
  onPresence: (peers: Peer[]) => void
  /** 'live' on (re)connect, 'down' when the channel dropped (it retries by itself). */
  onStatus: (status: 'live' | 'down') => void
}

export interface LiveChannel {
  send: (msg: PatchMessage) => void
  track: (meta: PresenceMeta) => Promise<void>
  close: () => void
}

export function openLive(projectId: string, token: string, h: LiveHandlers): LiveChannel {
  return BACKEND === 'cloudflare' ? openSocket(token, h) : openSupabase(projectId, h)
}

// ---------------------------------------------------------------- Supabase Realtime

function openSupabase(projectId: string, h: LiveHandlers): LiveChannel {
  const ch: RealtimeChannel = supabase().channel(`timeline:${projectId}`, {
    config: { private: true, broadcast: { self: false, ack: false }, presence: { key: CLIENT_ID } },
  })
  ch.on('broadcast', { event: 'patch' }, ({ payload }) => h.onPatch(payload as PatchMessage))
  ch.on('presence', { event: 'sync' }, () => {
    const state = ch.presenceState<PresenceMeta>()
    h.onPresence(Object.entries(state).map(([key, metas]) => ({
      key, name: metas[0]?.name ?? 'Someone', color: metas[0]?.color ?? '#888', role: metas[0]?.role ?? 'view',
      self: key === CLIENT_ID,
    })))
  })
  ch.subscribe((status, err) => {
    if (status === 'SUBSCRIBED') h.onStatus('live')
    else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      if (err) console.warn('[sync] channel', status, err.message)
      h.onStatus('down')
    }
  })
  return {
    send: msg => { void ch.send({ type: 'broadcast', event: 'patch', payload: msg }) },
    track: async meta => { try { await ch.track(meta) } catch { /* ok */ } },
    close: () => { void supabase().removeChannel(ch) },
  }
}

// ---------------------------------------------------------------- Cloudflare WebSocket

const PING_EVERY = 25_000
const MAX_BACKOFF = 30_000

function openSocket(token: string, h: LiveHandlers): LiveChannel {
  const url = `${API_URL.replace(/^http/, 'ws')}/realtime/v1/${encodeURIComponent(token)}`
  let ws: WebSocket | null = null
  let closed = false
  let meta: PresenceMeta | null = null
  let backoff = 1_000
  let ping: ReturnType<typeof setInterval> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined

  const sendRaw = (msg: unknown) => {
    if (ws?.readyState === WebSocket.OPEN) try { ws.send(JSON.stringify(msg)) } catch { /* closing */ }
  }

  const connect = () => {
    if (closed) return
    const sock = new WebSocket(url)
    ws = sock
    sock.onopen = () => {
      backoff = 1_000
      clearInterval(ping)
      ping = setInterval(() => sendRaw({ t: 'ping' }), PING_EVERY)
      if (meta) sendRaw({ t: 'track', key: CLIENT_ID, meta })
      h.onStatus('live')
    }
    sock.onmessage = e => {
      let msg: { t?: string; payload?: PatchMessage; peers?: { key: string; name?: string; color?: string; role?: ShareRole }[] }
      try { msg = JSON.parse(String(e.data)) } catch { return }
      if (msg.t === 'patch' && msg.payload) h.onPatch(msg.payload)
      else if (msg.t === 'presence' && Array.isArray(msg.peers)) {
        h.onPresence(msg.peers.map(p => ({
          key: p.key, name: p.name || 'Someone', color: p.color || '#888', role: p.role ?? 'view', self: p.key === CLIENT_ID,
        })))
      }
    }
    sock.onclose = e => {
      clearInterval(ping)
      if (ws === sock) ws = null
      if (closed) return
      h.onStatus('down')
      // 4001 / 4004: link regenerated or project deleted; the next pull notices, retry slowly.
      const wait = e.code === 4001 || e.code === 4004 ? MAX_BACKOFF : backoff
      backoff = Math.min(backoff * 2, MAX_BACKOFF)
      retry = setTimeout(connect, wait)
    }
    sock.onerror = () => { /* onclose follows */ }
  }
  connect()

  return {
    send: msg => sendRaw({ t: 'patch', payload: msg }),
    track: async m => { meta = m; sendRaw({ t: 'track', key: CLIENT_ID, meta: m }) },
    close: () => {
      closed = true
      clearInterval(ping)
      clearTimeout(retry)
      try { ws?.close(1000, 'bye') } catch { /* already closed */ }
      ws = null
    },
  }
}
