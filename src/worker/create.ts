// Anlegen für Agenten (API und MCP), für alle Arten gleich:
//
//  - Mit API-Schlüssel (Bearer) ohne Grenzen und mit Wunsch-Adresse.
//  - Ohne Schlüssel nur zufällige Adressen und ein Tageskontingent pro IP.
//  - "to": "julian" legt das Dokument zusätzlich in Julians Liste.
//
// Antworten und Fehler auf Englisch, weil fremde Agenten sie lesen.

import { randomId } from './crypto';
import { isAdmin, normalizeId } from './access';
import { docStub, registry, type Env } from './env';
import { AGENT_PER_IP } from './registry';
import { INBOX, INBOX_NAME } from './agents';
import { ip } from './http';
import { urlOf } from './links';
import { titleOf } from '../shared/title';
import type { DocKind } from './doc';

export type Created = { id: string; kind: DocKind; url: string; editUrl: string; editKey: string; raw: string; sentTo?: string };
export type Problem = { error: string; status: number };

export const isProblem = (r: unknown): r is Problem => !!r && typeof r === 'object' && 'error' in r;

/** Was ein Anlegen braucht: Inhalt als Text (Markdown) oder Yjs-Stand samt Markdown-Schnappschuss. */
export interface Content { markdown: string; state?: Uint8Array }

/**
 * Prüft Schlüssel, Empfänger und Kontingent und legt dann an. `build` läuft
 * vor dem Kontingent: Was ungültig ist, verbraucht keinen Platz. Es erfährt,
 * ob ein API-Schlüssel dabei war (ohne gelten kürzere Texte).
 */
export async function createForAgent(
  req: Request,
  env: Env,
  origin: string,
  kind: DocKind,
  wish: { id?: unknown; to?: unknown },
  build: (keyed: boolean) => Content | Problem,
): Promise<Created | Problem> {
  const keyed = await isAdmin(req, env);
  if (!keyed && req.headers.get('authorization')) return { status: 401, error: 'API key is wrong. Leave out the Authorization header to create without a key.' };
  const to = typeof wish.to === 'string' ? wish.to.trim().toLowerCase() : '';
  if (to && to !== INBOX) return { status: 400, error: `Unknown recipient "${wish.to}". The only recipient is "${INBOX}".` };
  const wanted = typeof wish.id === 'string' && wish.id.trim() ? wish.id : '';
  if (wanted && !keyed) return { status: 403, error: 'A custom id needs an API key. Leave out "id" to get a random address.' };
  const id = wanted ? normalizeId(wanted) : randomId();
  if (!id) return { status: 400, error: 'Invalid id. Allowed: letters, digits, - and _ (at most 80).' };

  const content = build(keyed);
  if (isProblem(content)) return content;
  if (!keyed) {
    const { success } = await env.CREATE_LIMIT.limit({ key: `agent:${ip(req)}` });
    if (!success || !(await registry(env).agentCreate(ip(req)))) return { status: 429, error: `Daily limit reached (${AGENT_PER_IP} per day). Try again tomorrow.` };
  }

  const stub = docStub(env, id);
  const editKey = await stub.create(id, content.state ? '' : content.markdown, undefined, kind, content.state, !keyed);
  if (!editKey) return { status: 409, error: 'This id is taken.' };
  if (to) await registry(env).sendToAdmin({ id, title: titleOf(content.markdown), editKey, ownerKey: await stub.ownerKey(), at: Date.now(), kind: kind === 'md' ? '' : kind });
  const url = urlOf(origin, id, kind);
  return { id, kind, url, editUrl: `${url}#edit=${editKey}`, editKey, raw: `${origin}/${encodeURIComponent(id)}.md`, ...(to ? { sentTo: INBOX_NAME } : {}) };
}
