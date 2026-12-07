// Packlisten für Agenten: anlegen, lesen, ändern (wie Dienstpläne, plans.ts).
//
//   POST  /api/packs          Liste anlegen ({ title, items, to? })
//   GET   /api/packs/<id>     Liste als JSON (Artikel mit IDs, wie viel eingepackt ist)
//   PATCH /api/packs/<id>     Änderungen ({ ops: [...] }, X-Edit-Key oder Bearer API_KEY)
//
// Dazu die MCP-Werkzeuge create_pack, get_pack, edit_pack (Server: mcp.ts).

import * as Y from 'yjs';
import { buildPack, packMarkdown, CATEGORIES, type PackOp, type PackSpec } from '../shared/pack';
import { canEditWith, isAdmin, normalizeId } from './access';
import { docStub, type Env } from './env';
import { INBOX, INBOX_NAME } from './agents';
import { fail, json, readJson } from './http';
import { createForAgent, isProblem, type Created, type Problem } from './create';
import { packUrl, parseRef } from './links';

export async function packsApi(req: Request, env: Env, parts: string[], origin: string): Promise<Response> {
  const method = req.method;
  if (!parts.length && method === 'POST') {
    const r = await createPack(req, env, await readJson<PackSpec & { to: string; id: string }>(req), origin);
    return isProblem(r) ? fail(r.status, r.error) : json(r, 201);
  }
  const id = parts[0] ? normalizeId(parts[0]) : null;
  if (!id || parts[1]) return fail(404, 'Unknown.');
  const stub = docStub(env, id);
  if (method === 'GET') {
    const state = await stub.packState();
    if (!state) return fail(404, 'Packing list not found.');
    return json({ id, url: packUrl(origin, id), ...state });
  }
  if (method === 'PATCH') {
    const key = req.headers.get('x-edit-key');
    if (!(await isAdmin(req, env)) && !(key && (await stub.checkKey(key)))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const { ops } = await readJson<{ ops: PackOp[] }>(req);
    const r = await stub.packOps(JSON.stringify(ops ?? null));
    if (!r.ok) return fail(r.status || 400, r.error || 'Did not work.');
    return json({ id, url: packUrl(origin, id), results: r.results });
  }
  return fail(405, 'Method not allowed.');
}

/** Anlegen für Agenten (Kontingent, Schlüssel und Empfänger: create.ts). */
export function createPack(req: Request, env: Env, body: Partial<PackSpec & { to: string; id: string }>, origin: string): Promise<Created | Problem> {
  return createForAgent(req, env, origin, 'pack', body, () => {
    if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A packing list needs a "title".' };
    let doc: Y.Doc;
    try { doc = buildPack(body); } catch (e) { return { status: 400, error: e instanceof Error ? e.message : String(e) }; }
    const state = Y.encodeStateAsUpdate(doc);
    const markdown = packMarkdown(doc);
    doc.destroy();
    return { markdown, state };
  });
}

// ── MCP ─────────────────────────────────────────────────────────────────────

const ITEM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    qty: { type: 'integer', minimum: 1, maximum: 99, description: 'How many (default 1)' },
    mode: { type: 'string', enum: ['personal', 'shared'], description: 'personal: everyone packs their own (toothbrush). shared: the group needs qty in total (tent, grill). Guessed if left out.' },
    category: { type: 'string', enum: CATEGORIES.map(c => c.id), description: 'Guessed from the name if left out' },
  },
  required: ['name'],
};

export const PACK_OPS_DOC = `Operations (applied in order, all or nothing):
- {"op":"set_title","title"}  an emoji in front is kept, otherwise one is picked
- {"op":"add_item","name","qty"?,"mode"?,"category"?}  an item already on the list only gets the new qty
- {"op":"update_item","id","name"?,"qty"?,"mode"?,"category"?}
- {"op":"remove_item","id"}
Get ids with get_pack.`;

export const PACK_TOOLS = [
  {
    name: 'create_pack',
    description: 'Create a packing list (Packliste). Items are sorted into categories; people tick off what they packed, for shared items they see who brings what. Give the user `editUrl`.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'e.g. "Festival 2026" (an emoji is added if none)' },
        items: { type: 'array', items: ITEM_SCHEMA },
        send_to_julian: { type: 'boolean', description: `Also put the list into ${INBOX_NAME}'s list (he runs this service). Only if your user agreed.` },
      },
      required: ['title'],
    },
  },
  {
    name: 'get_pack',
    description: 'Read a packing list: items with ids, quantity, mode, category and how many are packed.',
    inputSchema: { type: 'object', properties: { pack: { type: 'string', description: 'List id or URL' } }, required: ['pack'] },
  },
  {
    name: 'edit_pack',
    description: `Change a packing list. Needs the edit key (from create_pack, or the part after #edit= of the edit link; passing the full edit link as "pack" works too). People who have the list open see changes live.\n\n${PACK_OPS_DOC}`,
    inputSchema: {
      type: 'object',
      properties: {
        pack: { type: 'string', description: 'List id, URL or edit link' },
        edit_key: { type: 'string' },
        ops: { type: 'array', items: { type: 'object', properties: { op: { type: 'string' } }, required: ['op'] } },
      },
      required: ['pack', 'ops'],
    },
  },
];

export async function callPackTool(req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'create_pack') {
    const r = await createPack(req, env, { ...(args as PackSpec), id: args.id as string, to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if (isProblem(r)) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit) and url (to share).' };
  }
  const { id, key } = parseRef(args.pack);
  if (!id) throw new Error('Unknown packing list. Pass the id or the link.');
  const stub = docStub(env, id);
  if (name === 'get_pack') {
    const state = await stub.packState();
    if (!state) throw new Error('Packing list not found.');
    return { id, url: packUrl(origin, id), ...state };
  }
  const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
  if (!(await canEditWith(req, env, id, editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
  const r = await stub.packOps(JSON.stringify(args.ops ?? null));
  if (!r.ok) throw new Error(r.error);
  return { id, url: packUrl(origin, id), results: r.results };
}
