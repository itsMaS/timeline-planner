/**
 * `api_query` Edge Function: rule evaluation and computed values for the API
 * (see `src/api/query.ts`, shared with the Cloudflare Worker).
 *
 * Bundled from src.ts into index.ts by `npm run build:api`; deploy the bundle.
 */
import { handleApiQuery } from '../../../src/api/query'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? 'https://qrkywsxdujxlognlthts.supabase.co'
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? ''

Deno.serve((req: Request) => handleApiQuery(req, { apiUrl: SUPABASE_URL, apikey: ANON_KEY }))
