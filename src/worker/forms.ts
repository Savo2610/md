// Formulare: Absenden ohne Konto, Antworten lesen mit Bearbeitungsschlüssel,
// Anlegen für Agenten (JSON-API und MCP).
//
//   POST   /api/forms                          Formular anlegen ({ title, info, questions, to? })
//   GET    /api/forms/<id>                     Aufbau als JSON (ohne Antworten, mit ihrer Anzahl)
//   PATCH  /api/forms/<id>                     Aufbau ändern ({ ops: [...] }, X-Edit-Key oder Bearer API_KEY)
//   POST   /api/forms/<id>/submit              Antwort absenden ({ answers: { <Frage-ID>: … }, token }),
//                                               ohne Konto bzw. API-Schlüssel mit Turnstile-Token
//   GET    /api/forms/<id>/responses           alle Antworten (X-Edit-Key oder Bearer API_KEY)
//   POST   /api/forms/<id>/responses           Antworten übernehmen ({ responses: [{ at, answers }] }, X-Edit-Key)
//   DELETE /api/forms/<id>/responses[/<rid>]   eine bzw. alle Antworten löschen (X-Edit-Key)
//
// Dazu die MCP-Werkzeuge create_form, get_form, edit_form, get_form_responses (Server unter /mcp).

import * as Y from 'yjs';
import { buildForm, formMarkdown, QUESTION_TYPES, type FormSpec } from '../shared/form';
import { titleOf } from '../shared/title';
import { randomId } from './crypto';
import { isAdmin, normalizeId, turnstileOk } from './access';
import { currentUser } from './auth';
import { docStub, registry, type Env } from './env';
import { AGENT_PER_IP } from './registry';
import { INBOX, INBOX_NAME } from './agents';
import { fail, ip, json, readJson } from './http';

/** Eigene Adresse für Formulare (wie plan.veerka.mp: leitet nach md.veerka.mp/form weiter, /mcp und /api/forms antworten direkt). */
export const FORM_HOST = 'forms.veerka.mp';

/** Link zum Teilen: kurz über forms.veerka.mp/<id> (leitet nach md.veerka.mp/form/<id> weiter, #edit=… bleibt erhalten). */
export const formUrl = (origin: string, id: string) =>
  new URL(origin).hostname === 'md.veerka.mp' ? `https://${FORM_HOST}/${encodeURIComponent(id)}` : `${origin}/form/${encodeURIComponent(id)}`;

export async function formsApi(req: Request, env: Env, parts: string[], origin: string): Promise<Response> {
  const method = req.method;
  if (!parts.length && method === 'POST') {
    const r = await createForm(req, env, await readJson<FormSpec & { to: string; id: string }>(req), origin);
    return 'error' in r ? fail(r.status, r.error) : json(r, 201);
  }
  const id = parts[0] ? normalizeId(parts[0]) : null;
  if (!id) return fail(400, 'Ungültige ID.');
  const stub = docStub(env, id);

  if (!parts[1] && method === 'GET') {
    const state = await stub.formState();
    if (!state) return fail(404, 'Formular nicht gefunden.');
    return json({ id, url: formUrl(origin, id), ...state });
  }

  if (!parts[1] && method === 'PATCH') {
    const key = req.headers.get('x-edit-key');
    if (!(await isAdmin(req, env)) && !(key && (await stub.checkKey(key)))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const { ops } = await readJson<{ ops: unknown[] }>(req);
    const r = await stub.formOps(JSON.stringify(ops ?? null));
    if (!r.ok) return fail(r.status || 400, r.error || 'Ging nicht.');
    return json({ id, url: formUrl(origin, id), results: r.results });
  }

  if (parts[1] === 'submit' && !parts[2] && method === 'POST') {
    const { success } = await env.UPLOAD_LIMIT.limit({ key: `form:${ip(req)}` });
    if (!success) return fail(429, 'Zu viele Antworten auf einmal. Bitte kurz warten.');
    const body = await readJson<{ answers: Record<string, unknown>; token: string }>(req);
    const trusted = (await currentUser(req, env)) || (await isAdmin(req, env));
    if (!trusted && !(await turnstileOk(env, body.token, ip(req)))) return fail(403, 'Spam-Schutz nicht bestanden. Bitte Seite neu laden.');
    const r = await stub.formSubmit(JSON.stringify(body.answers ?? {}));
    if (!r.ok) return json({ error: r.error, ...(r.errors ? { errors: r.errors } : {}) }, r.status || 400);
    return json({ ok: true, n: r.n });
  }

  if (parts[1] === 'responses' && !parts[3]) {
    const key = req.headers.get('x-edit-key');
    if (!(await isAdmin(req, env)) && !(key && (await stub.checkKey(key)))) return fail(401, 'Bearbeitungsschlüssel fehlt oder stimmt nicht (Header X-Edit-Key).');
    if (method === 'GET' && !parts[2]) {
      const list = await stub.formResponses();
      if (!list) return fail(404, 'Formular nicht gefunden.');
      return json({ id, responses: list });
    }
    if (method === 'POST' && !parts[2]) {
      const body = await readJson<{ responses: unknown[] }>(req);
      const r = await stub.formImport(JSON.stringify(body.responses ?? null));
      if (!r.ok) return json({ error: r.error, ...(r.errors ? { errors: r.errors } : {}) }, r.status || 400);
      return json({ ok: true, added: r.added });
    }
    if (method === 'DELETE') {
      if (!(await stub.formDelete(parts[2] || null))) return fail(404, 'Formular nicht gefunden.');
      return json({ ok: true });
    }
  }

  return fail(404, 'Unbekannt.');
}

type Created = { id: string; url: string; editUrl: string; editKey: string; raw: string; sentTo?: string };

/** Anlegen ohne Schlüssel mit demselben Tageskontingent pro IP wie Dokumente, Pläne und Packlisten. */
async function createForm(req: Request, env: Env, body: Partial<FormSpec & { to: string; id: string }>, origin: string): Promise<Created | { error: string; status: number }> {
  const keyed = await isAdmin(req, env);
  if (!keyed && req.headers.get('authorization')) return { status: 401, error: 'API key is wrong. Leave out the Authorization header to create without a key.' };
  const to = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
  if (to && to !== INBOX) return { status: 400, error: `Unknown recipient "${body.to}". The only recipient is "${INBOX}".` };
  if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A form needs a "title".' };
  if (!keyed) {
    if (body.id) return { status: 403, error: 'A custom id needs an API key.' };
    const { success } = await env.CREATE_LIMIT.limit({ key: `agent:${ip(req)}` });
    if (!success || !(await registry(env).agentCreate(ip(req)))) return { status: 429, error: `Daily limit reached (${AGENT_PER_IP} per day). Try again tomorrow.` };
  }
  const id = body.id ? normalizeId(String(body.id)) : randomId();
  if (!id) return { status: 400, error: 'Invalid id.' };
  const doc = buildForm(body);
  const state = Y.encodeStateAsUpdate(doc);
  const markdown = formMarkdown(doc);
  doc.destroy();
  const stub = docStub(env, id);
  const editKey = await stub.create(id, '', undefined, 'form', state, !keyed);
  if (!editKey) return { status: 409, error: 'This id is taken.' };
  if (to) await registry(env).sendToAdmin({ id, title: titleOf(markdown), editKey, ownerKey: await stub.ownerKey(), at: Date.now() });
  const url = formUrl(origin, id);
  return { id, url, editUrl: `${url}#edit=${editKey}`, editKey, raw: `${origin}/${encodeURIComponent(id)}.md`, ...(to ? { sentTo: INBOX_NAME } : {}) };
}

// ── MCP ─────────────────────────────────────────────────────────────────────

const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: [...QUESTION_TYPES],
      description: 'text (short answer), long (paragraph), choice (pick one), multi (checkboxes), select (dropdown), scale (linear scale), rating (stars), grid (one choice per row), date, time, number, email, section (heading that splits the form, no answer)',
    },
    title: { type: 'string', description: 'The question (or the heading of a section)' },
    note: { type: 'string', description: 'Help text below the question' },
    required: { type: 'boolean' },
    options: { type: 'array', items: { type: 'string' }, description: 'choice, multi, select' },
    other: { type: 'boolean', description: 'choice, multi: add an "other" answer with a text field' },
    min: { type: 'integer', enum: [0, 1], description: 'scale: lowest value (default 1)' },
    max: { type: 'integer', minimum: 2, maximum: 10, description: 'scale: highest value (default 5); rating: number of stars (3–10, default 5)' },
    lo: { type: 'string', description: 'scale, rating: label of the lowest value' },
    hi: { type: 'string', description: 'scale, rating: label of the highest value' },
    rows: { type: 'array', items: { type: 'string' }, description: 'grid' },
    cols: { type: 'array', items: { type: 'string' }, description: 'grid' },
  },
  required: ['type', 'title'],
};

export const FORM_OPS_DOC = `Operations (applied in order, all or nothing):
- {"op":"set_form","title"?,"info"?,"thanks"?,"closed"?}  closed=true stops answers
- {"op":"add_question", ...question fields as in create_form, "after"?, "ref"?}  after = id of the question to insert behind (default: at the end); returns the new id
- {"op":"update_question","id", ...question fields to change}  "options", "rows", "cols" replace the whole list (renamed by position, extra ones removed)
- {"op":"move_question","id","after"}  after = id of the question to follow, null = to the top
- {"op":"remove_question","id"}
A "ref" given to add_question can stand in for the id in later operations of the same call. Get ids with get_form.`;

export const FORM_TOOLS = [
  {
    name: 'create_form',
    description: 'Create a form or survey (Formular). Anyone with `url` can answer without an account; only people with the edit link see the answers. Give the user `editUrl`: it opens the form for editing, shows the answers and puts the form in their list.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        info: { type: 'string', description: 'Description shown above the questions (plain text, line breaks kept)' },
        thanks: { type: 'string', description: 'Message shown after sending (default: a short thank you)' },
        questions: { type: 'array', items: QUESTION_SCHEMA },
        send_to_julian: { type: 'boolean', description: `Also put the form into ${INBOX_NAME}'s list (he runs this service). Only if your user agreed.` },
      },
      required: ['title'],
    },
  },
  {
    name: 'get_form',
    description: 'Read a form: its questions with ids and the number of answers so far.',
    inputSchema: { type: 'object', properties: { form: { type: 'string', description: 'Form id or URL' } }, required: ['form'] },
  },
  {
    name: 'edit_form',
    description: `Change a form. Needs the edit key (from create_form, or the part after #edit= of the edit link; passing the full edit link as "form" works too). People who have the form open see changes live. Answers are stored with the labels they had: renaming an option leaves older answers under the old label.\n\n${FORM_OPS_DOC}`,
    inputSchema: {
      type: 'object',
      properties: {
        form: { type: 'string', description: 'Form id, URL or edit link' },
        edit_key: { type: 'string' },
        ops: { type: 'array', items: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] } },
      },
      required: ['form', 'ops'],
    },
  },
  {
    name: 'get_form_responses',
    description: 'Read all answers of a form, oldest first. Needs the edit key (the part after #edit= of the edit link; passing the full edit link as "form" works too). Answers are keyed by question id (see get_form); choices are stored as their labels.',
    inputSchema: {
      type: 'object',
      properties: { form: { type: 'string', description: 'Form id, URL or edit link' }, edit_key: { type: 'string' } },
      required: ['form'],
    },
  },
];

export async function callFormTool(req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'create_form') {
    const r = await createForm(req, env, { ...(args as FormSpec), to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if ('error' in r) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit and see answers) and url (to share for answering).' };
  }
  const s = typeof args.form === 'string' ? args.form.trim() : '';
  const key = /#edit=([\w-]+)/.exec(s)?.[1] ?? null;
  const path = s.replace(/#.*$/, '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/(form\/)?/, '').replace(/\.md$/, '').replace(/\/+$/, '');
  const id = path && !path.includes('/') ? normalizeId(path) : null;
  if (!id) throw new Error('Unknown form. Pass the id or the link.');
  const stub = docStub(env, id);
  if (name === 'get_form') {
    const state = await stub.formState();
    if (!state) throw new Error('Form not found.');
    return { id, url: formUrl(origin, id), ...state };
  }
  const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
  if (!editKey || !(await stub.checkKey(editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
  if (name === 'edit_form') {
    const r = await stub.formOps(JSON.stringify(args.ops ?? null));
    if (!r.ok) throw new Error(r.error);
    return { id, url: formUrl(origin, id), results: r.results };
  }
  if (name !== 'get_form_responses') throw new Error(`Unknown tool "${name}".`);
  const list = await stub.formResponses();
  if (!list) throw new Error('Form not found.');
  return { id, url: formUrl(origin, id), responses: list };
}
