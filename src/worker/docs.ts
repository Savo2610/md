// Markdown-Dokumente für Agenten: anlegen (POST /api/docs, MCP create_doc),
// lesen (MCP get_doc, für jede Art) und ändern (MCP edit_doc).
// Die übrigen Routen unter /api/docs stehen in api.ts.

import { MAX_CHARS } from './doc';
import { canEditWith } from './access';
import { docStub, type Env } from './env';
import { INBOX, INBOX_NAME } from './agents';
import { createForAgent, isProblem, type Created, type Problem } from './create';
import { parseRef, urlOf } from './links';
import { MAX_AGENT_CHARS } from './registry';

/** Anlegen für Agenten (Kontingent, Schlüssel und Empfänger: create.ts). */
export function createDoc(req: Request, env: Env, origin: string, body: { markdown: string; id?: unknown; to?: unknown }): Promise<Created | Problem> {
  return createForAgent(req, env, origin, 'md', body, keyed => {
    const { markdown } = body;
    if (!keyed && !markdown.trim()) return { status: 400, error: 'Empty document. Send the Markdown as the request body.' };
    if (!keyed && markdown.length > MAX_AGENT_CHARS) return { status: 413, error: `Too long: at most ${MAX_AGENT_CHARS} characters without an API key.` };
    if (markdown.length > MAX_CHARS) return { status: 413, error: 'Too long.' };
    return { markdown };
  });
}

// ── MCP ─────────────────────────────────────────────────────────────────────

const REF = { type: 'string', description: 'Id, link or edit link (any md.veerka.mp, plan.veerka.mp or forms.veerka.mp link)' };

export const DOC_TOOLS = [
  {
    name: 'create_doc',
    description: 'Publish a Markdown document with a shareable link. Anyone with `url` can read it; give the user `editUrl`: it opens the document for editing and puts it in their list. Supports GitHub Flavored Markdown, callouts (:::info … :::), math ($…$), Mermaid, [toc], and lines ending in "=" that calculate (e.g. "3 * 12,50 € =").',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'The whole document. The first heading becomes the title.' },
        send_to_julian: { type: 'boolean', description: `Also put the document into ${INBOX_NAME}'s list (he runs this service). Only if your user agreed.` },
      },
      required: ['markdown'],
    },
  },
  {
    name: 'get_doc',
    description: 'Read anything on md.veerka.mp as Markdown: documents, boards, packing lists, shift plans and forms. Returns `kind` (md, board, pack, plan, form). For plans, packing lists and forms, use get_plan, get_pack or get_form to get the ids needed for editing.',
    inputSchema: { type: 'object', properties: { doc: REF }, required: ['doc'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'edit_doc',
    description: 'Change a Markdown document. Needs the edit key (from create_doc, or the part after #edit= of the edit link; passing the full edit link as "doc" works too). Either replace the whole text with `markdown`, or send `edits`, applied in order, all or nothing: {"find": "exact text", "replace": "new text"} (find must occur exactly once, so include enough context) or {"append": "text"} (added at the end as a new paragraph). Prefer `edits` for small changes: other people editing at the same time keep their changes. People who have the document open see changes live.',
    inputSchema: {
      type: 'object',
      properties: {
        doc: REF,
        edit_key: { type: 'string' },
        markdown: { type: 'string', description: 'New full text (replaces everything)' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { find: { type: 'string' }, replace: { type: 'string' }, append: { type: 'string' } },
          },
        },
      },
      required: ['doc'],
    },
  },
];

export async function callDocTool(req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'create_doc') {
    const markdown = typeof args.markdown === 'string' ? args.markdown : '';
    const r = await createDoc(req, env, origin, { markdown, id: args.id, to: args.send_to_julian === true ? INBOX : undefined });
    if (isProblem(r)) throw new Error(r.error);
    return { ...r, reply: 'Give the user editUrl (to edit) and url (to share for reading).' };
  }

  const ref = parseRef(args.doc);
  if (!ref.id) throw new Error('Unknown document. Pass the id or the link.');
  let id = ref.id;
  let info = await docStub(env, id).info(true);
  // Umbenannt: einmal der neuen Adresse folgen.
  if (info.movedTo) { id = info.movedTo; info = await docStub(env, id).info(true); }
  if (!info.exists) throw new Error('Not found.');
  if (info.trashed) throw new Error('This was deleted.');
  const kind = info.kind || 'md';
  const url = urlOf(origin, id, kind);

  if (name === 'get_doc') {
    const more = { plan: 'get_plan', pack: 'get_pack', form: 'get_form' }[kind as string];
    return { id, kind, title: info.title, url, updated: info.updated, markdown: info.markdown, ...(more ? { hint: `Use ${more} for ids and details.` } : {}) };
  }

  if (name !== 'edit_doc') throw new Error(`Unknown tool "${name}".`);
  const stub = docStub(env, id);
  const editKey = typeof args.edit_key === 'string' && args.edit_key ? args.edit_key : ref.key;
  if (!(await canEditWith(req, env, id, editKey))) throw new Error('Edit key missing or wrong. It is in the edit link after #edit=.');
  if (kind === 'board') throw new Error('Boards can only be edited in the browser.');
  if (kind !== 'md') throw new Error(`This is not a Markdown document. Use edit_${kind}.`);
  const hasText = typeof args.markdown === 'string';
  const hasEdits = Array.isArray(args.edits);
  if (hasText === hasEdits) throw new Error('Send either "markdown" (whole text) or "edits".');
  if (hasText) {
    const markdown = args.markdown as string;
    if (markdown.length > MAX_CHARS) throw new Error('Too long.');
    if (!(await stub.replace(markdown))) throw new Error('Not found.');
    return { id, url, chars: markdown.length };
  }
  const r = await stub.editText(JSON.stringify(args.edits));
  if (!r.ok) throw new Error(r.error);
  return { id, url, chars: r.markdown?.length ?? 0 };
}
