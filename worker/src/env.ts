import type { Directory } from './directory'
import type { ProjectDO } from './project'

export interface Env {
  PROJECT: DurableObjectNamespace<ProjectDO>
  DIRECTORY: DurableObjectNamespace<Directory>
  IMAGES: R2Bucket
  /** "1" while data is being moved: every API call answers 503 (images still load). */
  MAINTENANCE?: string
  /** Bearer secret for /admin/* (the Supabase → Cloudflare import). Set with `wrangler secret put ADMIN_SECRET`. */
  ADMIN_SECRET?: string
}
