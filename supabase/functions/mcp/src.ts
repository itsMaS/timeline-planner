/**
 * `mcp` Edge Function: the Timeline Planner AI connector, an MCP server
 * (Streamable HTTP, stateless) for one project. The connector URL is
 *
 *   https://qrkywsxdujxlognlthts.supabase.co/functions/v1/mcp/<api token>
 *
 * and works in any MCP client (Claude, ChatGPT, Gemini CLI, Cursor, VS Code…).
 * All logic lives in `src/api/mcp.ts`; every tool goes through the same
 * token-checked `api_*` RPCs, so the connector can do what the API token can
 * and nothing more.
 *
 * Bundled from src.ts into index.ts by `npm run build:api`; deploy the bundle
 * with verify_jwt off (MCP clients send no Supabase key).
 */
import { handleMcp } from '../../../src/api/mcp'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? 'https://qrkywsxdujxlognlthts.supabase.co'
// The public publishable key the web app ships (src/sync/client.ts); access is decided by the API token.
const PUBLISHABLE_KEY = 'sb_publishable_kACkHPr69j5z8IQoMostxg_Ync3Z4If'

Deno.serve((req: Request) => handleMcp(req, { supabaseUrl: SUPABASE_URL, apikey: PUBLISHABLE_KEY }))
