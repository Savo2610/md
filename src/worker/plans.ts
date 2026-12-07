// Dienstpläne: Eintragen und Abstimmen ohne Konto, Anlegen und Ändern für
// Agenten (JSON-API und MCP).
//
//   POST  /api/plans               Plan anlegen ({ title, info, place, shifts, polls, to? })
//   GET   /api/plans/<id>          Plan als JSON (mit IDs und Eintragungen)
//   PATCH /api/plans/<id>          Änderungen ({ ops: [...] }, X-Edit-Key oder Bearer API_KEY)
//   POST  /api/plans/<id>/act      eintragen, austragen, abstimmen ({ type, …, token })
//   POST  /mcp                     MCP-Server (Streamable HTTP, ohne Sitzung)
//
// Wer sich einträgt, schickt `token`, einen zufälligen Schlüssel aus seinem
// Browser. Im Plan steht davon nur der Hash (pid). Angemeldet zählt dazu das
// Konto, dann gilt die Eintragung auf allen Geräten als „meine“.

import * as Y from 'yjs';
import { buildPlan, planMarkdown, type PlanActionInput, type PlanOp, type PlanSpec } from '../shared/plan';
import { titleOf } from '../shared/title';
import { randomId } from './crypto';
import { currentUser, type User } from './auth';
import { isAdmin, normalizeId } from './access';
import { docStub, registry, type Env } from './env';
import { AGENT_PER_IP } from './registry';
import { INBOX, INBOX_NAME } from './agents';
import { fail, ip, json, readJson } from './http';
import { callPackTool, PACK_TOOLS } from './packs';
import { callFormTool, FORM_HOST, FORM_TOOLS } from './forms';

/** Eigene Adresse für Dienstpläne (leitet nach md.veerka.mp/plan weiter, nur /mcp antwortet direkt). */
export const PLAN_HOST = 'plan.veerka.mp';
const CANONICAL = 'https://md.veerka.mp';

/** Links zeigen auf md (dort liegen Schlüssel, Konto und App), auch wenn die Anfrage über die Plan-Adresse kam. */
export function planOrigin(req: Request): string {
  const u = new URL(req.url);
  return u.hostname === PLAN_HOST || u.hostname === FORM_HOST ? CANONICAL : u.origin;
}
/** Link zum Teilen: kurz über plan.veerka.mp/<id> (leitet nach md.veerka.mp/plan/<id> weiter, das #edit=… bleibt dabei erhalten). */
export const planUrl = (origin: string, id: string) =>
  new URL(origin).hostname === new URL(CANONICAL).hostname ? `https://${PLAN_HOST}/${encodeURIComponent(id)}` : `${origin}/plan/${encodeURIComponent(id)}`;

async function sha(input: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}
/** Kennung ohne Konto: aus dem Schlüssel im Browser (rechnet der Browser genauso). */
export const guestPid = async (token: string) => `g${await sha(`plan:${token}`)}`;
/** Kennung mit Konto: gleich auf allen Geräten, ohne die Google-ID preiszugeben. */
export const userPid = async (user: User, env: Env) => `u${await sha(`plan-user:${user.sub}:${env.SESSION_SECRET || ''}`)}`;

export async function plansApi(req: Request, env: Env, parts: string[]): Promise<Response> {
  const method = req.method;
  const origin = planOrigin(req);

  if (!parts.length && method === 'POST') {
    const body = await readJson<PlanSpec & { to: string; id: string }>(req);
    const r = await createPlan(req, env, body, origin);
    return 'error' in r ? fail(r.status, r.error) : json(r, 201);
  }

  const id = parts[0] ? normalizeId(parts[0]) : null;
  if (!id) return fail(400, 'Ungültige ID.');
  const stub = docStub(env, id);

  if (!parts[1] && method === 'GET') {
    const state = await stub.planState();
    if (!state) return fail(404, 'Plan nicht gefunden.');
    return json({ id, url: planUrl(origin, id), ...state });
  }

  if (!parts[1] && method === 'PATCH') {
    if (!(await mayEdit(req, env, id, req.headers.get('x-edit-key')))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const { ops } = await readJson<{ ops: PlanOp[] }>(req);
    const r = await stub.planOps(JSON.stringify(ops ?? null));
    if (!r.ok) return fail(r.status || 400, r.error || "Ging nicht.");
    return json({ id, url: planUrl(origin, id), results: r.results });
  }

  if (parts[1] === 'act' && method === 'POST') {
    const { success } = await env.UPLOAD_LIMIT.limit({ key: `plan:${ip(req)}` });
    if (!success) return fail(429, 'Zu viele Anfragen. Bitte kurz warten.');
    const body = await readJson<PlanActionInput & { token: string }>(req);
    const token = typeof body.token === 'string' && /^[\w-]{16,64}$/.test(body.token) ? body.token : '';
    const user = await currentUser(req, env);
    const pids = [...(user ? [await userPid(user, env)] : []), ...(token ? [await guestPid(token)] : [])];
    const editKey = req.headers.get('x-edit-key');
    const editor = !!editKey && (await stub.checkKey(editKey));
    if (editKey && !editor) return fail(401, 'Keine Berechtigung zum Planen.');
    if (!pids.length && !editor) return fail(400, 'Schlüssel fehlt.');
    if (!['signup', 'unsign', 'vote', 'rename', 'comment', 'uncomment'].includes(String(body.type))) return fail(400, 'Unbekannte Aktion.');
    if (body.type === 'rename' && !pids.length) return fail(400, 'Schlüssel fehlt.');
    // Planer tragen andere ein: jede Eintragung bekommt eine eigene Kennung.
    const act = editor && body.type === 'signup' ? [`a${randomId(12)}`] : pids;
    // Umbenennen betrifft nur die eigenen Einträge, auch für Planer.
    const asEditor = editor && body.type !== 'rename' && body.type !== 'comment';
    const r = await stub.planAction(JSON.stringify(body), body.type === 'rename' || body.type === 'comment' ? pids : act, asEditor);
    if (!r.ok) return fail(r.status || 409, r.error || "Ging nicht.");
    return json(r);
  }

  return fail(404, 'Unbekannt.');
}

async function mayEdit(req: Request, env: Env, id: string, key: string | null): Promise<boolean> {
  if (await isAdmin(req, env)) return true;
  return !!key && docStub(env, id).checkKey(key);
}

type Created = { id: string; url: string; editUrl: string; editKey: string; raw: string; sentTo?: string };

/** Anlegen für Agenten: wie Dokumente ohne Schlüssel mit Tageskontingent pro IP. */
async function createPlan(req: Request, env: Env, body: Partial<PlanSpec & { to: string; id: string }>, origin: string): Promise<Created | { error: string; status: number }> {
  const keyed = await isAdmin(req, env);
  if (!keyed && req.headers.get('authorization')) return { status: 401, error: 'API key is wrong. Leave out the Authorization header to create without a key.' };
  const to = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
  if (to && to !== INBOX) return { status: 400, error: `Unknown recipient "${body.to}". The only recipient is "${INBOX}".` };
  if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A plan needs a "title".' };
  if (!keyed) {
    if (body.id) return { status: 403, error: 'A custom id needs an API key.' };
    const { success } = await env.CREATE_LIMIT.limit({ key: `agent:${ip(req)}` });
    if (!success || !(await registry(env).agentCreate(ip(req)))) return { status: 429, error: `Daily limit reached (${AGENT_PER_IP} per day). Try again tomorrow.` };
  }
  const id = body.id ? normalizeId(String(body.id)) : randomId();
  if (!id) return { status: 400, error: 'Invalid id.' };
  const doc = buildPlan(body);
  const state = Y.encodeStateAsUpdate(doc);
  const markdown = planMarkdown(doc);
  doc.destroy();
  const stub = docStub(env, id);
  const editKey = await stub.create(id, '', undefined, 'plan', state, !keyed);
  if (!editKey) return { status: 409, error: 'This id is taken.' };
  if (to) await registry(env).sendToAdmin({ id, title: titleOf(markdown), editKey, ownerKey: await stub.ownerKey(), at: Date.now() });
  const url = planUrl(origin, id);
  return { id, url, editUrl: `${url}#edit=${editKey}`, editKey, raw: `${origin}/${encodeURIComponent(id)}.md`, ...(to ? { sentTo: INBOX_NAME } : {}) };
}

// ── MCP ─────────────────────────────────────────────────────────────────────
// Streamable HTTP ohne Sitzung: jede Anfrage ist ein JSON-RPC-Aufruf, die
// Antwort kommt als JSON. Keine Server-Nachrichten, darum kein GET/SSE.

const SHIFT_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'e.g. "Schicht 1" or "Aufbau"' },
    date: { type: 'string', description: 'YYYY-MM-DD, the day of the event: a shift starting after midnight (before 05:00) keeps the date of the evening before and is listed after it' },
    start: { type: 'string', description: 'HH:MM (24 h)' },
    end: { type: 'string', description: 'HH:MM (24 h), may be past midnight' },
    note: { type: 'string' },
    tasks: {
      type: 'array',
      description: 'Positions within the shift, each with the number of people needed. Leave out for a simple shift with `need` places.',
      items: { type: 'object', properties: { name: { type: 'string' }, need: { type: 'integer', minimum: 1, maximum: 99 } }, required: ['name'] },
    },
    need: { type: 'integer', minimum: 1, maximum: 99, description: 'Places for a shift without tasks' },
  },
};
const POLL_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'The question' },
    note: { type: 'string' },
    options: { type: 'array', items: { type: 'string' } },
    multi: { type: 'boolean', description: 'Several answers allowed (default true). false = pick one.' },
    maybe: { type: 'boolean', description: 'Offer "maybe" besides yes (default false), good for date polls.' },
  },
  required: ['title', 'options'],
};

const OPS_DOC = `Operations (applied in order, all or nothing):
- {"op":"set_plan","title"?,"info"?,"closed"?,"group"?}  closed=true stops sign-ups; group "task" lists by task (each task with its own times) instead of by day
- {"op":"add_shift", ...shift fields, "ref"?}  returns id and task ids
- {"op":"add_poll", ...poll fields, "ref"?}  returns id and option ids
- {"op":"update","id","title"?,"note"?,"date"?,"start"?,"end"?,"multi"?,"maybe"?}  shift or poll
- {"op":"duplicate_shift","id","date"?,"start"?,"end"?,"title"?,"ref"?}  copy without sign-ups
- {"op":"remove","id"}  shift or poll, with its sign-ups/votes
- {"op":"add_task","shift","name","need"} / {"op":"update_task","shift","task","name"?,"need"?} / {"op":"remove_task","shift","task"}
- {"op":"add_option","poll","label"} / {"op":"update_option","poll","option","label"} / {"op":"remove_option","poll","option"}
- {"op":"signup","shift","task","name"} / {"op":"unsign","signup"}  put people on or off a shift
A "ref" given to add_shift/add_poll can stand in for the id in later operations of the same call. Get ids with get_plan.`;

const TOOLS = [
  {
    name: 'create_plan',
    description: 'Create a shift plan (Dienstplan) with shifts people sign up for and optional polls. Anyone with `url` can sign up and vote without an account. Give the user `editUrl`: it opens the plan for editing and puts it in their list. Shifts are grouped by day and sorted by time.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        info: { type: 'string', description: 'Description shown above the shifts: place, meeting point, contact (plain text, line breaks kept)' },
        shifts: { type: 'array', items: SHIFT_SCHEMA },
        polls: { type: 'array', items: POLL_SCHEMA },
        send_to_julian: { type: 'boolean', description: `Also put the plan into ${INBOX_NAME}'s list (he runs this service). Only if your user agreed.` },
      },
      required: ['title'],
    },
  },
  {
    name: 'get_plan',
    description: 'Read a plan: shifts with tasks and who signed up, polls with answers, all with ids for edit_plan.',
    inputSchema: { type: 'object', properties: { plan: { type: 'string', description: 'Plan id or URL' } }, required: ['plan'] },
  },
  {
    name: 'edit_plan',
    description: `Change a plan. Needs the edit key (from create_plan, or the part after #edit= of the edit link; passing the full edit link as "plan" works too). People who have the plan open see changes live.\n\n${OPS_DOC}`,
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Plan id, URL or edit link' },
        edit_key: { type: 'string' },
        ops: { type: 'array', items: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] } },
      },
      required: ['plan', 'ops'],
    },
  },
];

const INSTRUCTIONS = `md.veerka.mp for groups: shift plans (Dienstpläne: shifts and polls, people sign up without an account), packing lists (Packlisten: who brings what) and forms (Formulare: surveys, sign-up and feedback forms, answered without an account). Always give your user the editUrl from create_plan, create_pack or create_form; with it they can change everything afterwards in the browser. Ask before using send_to_julian.`;

interface RpcRequest { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

export async function mcp(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET' || req.method === 'DELETE') return new Response('Kein Ereignisstrom: bitte POST (Streamable HTTP ohne Sitzung).', { status: 405, headers: { allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const body = await req.json<RpcRequest | RpcRequest[]>().catch(() => null);
  if (!body) return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  const list = Array.isArray(body) ? body : [body];
  const out = (await Promise.all(list.map(m => handleRpc(req, env, m)))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? out : out[0]);
}

async function handleRpc(req: Request, env: Env, m: RpcRequest): Promise<object | null> {
  const isNote = m.id === undefined || m.id === null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  if (!m || typeof m.method !== 'string') return err(-32600, 'Invalid request');
  if (m.method.startsWith('notifications/')) return null;
  switch (m.method) {
    case 'initialize': {
      const wanted = String(m.params?.protocolVersion || '');
      const known = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return ok({
        protocolVersion: known.includes(wanted) ? wanted : known[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'md-dienstplan', title: 'Dienstpläne, Packlisten und Formulare (md.veerka.mp)', version: '1.2.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [...TOOLS, ...PACK_TOOLS, ...FORM_TOOLS] });
    case 'tools/call': {
      const name = String(m.params?.name || '');
      const args = (m.params?.arguments || {}) as Record<string, unknown>;
      try {
        const data = await callTool(req, env, name, args);
        return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 1) }], structuredContent: data });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default: return isNote ? null : err(-32601, `Method not found: ${m.method}`);
  }
}

/** Plan-ID (und ggf. Schlüssel) aus ID, Link oder Bearbeiten-Link. */
function parsePlanRef(raw: unknown): { id: string | null; key: string | null } {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const key = /#edit=([\w-]+)/.exec(s)?.[1] ?? null;
  const path = s.replace(/#.*$/, '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/(plan\/)?/, '').replace(/\.md$/, '').replace(/\/+$/, '');
  return { id: path && !path.includes('/') ? normalizeId(path) : null, key };
}

async function callTool(req: Request, env: Env, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const origin = planOrigin(req);
  if (PACK_TOOLS.some(t => t.name === name)) return callPackTool(req, env, origin, name, args);
  if (FORM_TOOLS.some(t => t.name === name)) return callFormTool(req, env, origin, name, args);
  if (name === 'create_plan') {
    const r = await createPlan(req, env, { ...(args as PlanSpec), to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if ('error' in r) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit) and url (to share for sign-ups).' };
  }
  const { id, key } = parsePlanRef(args.plan);
  if (!id) throw new Error('Unknown plan. Pass the id or the link.');
  const stub = docStub(env, id);
  if (name === 'get_plan') {
    const state = await stub.planState();
    if (!state) throw new Error('Plan not found.');
    return { id, url: planUrl(origin, id), ...state };
  }
  if (name === 'edit_plan') {
    const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
    if (!editKey || !(await stub.checkKey(editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
    const r = await stub.planOps(JSON.stringify(args.ops ?? null));
    if (!r.ok) throw new Error(r.error);
    return { id, url: planUrl(origin, id), results: r.results };
  }
  throw new Error(`Unknown tool "${name}".`);
}
