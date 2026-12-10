// Dienstpläne: Eintragen und Abstimmen ohne Konto, Anlegen und Ändern für
// Agenten (JSON-API und MCP).
//
//   POST  /api/plans               Plan anlegen ({ title, info, place, shifts, polls, to? })
//   GET   /api/plans/<id>          Plan als JSON (mit IDs und Eintragungen)
//   PATCH /api/plans/<id>          Änderungen ({ ops: [...] }, X-Edit-Key oder Bearer API_KEY)
//   POST  /api/plans/<id>/act      eintragen, austragen, abstimmen ({ type, …, token })
//
// Dazu die MCP-Werkzeuge create_plan, get_plan, edit_plan (Server: mcp.ts).
//
// Wer sich einträgt, schickt `token`, einen zufälligen Schlüssel aus seinem
// Browser. Im Plan steht davon nur der Hash (pid). Angemeldet zählt dazu das
// Konto, dann gilt die Eintragung auf allen Geräten als „meine“.

import * as Y from 'yjs';
import { buildPlan, planMarkdown, type PlanActionInput, type PlanOp, type PlanSpec } from '../shared/plan';
import { randomId } from './crypto';
import { currentUser, type User } from './auth';
import { canEdit, canEditWith, normalizeId } from './access';
import { resolveDoc, type Env } from './env';
import { INBOX, INBOX_NAME } from './agents';
import { fail, ip, json, readJson, sameOrigin } from './http';
import { createForAgent, isProblem, type Created, type Problem } from './create';
import { linkOrigin, parseRef, planUrl } from './links';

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
  const origin = linkOrigin(req);

  if (!parts.length && method === 'POST') {
    const body = await readJson<PlanSpec & { to: string; id: string }>(req);
    const r = await createPlan(req, env, body, origin);
    return isProblem(r) ? fail(r.status, r.error) : json(r, 201);
  }

  const rawId = parts[0] ? normalizeId(parts[0]) : null;
  if (!rawId) return fail(400, 'Invalid id.');
  const { id, stub } = await resolveDoc(env, rawId);

  if (!parts[1] && method === 'GET') {
    const state = await stub.planState();
    if (!state) return fail(404, 'Plan not found.');
    return json({ id, url: planUrl(origin, id), ...state });
  }

  if (!parts[1] && method === 'PATCH') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const { ops } = await readJson<{ ops: PlanOp[] }>(req);
    const r = await stub.planOps(JSON.stringify(ops ?? null));
    if (!r.ok) return fail(r.status || 400, r.error || 'Did not work.');
    return json({ id, url: planUrl(origin, id), results: r.results });
  }

  if (parts[1] === 'act' && method === 'POST') {
    const { success } = await env.UPLOAD_LIMIT.limit({ key: `plan:${ip(req)}` });
    if (!success) return fail(429, 'Zu viele Anfragen. Bitte kurz warten.');
    const user = await currentUser(req, env);
    if (user && !sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
    const body = await readJson<PlanActionInput & { token: string }>(req);
    const token = typeof body.token === 'string' && /^[\w-]{16,64}$/.test(body.token) ? body.token : '';
    const pids = [...(user ? [await userPid(user, env)] : []), ...(token ? [await guestPid(token)] : [])];
    const editKey = req.headers.get('x-edit-key');
    const editor = !!editKey && (await stub.checkKey(editKey));
    if (editKey && !editor) return fail(401, 'Keine Berechtigung zum Planen.');
    if (!pids.length && !editor) return fail(400, 'Schlüssel fehlt.');
    if (!['signup', 'unsign', 'vote', 'rename', 'comment', 'uncomment'].includes(String(body.type))) return fail(400, 'Unbekannte Aktion.');
    if (body.type === 'rename' && !pids.length) return fail(400, 'Schlüssel fehlt.');
    // Planer tragen andere ein: jede Eintragung bekommt eine eigene Kennung.
    // Auch bei Kommentar/Abstimmung ohne Browser-Token keine leere Kennung erzeugen.
    const act = editor && (body.type === 'signup' || (!pids.length && (body.type === 'comment' || body.type === 'vote')))
      ? [`a${randomId(12)}`]
      : pids;
    // Umbenennen betrifft nur die eigenen Einträge, auch für Planer.
    const asEditor = editor && body.type !== 'rename' && body.type !== 'comment';
    const r = await stub.planAction(JSON.stringify(body), body.type === 'rename' ? pids : act, asEditor);
    if (!r.ok) return fail(r.status || 409, r.error || "Ging nicht.");
    return json(r);
  }

  return fail(404, 'Unbekannt.');
}

/** Anlegen für Agenten (Kontingent, Schlüssel und Empfänger: create.ts). */
function createPlan(req: Request, env: Env, body: Partial<PlanSpec & { to: string; id: string }>, origin: string): Promise<Created | Problem> {
  return createForAgent(req, env, origin, 'plan', body, () => {
    if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A plan needs a "title".' };
    const doc = buildPlan(body);
    const state = Y.encodeStateAsUpdate(doc);
    const markdown = planMarkdown(doc);
    doc.destroy();
    return { markdown, state };
  });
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

export const PLAN_TOOLS = [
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

export async function callPlanTool(req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'create_plan') {
    const r = await createPlan(req, env, { ...(args as PlanSpec), id: args.id as string, to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if (isProblem(r)) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit) and url (to share for sign-ups).' };
  }
  const { id: rawId, key } = parseRef(args.plan);
  if (!rawId) throw new Error('Unknown plan. Pass the id or the link.');
  const { id, stub } = await resolveDoc(env, rawId);
  if (name === 'get_plan') {
    const state = await stub.planState();
    if (!state) throw new Error('Plan not found.');
    return { id, url: planUrl(origin, id), ...state };
  }
  if (name === 'edit_plan') {
    const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
    if (!(await canEditWith(req, env, id, editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
    const r = await stub.planOps(JSON.stringify(args.ops ?? null));
    if (!r.ok) throw new Error(r.error);
    return { id, url: planUrl(origin, id), results: r.results };
  }
  throw new Error(`Unknown tool "${name}".`);
}
