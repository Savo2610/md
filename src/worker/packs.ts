// Packlisten für Agenten: anlegen, lesen, ändern (wie Dienstpläne, plans.ts).
//
//   POST  /api/packs          Liste anlegen ({ title, items, to? })
//   GET   /api/packs/<id>     Liste als JSON (Artikel mit IDs, wie viel eingepackt ist)
//   PATCH /api/packs/<id>     Änderungen ({ ops: [...] }, X-Edit-Key oder Bearer API_KEY)
//
// Dazu die MCP-Werkzeuge create_pack, get_pack, edit_pack (Server unter /mcp).

import * as Y from 'yjs';
import { buildPack, packMarkdown, CATEGORIES, type PackOp, type PackSpec } from '../shared/pack';
import { titleOf } from '../shared/title';
import { randomId } from './crypto';
import { isAdmin, normalizeId } from './access';
import { docStub, registry, type Env } from './env';
import { AGENT_PER_IP } from './registry';
import { INBOX, INBOX_NAME } from './agents';
import { fail, ip, json, readJson } from './http';

export const packUrl = (origin: string, id: string) => `${origin}/pack/${encodeURIComponent(id)}`;

export async function packsApi(req: Request, env: Env, parts: string[], origin: string): Promise<Response> {
  const method = req.method;
  if (!parts.length && method === 'POST') {
    const r = await createPack(req, env, await readJson<PackSpec & { to: string; id: string }>(req), origin);
    return 'error' in r ? fail(r.status, r.error) : json(r, 201);
  }
  const id = parts[0] ? normalizeId(parts[0]) : null;
  if (!id || parts[1]) return fail(404, 'Unbekannt.');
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
    if (!r.ok) return fail(r.status || 400, r.error || 'Ging nicht.');
    return json({ id, url: packUrl(origin, id), results: r.results });
  }
  return fail(405, 'Methode nicht erlaubt.');
}

type Created = { id: string; url: string; editUrl: string; editKey: string; raw: string; sentTo?: string };

/** Anlegen ohne Schlüssel mit demselben Tageskontingent pro IP wie Dokumente und Pläne. */
export async function createPack(req: Request, env: Env, body: Partial<PackSpec & { to: string; id: string }>, origin: string): Promise<Created | { error: string; status: number }> {
  const keyed = await isAdmin(req, env);
  if (!keyed && req.headers.get('authorization')) return { status: 401, error: 'API key is wrong. Leave out the Authorization header to create without a key.' };
  const to = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
  if (to && to !== INBOX) return { status: 400, error: `Unknown recipient "${body.to}". The only recipient is "${INBOX}".` };
  if (typeof body.title !== 'string' || !body.title.trim()) return { status: 400, error: 'A packing list needs a "title".' };
  let doc: Y.Doc;
  try { doc = buildPack(body); } catch (e) { return { status: 400, error: e instanceof Error ? e.message : String(e) }; }
  if (!keyed) {
    if (body.id) { doc.destroy(); return { status: 403, error: 'A custom id needs an API key.' }; }
    const { success } = await env.CREATE_LIMIT.limit({ key: `agent:${ip(req)}` });
    if (!success || !(await registry(env).agentCreate(ip(req)))) { doc.destroy(); return { status: 429, error: `Daily limit reached (${AGENT_PER_IP} per day). Try again tomorrow.` }; }
  }
  const id = body.id ? normalizeId(String(body.id)) : randomId();
  if (!id) { doc.destroy(); return { status: 400, error: 'Invalid id.' }; }
  const state = Y.encodeStateAsUpdate(doc);
  const markdown = packMarkdown(doc);
  doc.destroy();
  const stub = docStub(env, id);
  const editKey = await stub.create(id, '', undefined, 'pack', state, !keyed);
  if (!editKey) return { status: 409, error: 'This id is taken.' };
  if (to) await registry(env).sendToAdmin({ id, title: titleOf(markdown), editKey, ownerKey: await stub.ownerKey(), at: Date.now() });
  const url = packUrl(origin, id);
  return { id, url, editUrl: `${url}#edit=${editKey}`, editKey, raw: `${origin}/${encodeURIComponent(id)}.md`, ...(to ? { sentTo: INBOX_NAME } : {}) };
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
    const r = await createPack(req, env, { ...(args as PackSpec), to: args.send_to_julian === true ? INBOX : undefined }, origin);
    if ('error' in r) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit) and url (to share).' };
  }
  const s = typeof args.pack === 'string' ? args.pack.trim() : '';
  const key = /#edit=([\w-]+)/.exec(s)?.[1] ?? null;
  const path = s.replace(/#.*$/, '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/(pack\/)?/, '').replace(/\.md$/, '').replace(/\/+$/, '');
  const id = path && !path.includes('/') ? normalizeId(path) : null;
  if (!id) throw new Error('Unknown packing list. Pass the id or the link.');
  const stub = docStub(env, id);
  if (name === 'get_pack') {
    const state = await stub.packState();
    if (!state) throw new Error('Packing list not found.');
    return { id, url: packUrl(origin, id), ...state };
  }
  const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : key;
  if (!editKey || !(await stub.checkKey(editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
  const r = await stub.packOps(JSON.stringify(args.ops ?? null));
  if (!r.ok) throw new Error(r.error);
  return { id, url: packUrl(origin, id), results: r.results };
}
