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
// Dazu die MCP-Werkzeuge create_form, get_form, edit_form, get_form_responses (Server: mcp.ts).

import * as Y from 'yjs';
import { buildForm, formMarkdown, QUESTION_TYPES, type FormSpec } from '../shared/form';
import { canEdit, canEditWith, isAdmin, normalizeId, turnstileOk } from './access';
import { currentUser } from './auth';
import { resolveDoc, type Env } from './env';
import { INBOX, INBOX_NAME } from './agents';
import { fail, ip, json, readJson, sameOrigin } from './http';
import { createForAgent, isProblem, type Created, type Problem } from './create';
import { formUrl, parseRef } from './links';

export async function formsApi(req: Request, env: Env, parts: string[], origin: string): Promise<Response> {
  const method = req.method;
  if (!parts.length && method === 'POST') {
    const r = await createForm(req, env, await readJson<FormSpec & { to: string; id: string }>(req), origin);
    return isProblem(r) ? fail(r.status, r.error) : json(r, 201);
  }
  const rawId = parts[0] ? normalizeId(parts[0]) : null;
  if (!rawId) return fail(400, 'Invalid id.');
  const { id, stub } = await resolveDoc(env, rawId);

  if (!parts[1] && method === 'GET') {
    const state = await stub.formState();
    if (!state) return fail(404, 'Form not found.');
    return json({ id, url: formUrl(origin, id), ...state });
  }

  if (!parts[1] && method === 'PATCH') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const { ops } = await readJson<{ ops: unknown[] }>(req);
    const r = await stub.formOps(JSON.stringify(ops ?? null));
    if (!r.ok) return fail(r.status || 400, r.error || 'Did not work.');
    return json({ id, url: formUrl(origin, id), results: r.results });
  }

  if (parts[1] === 'submit' && !parts[2] && method === 'POST') {
    const { success } = await env.UPLOAD_LIMIT.limit({ key: `form:${ip(req)}` });
    if (!success) return fail(429, 'Zu viele Antworten auf einmal. Bitte kurz warten.');
    const user = await currentUser(req, env);
    if (user && !sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
    const body = await readJson<{ answers: Record<string, unknown>; token: string }>(req);
    const trusted = user || (await isAdmin(req, env));
    if (!trusted && !(await turnstileOk(env, body.token, ip(req)))) return fail(403, 'Spam-Schutz nicht bestanden. Bitte Seite neu laden.');
    const r = await stub.formSubmit(JSON.stringify(body.answers ?? {}));
    if (!r.ok) return json({ error: r.error, ...(r.errors ? { errors: r.errors } : {}) }, r.status || 400);
    return json({ ok: true, n: r.n });
  }

  if (parts[1] === 'responses' && !parts[3]) {
    if (!(await canEdit(req, env, id))) return fail(401, 'Bearbeitungsschlüssel fehlt oder stimmt nicht (Header X-Edit-Key).');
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

/** Anlegen für Agenten (Kontingent, Schlüssel und Empfänger: create.ts). */
function createForm(req: Request, env: Env, body: Partial<FormSpec & { to: string; id: string }>, origin: string): Promise<Created | Problem> {
  return createForAgent(req, env, origin, 'form', body, () => {
    if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A form needs a "title".' };
    const doc = buildForm(body);
    const state = Y.encodeStateAsUpdate(doc);
    const markdown = formMarkdown(doc);
    doc.destroy();
    return { markdown, state };
  });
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
    const r = await createForm(req, env, { ...(args as FormSpec), id: args.id as string, to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if (isProblem(r)) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit and see answers) and url (to share for answering).' };
  }
  const { id: rawId, key } = parseRef(args.form);
  if (!rawId) throw new Error('Unknown form. Pass the id or the link.');
  const { id, stub } = await resolveDoc(env, rawId);
  if (name === 'get_form') {
    const state = await stub.formState();
    if (!state) throw new Error('Form not found.');
    return { id, url: formUrl(origin, id), ...state };
  }
  const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
  if (!(await canEditWith(req, env, id, editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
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
