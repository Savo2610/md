// MCP-Server für Agenten: ein Server für alles auf md (Dokumente,
// Dienstpläne, Packlisten, Formulare). Adresse: https://md.veerka.mp/mcp.
// plan.veerka.mp/mcp und forms.veerka.mp/mcp antworten genauso (ältere
// Einrichtungen von Agenten zeigen noch dorthin).
//
// Streamable HTTP ohne Sitzung: jede Anfrage ist ein JSON-RPC-Aufruf, die
// Antwort kommt als JSON. Keine Server-Nachrichten, darum kein GET/SSE.
//
// Werkzeuge immer nach dem Muster create_<art>, get_<art>, edit_<art>; die
// Werkzeuge selbst stehen bei ihrer Art (docs.ts, plans.ts, packs.ts, forms.ts).

import type { Env } from './env';
import { json, readText } from './http';
import { linkOrigin } from './links';
import { callDocTool, DOC_TOOLS } from './docs';
import { callPlanTool, PLAN_TOOLS } from './plans';
import { callPackTool, PACK_TOOLS } from './packs';
import { callFormTool, FORM_TOOLS } from './forms';
import { callMemoTool, MEMO_TOOLS } from './memos';

type Call = (req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>, ctx: ExecutionContext) => Promise<Record<string, unknown>>;
interface Tool { name: string; description: string; inputSchema: { properties: Record<string, unknown> }; annotations?: Record<string, unknown> }

const GROUPS: [Tool[], Call][] = [
  [DOC_TOOLS, callDocTool],
  [PLAN_TOOLS, callPlanTool],
  [PACK_TOOLS, callPackTool],
  [FORM_TOOLS, callFormTool],
  [MEMO_TOOLS, callMemoTool],
];

/** Eigene Adresse beim Anlegen, nur mit API-Schlüssel (Bearer im Header der MCP-Verbindung). */
const ID_PROP = { type: 'string', description: 'Custom address (letters, digits, - and _). Only with the API key or personal account token; leave out for a random one.' };

/** Lesen ändert nichts; Ändern ist wiederholbar, Anlegen nicht. */
function withHints(t: Tool): Tool {
  const read = t.name.startsWith('get_') || t.name.startsWith('list_');
  const create = t.name.startsWith('create_');
  const customId = create && t.name !== 'create_memo';
  return {
    ...t,
    inputSchema: customId ? { ...t.inputSchema, properties: { ...t.inputSchema.properties, id: ID_PROP } } : t.inputSchema,
    annotations: { readOnlyHint: read, destructiveHint: false, idempotentHint: !create, openWorldHint: false, ...t.annotations },
  };
}

const TOOLS = GROUPS.flatMap(([tools]) => tools.map(withHints));
const CALLS = new Map<string, Call>(GROUPS.flatMap(([tools, call]) => tools.map(t => [t.name, call] as const)));

const INSTRUCTIONS = `md.veerka.mp: shareable links without an account (documents, shift plans, packing lists, forms) plus private memos for signed-in accounts.
- Public / link-based: Markdown documents (create_doc, get_doc, edit_doc), shift plans (Dienstpläne), packing lists (Packlisten) and forms (Formulare). get_doc reads any md link. Every create_* returns url (to share) and editUrl (always give it to your user). Editing needs the edit key from editUrl (or a personal account token when the document is in that account). Ask before using send_to_julian.
- Private memos (list_memos, create_memo, edit_memo, delete_memo): require a personal account token in the Authorization header ("Bearer mdt_…"), created in the account menu on md.veerka.mp/memos.`;

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

const MAX_BATCH = 20;
const MAX_MCP_BODY = 2 * 1024 * 1024;

export async function mcp(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method === 'GET' || req.method === 'DELETE') return new Response('No event stream: use POST (Streamable HTTP without session).', { status: 405, headers: { allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const raw = await readText(req, MAX_MCP_BODY);
  if (raw === null) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large.' } }, 413);
  let body: RpcRequest | RpcRequest[] | null = null;
  try { body = JSON.parse(raw); } catch { body = null; }
  if (!body || typeof body !== 'object') return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  const list = Array.isArray(body) ? body : [body];
  if (list.length > MAX_BATCH) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `At most ${MAX_BATCH} requests per batch.` } }, 400);
  const out = (await Promise.all(list.map(m => handleRpc(req, env, ctx, m)))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? out : out[0]);
}

async function handleRpc(req: Request, env: Env, ctx: ExecutionContext, m: RpcRequest): Promise<object | null> {
  const isNote = m?.id === undefined || m?.id === null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: m?.id ?? null, error: { code, message } });
  if (!m || typeof m.method !== 'string') return err(-32600, 'Invalid request');
  if (m.method.startsWith('notifications/')) return null;
  switch (m.method) {
    case 'initialize': {
      const wanted = String(m.params?.protocolVersion || '');
      const known = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return ok({
        protocolVersion: known.includes(wanted) ? wanted : known[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'md', title: 'md.veerka.mp: Dokumente, Memos, Dienstpläne, Packlisten, Formulare', version: '2.1.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = String(m.params?.name || '');
      const args = (m.params?.arguments || {}) as Record<string, unknown>;
      const call = CALLS.get(name);
      if (!call) return ok({ content: [{ type: 'text', text: `Unknown tool "${name}".` }], isError: true });
      try {
        const data = await call(req, env, linkOrigin(req), name, args, ctx);
        return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], structuredContent: data });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default: return isNote ? null : err(-32601, `Method not found: ${m.method}`);
  }
}
