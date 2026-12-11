// Memos: private Kurznotizen eines Kontos (/memos, /api/me/memos/…, /m/<datei>)
// sowie MCP-Werkzeuge (list_memos, create_memo, edit_memo, delete_memo).
//
// Memos sind pro Konto privat: Zugriff nur über das eigene Sitzungs-Cookie
// oder einen persönlichen Konto-Schlüssel (Authorization: Bearer mdt_…),
// niemals über Admin, den globalen API-Schlüssel oder die Übersicht.
// Inhalte und Koordinaten stehen nie in Adressen (die landen in den Logs).

import { render } from '../shared/render';
import { toFunk } from '../shared/funk';
import { tagsOf } from '../shared/tags';
import { titleOf } from '../shared/title';
import { randomId, randomToken } from './crypto';
import { bearerUser, currentUser, memoUser, type User } from './auth';
import { FILE_NAME, MAX_FILE, MAX_MEMO, MEMO_ID, type Memo } from './account';
import { accountStub, docStub, registry, type Env } from './env';
import { ratesFor } from './fx';
import { fail, json, notFound, readJson } from './http';
import { serveFile } from './files';
import { accountBoot, MEMOS_APP, page, type MemoOut } from './pages';

type AccountStub = ReturnType<typeof accountStub>;

const memoOut = (m: Memo): MemoOut => ({ ...m, html: render(m.text).html });

/** Zeilenenden vereinheitlichen, Leerzeilen vorn und Leerraum hinten weg. */
const cleanText = (t: unknown) => (typeof t === 'string' ? t.replace(/\r\n?/g, '\n').replace(/^(\s*\n)+|\s+$/g, '') : '');

// ── Anhänge in R2 ───────────────────────────────────────────────────────────

/** R2-Schlüssel eines Memo-Anhangs: pro Konto ein eigener Ordner. */
const memoFileKey = (env: Env, sub: string, name: string) => `memos/${env.ACCOUNT.idFromName(`g:${sub}`).toString()}/${name}`;

export async function deleteMemoFiles(env: Env, sub: string, names: string[]) {
  if (names.length) await env.IMAGES.delete(names.map(n => memoFileKey(env, sub, n)));
}

/** Alle Anhänge eines Kontos (beim Löschen des Kontos). */
export async function deleteAllMemoFiles(env: Env, sub: string) {
  const prefix = memoFileKey(env, sub, '');
  let cursor: string | undefined;
  do {
    const list = await env.IMAGES.list({ prefix, cursor });
    if (list.objects.length) await env.IMAGES.delete(list.objects.map(o => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
}

const EXT_OF_TYPE: Record<string, string> = {
  'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/avif': 'avif', 'image/heic': 'heic',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'application/pdf': 'pdf', 'text/plain': 'txt',
};

/** Dateiendung aus dem Namen, sonst aus dem Typ. */
function extOf(name: string, type: string): string {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase();
  return fromName || EXT_OF_TYPE[type] || 'bin';
}

/** GET /m/<datei>: Anhang ausliefern, nur an das eigene Konto (Cookie oder persönlicher Schlüssel). */
export async function memoFile(req: Request, env: Env, name: string): Promise<Response> {
  if (!FILE_NAME.test(name)) return notFound();
  const auth = await memoUser(req, env);
  if (!auth) return notFound();
  return (await serveFile(req, env.IMAGES, memoFileKey(env, auth.user.sub, name), name, 'private, max-age=31536000, immutable')) ?? notFound();
}

// ── Seite ───────────────────────────────────────────────────────────────────

type SyncedMemo = Memo & { docTitle?: string };

/**
 * Verknüpfte Memos mit dem Stand ihres Dokuments abgleichen (das Dokument ist
 * die Quelle); der Text im Memo wird nachgezogen. Ist das Dokument weg oder im
 * Papierkorb, bleibt das Memo mit seiner letzten Kopie stehen und die
 * Verknüpfung fällt weg.
 */
async function syncLinkedMemos(env: Env, acc: AccountStub, list: Memo[]): Promise<SyncedMemo[]> {
  return Promise.all(list.map(async m => {
    if (!m.doc) return m;
    let doc = m.doc;
    let stub = docStub(env, doc);
    let info = await stub.info(true);
    if (info.movedTo) { doc = info.movedTo; stub = docStub(env, doc); info = await stub.info(true); }
    if (!info.exists || info.trashed) {
      await acc.setMemoDoc(m.id, null);
      return { ...m, doc: null };
    }
    const direct = await acc.get(doc);
    const entry = direct ?? (doc !== m.doc ? await acc.get(m.doc) : null);
    if (!(await stub.checkKey(entry?.editKey ?? null))) {
      await acc.setMemoDoc(m.id, null);
      return { ...m, doc: null };
    }
    if (doc !== m.doc) {
      if (!direct) await acc.rename(m.doc, doc);
      await acc.setMemoDoc(m.id, doc);
    }
    if (info.markdown !== m.text && info.markdown.trim()) await acc.syncMemoText(m.id, info.markdown, info.updated || Date.now());
    const text = info.markdown.trim() ? info.markdown : m.text;
    return { ...m, doc, text, docTitle: info.title || doc };
  }));
}

/** Memos samt gerendertem HTML. */
async function linkedMemos(env: Env, acc: AccountStub, list: Memo[]): Promise<MemoOut[]> {
  const synced = await syncLinkedMemos(env, acc, list);
  await ratesFor(synced.map(m => m.text));
  return synced.map(m => ({ ...m, html: render(m.text).html }));
}

/**
 * Textänderung eines Memos speichern; bei verknüpftem Dokument auch dort
 * hineinschreiben (das Dokument ist die Quelle).
 */
async function saveMemoEdit(env: Env, user: User, acc: AccountStub, id: string, text: string, ctx: ExecutionContext): Promise<SyncedMemo | null> {
  const { memo, orphans } = await acc.editMemo(id, text);
  ctx.waitUntil(deleteMemoFiles(env, user.sub, orphans));
  if (!memo) return null;
  if (!memo.doc) return memo;
  let doc = memo.doc;
  let stub = docStub(env, doc);
  const info = await stub.info();
  if (info.movedTo) { doc = info.movedTo; stub = docStub(env, doc); }
  const direct = await acc.get(doc);
  const entry = direct ?? (doc !== memo.doc ? await acc.get(memo.doc) : null);
  if (!(await stub.checkKey(entry?.editKey ?? null))) {
    await acc.setMemoDoc(id, null);
    return { ...memo, doc: null };
  }
  if (doc !== memo.doc) {
    if (!direct) await acc.rename(memo.doc, doc);
    await acc.setMemoDoc(id, doc);
  }
  if (!(await stub.replace(text))) {
    await acc.setMemoDoc(id, null);
    return { ...memo, doc: null };
  }
  const [out] = await syncLinkedMemos(env, acc, [{ ...memo, doc }]);
  return out;
}

/** Memos nach Suchbegriff und #tag filtern und seitenweise zurückgeben. */
function filterMemos<T extends Memo>(list: T[], opts: { q?: string; tag?: string; limit?: number; offset?: number }) {
  const q = (opts.q || '').trim().toLowerCase();
  const tag = (opts.tag || '').replace(/^#+/, '').trim().toLowerCase();
  const matched = list.filter(m => (!q || m.text.toLowerCase().includes(q)) && (!tag || tagsOf(m.text).some(t => t.toLowerCase() === tag)));
  const offset = Math.max(0, Math.floor(opts.offset || 0));
  const limit = opts.limit && opts.limit > 0 ? Math.min(200, Math.floor(opts.limit)) : matched.length;
  const items = matched.slice(offset, offset + limit);
  return { items, total: matched.length, hasMore: offset + items.length < matched.length };
}

/** GET /memos */
export async function memosPage(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const user = await currentUser(req, env);
  const common = { page: 'memos' as const, ...accountBoot(user, env) };
  if (!user) return page(req, 'Memos', '<main id="app"></main>', common, 200, MEMOS_APP);
  const acc = accountStub(env, user.sub);
  if (common.admin) {
    // Umzug: vom Admin per API vorbereitete Memos übernehmen.
    const reg = registry(env);
    const pending = await reg.pendingMemos();
    if (pending.length) await reg.doneMemos(await acc.addMemos(pending));
  }
  const memos = await linkedMemos(env, acc, await acc.memos());
  // Nie abgeschickte Anhänge wegräumen.
  ctx.waitUntil(acc.sweepFiles().then(names => deleteMemoFiles(env, user.sub, names)).catch(() => {}));
  return page(req, 'Memos', '<main id="app"></main>', { ...common, memos }, 200, MEMOS_APP);
}

/** POST /api/admin/memos: Memos fürs Admin-Konto vorbereiten (Umzug). */
export async function queueAdminMemos(req: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_EMAIL) return fail(503, 'ADMIN_EMAIL fehlt.');
  const body = await readJson<{ memos: { id?: string; text?: string; created?: number }[] }>(req);
  if (!Array.isArray(body.memos)) return fail(400, 'memos fehlt.');
  const items = body.memos
    .filter(m => typeof m?.text === 'string' && m.text.trim() && m.text.length <= MAX_MEMO && Number(m.created) > 0)
    .map(m => ({ id: typeof m.id === 'string' && MEMO_ID.test(m.id) ? m.id : randomToken(12), text: m.text!, created: Math.floor(Number(m.created)) }));
  return json({ queued: await registry(env).queueMemos(items) });
}

// ── API: /api/me/memos/… ────────────────────────────────────────────────────

export async function memosApi(req: Request, env: Env, user: User, parts: string[], ctx: ExecutionContext, via: 'bearer' | 'cookie' = 'cookie'): Promise<Response> {
  const acc = accountStub(env, user.sub);
  const method = req.method;

  if (!parts.length) {
    if (method === 'GET') {
      const sp = new URL(req.url).searchParams;
      const q = sp.get('q') || '';
      const tag = sp.get('tag') || '';
      const limit = sp.has('limit') ? Number(sp.get('limit')) : 0;
      const offset = sp.has('offset') ? Number(sp.get('offset')) : 0;
      const all = await syncLinkedMemos(env, acc, await acc.memos());
      if (q || tag || sp.has('limit') || sp.has('offset')) {
        const { items, total, hasMore } = filterMemos(all, { q, tag, limit: limit > 0 ? limit : undefined, offset });
        await ratesFor(items.map(m => m.text));
        return json({ memos: items.map(memoOut), total, hasMore });
      }
      await ratesFor(all.map(m => m.text));
      return json({ memos: all.map(memoOut) });
    }
    if (method === 'POST') {
      const b = await readJson<{ id?: unknown; text: string; created: number }>(req);
      const text = cleanText(b.text);
      const id = b.id === undefined || b.id === '' ? randomToken(12) : b.id;
      if (typeof id !== 'string' || !MEMO_ID.test(id)) return fail(400, 'Ungültige ID.');
      if (!text) return fail(400, 'Leeres Memo.');
      if (text.length > MAX_MEMO) return fail(413, 'Memo zu lang.');
      const m = await acc.addMemo(id, text, typeof b.created === 'number' ? b.created : undefined);
      if (!m) return fail(507, 'Zu viele Memos.');
      return json(memoOut(m), 201);
    }
  }

  if (parts.length === 1 && parts[0] === 'files' && method === 'POST') return uploadFile(req, env, user, acc);
  if (parts.length === 1 && parts[0] === 'geo' && method === 'POST') return geo(req, env, user);

  const id = parts[0];
  if (!MEMO_ID.test(id || '')) return fail(404, 'Unbekannt.');
  if (parts.length === 2 && method === 'POST') {
    if (parts[1] === 'funk') {
      if (via !== 'cookie') return fail(403, 'Nur im Browser möglich.');
      return funkMemo(env, user, acc, id);
    }
    if (parts[1] === 'doc') return memoToDoc(env, user, acc, id, ctx);
  }
  if (parts.length !== 1) return fail(404, 'Unbekannt.');

  if (method === 'GET') {
    const m = await acc.getMemo(id);
    if (!m) return fail(404, 'Memo nicht gefunden.');
    const [out] = await linkedMemos(env, acc, [m]);
    return json(out);
  }
  if (method === 'PUT') {
    const text = cleanText((await readJson<{ text: string }>(req)).text);
    if (!text) return fail(400, 'Leeres Memo.');
    if (text.length > MAX_MEMO) return fail(413, 'Memo zu lang.');
    const out = await saveMemoEdit(env, user, acc, id, text, ctx);
    if (!out) return fail(404, 'Memo nicht gefunden.');
    await ratesFor([out.text]);
    return json(memoOut(out));
  }
  if (method === 'DELETE') {
    ctx.waitUntil(deleteMemoFiles(env, user.sub, await acc.deleteMemo(id)));
    return json({ ok: true });
  }
  return fail(405, 'Methode nicht erlaubt.');
}

/**
 * Anhang hochladen: Rohdaten im Body, Originalname im Header X-File-Name
 * (nicht in der Adresse, die landet in den Logs).
 */
async function uploadFile(req: Request, env: Env, user: User, acc: AccountStub): Promise<Response> {
  const { success } = await env.UPLOAD_LIMIT.limit({ key: `u:${user.sub}` });
  if (!success) return fail(429, 'Zu viele Dateien auf einmal. Bitte kurz warten.');
  const size = Number(req.headers.get('content-length'));
  if (!Number.isInteger(size) || size <= 0 || !req.body) return fail(411, 'Größe fehlt.');
  if (size > MAX_FILE) return fail(413, 'Datei zu groß (max. 50 MB).');
  const rawType = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(rawType) ? rawType : 'application/octet-stream';
  let original = '';
  try { original = decodeURIComponent(req.headers.get('x-file-name') || '').slice(0, 200); } catch { /* ohne Namen */ }
  const name = `${randomToken(12)}.${extOf(original, type)}`;
  if (!(await acc.reserveFile(name, size, type))) return fail(507, 'Speicher für Anhänge ist voll.');
  try {
    await env.IMAGES.put(memoFileKey(env, user.sub, name), req.body, { httpMetadata: { contentType: type } });
  } catch (err) {
    await acc.releaseFile(name);
    throw err;
  }
  return json({ url: `/m/${name}`, name, size, type }, 201);
}

/**
 * Ortsname zu Koordinaten (OpenStreetMap). Nur Lage und Sprache gehen raus,
 * kein Konto. Koordinaten im Body, damit sie nicht in den Logs stehen.
 */
async function geo(req: Request, env: Env, user: User): Promise<Response> {
  const b = await readJson<{ lat: unknown; lon: unknown }>(req);
  const lat = Number(b.lat), lon = Number(b.lon);
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return fail(400, 'Ungültige Koordinaten.');
  const { success } = await env.UPLOAD_LIMIT.limit({ key: `u:${user.sub}` });
  if (!success) return json({ name: '' });
  return json({ name: await placeName(lat, lon) });
}

async function placeName(lat: number, lon: number): Promise<string> {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&accept-language=de&lat=${lat}&lon=${lon}`, {
      headers: { 'user-agent': 'md.veerka.mp-memos/1.0 (https://md.veerka.mp)' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return '';
    const d = await res.json<{ name?: string; display_name?: string; address?: Record<string, string> }>();
    const a = d.address || {};
    const road = a.road || a.pedestrian || a.footway || a.path || a.square || '';
    const street = [road, a.house_number].filter(Boolean).join(' ');
    const place = a.village || a.town || a.city || a.municipality || a.hamlet || a.suburb || '';
    const poi = d.name && d.name !== road ? d.name : '';
    const name = [poi, street, place].filter(Boolean).join(', ');
    return (name || (d.display_name || '').split(',').slice(0, 2).join(',')).slice(0, 120);
  } catch {
    return '';
  }
}

/**
 * Memo öffentlich auf funk.veerka.mp stellen: ersetzt die Nachricht, die
 * dort steht, und verschwindet dort nach 7 Tagen. Nur das Admin-Konto.
 * Text als schlichter Text (shared/funk.ts), Anhänge als Datenstrom.
 */
async function funkMemo(env: Env, user: User, acc: AccountStub, id: string): Promise<Response> {
  if (!accountBoot(user, env).admin) return fail(403, 'Nur für das Admin-Konto.');
  if (!env.FUNK) return fail(503, 'funk ist nicht verbunden.');
  const memo = await acc.getMemo(id);
  if (!memo) return fail(404, 'Memo nicht gefunden.');
  const draft = toFunk(memo.text);
  const files: { name: string; type: string; size: number; body: ReadableStream }[] = [];
  try {
    for (const f of draft.files.slice(0, 20)) {
      const obj = await env.IMAGES.get(memoFileKey(env, user.sub, f.file));
      if (!obj) continue;
      files.push({ name: f.name, type: obj.httpMetadata?.contentType || 'application/octet-stream', size: obj.size, body: obj.body });
    }
    if (!draft.text && !files.length) return fail(400, 'Nichts zu senden.');
    return json(await env.FUNK.publish({ text: draft.text, files }));
  } catch (err) {
    for (const f of files) void f.body.cancel().catch(() => {});
    console.error('funk', err);
    return fail(502, (err as Error)?.message || 'funk hat nicht angenommen.');
  }
}

/**
 * Aus einem Memo ein md-Dokument machen und beide verknüpfen. Das Dokument
 * bekommt eine zufällige Adresse (Memos sind privat, ein Dokument liest jeder
 * mit Link), landet samt Schlüsseln in der Dokumentliste des Kontos, und die
 * Anhänge werden zu Bildern des Dokuments kopiert (/m/… → /i/…). Danach ist
 * das Dokument die Quelle; das Memo zeigt dessen Inhalt.
 */
async function memoToDoc(env: Env, user: User, acc: AccountStub, id: string, ctx: ExecutionContext): Promise<Response> {
  const memo = await acc.getMemo(id);
  if (!memo) return fail(404, 'Memo nicht gefunden.');
  if (memo.doc) {
    let doc = memo.doc;
    let stub = docStub(env, doc);
    let info = await stub.info();
    if (info.movedTo) { doc = info.movedTo; stub = docStub(env, doc); info = await stub.info(); }
    const direct = await acc.get(doc);
    const entry = direct ?? (doc !== memo.doc ? await acc.get(memo.doc) : null);
    if (info.exists && !info.trashed && (await stub.checkKey(entry?.editKey ?? null))) {
      if (doc !== memo.doc) {
        if (!direct) await acc.rename(memo.doc, doc);
        await acc.setMemoDoc(id, doc);
      }
      return json({ doc, url: `/${encodeURIComponent(doc)}` });
    }
  }
  const { success } = await env.CREATE_LIMIT.limit({ key: `u:${user.sub}` });
  if (!success) return fail(429, 'Zu viele neue Dokumente. Bitte kurz warten.');

  let docId = '', stub: ReturnType<typeof docStub> | null = null, editKey: string | null = null;
  for (let i = 0; i < 5 && !editKey; i++) {
    docId = randomId();
    stub = docStub(env, docId);
    editKey = await stub.create(docId, memo.text);
  }
  if (!stub || !editKey) return fail(500, 'Dokument konnte nicht angelegt werden.');

  // Anhänge mitnehmen: im Dokument müssen sie für alle mit Link lesbar sein.
  let text = memo.text;
  const files = [...new Set([...memo.text.matchAll(/\/m\/([\w-]{6,40}\.[a-z0-9]{1,8})/g)].map(m => m[1]))];
  for (const file of files) {
    const obj = await env.IMAGES.get(memoFileKey(env, user.sub, file));
    if (!obj) continue;
    const prefix = await stub.reserveImage(obj.size);
    if (!prefix) {
      void obj.body.cancel().catch(() => {});
      break; // Bilderspeicher des Dokuments voll: Rest bleibt verlinkt (dann nur für dich sichtbar)
    }
    try {
      await env.IMAGES.put(`${prefix}/${file}`, obj.body, { httpMetadata: obj.httpMetadata });
    } catch (err) {
      void obj.body.cancel().catch(() => {});
      await stub.releaseImage(obj.size);
      throw err;
    }
    text = text.split(`/m/${file}`).join(`/i/${encodeURIComponent(prefix)}/${file}`);
  }
  if (text !== memo.text) await stub.replace(text);

  const ownerKey = await stub.ownerKey();
  await acc.upsert([{ id: docId, editKey, ownerKey, opened: Date.now(), title: titleOf(text) }]);
  await acc.setMemoDoc(id, docId);
  // Memo-Text auf den Stand des Dokuments; nicht mehr gebrauchte Memo-Anhänge weg.
  const { orphans } = await acc.editMemo(id, text);
  ctx.waitUntil(deleteMemoFiles(env, user.sub, orphans));
  return json({ doc: docId, url: `/${encodeURIComponent(docId)}`, editKey, ownerKey }, 201);
}

// ── MCP ─────────────────────────────────────────────────────────────────────

const AUTH_HINT = (origin: string) =>
  `Personal account token required. Sign in at ${origin}/memos, open the account menu → "API-Schlüssel", create a token, and send it as "Authorization: Bearer <token>".`;

const mcpMemo = (m: SyncedMemo, origin: string) => ({
  id: m.id,
  text: m.text,
  tags: tagsOf(m.text),
  created: new Date(m.created).toISOString(),
  updated: new Date(m.updated).toISOString(),
  ...(m.doc ? { doc: m.doc, docUrl: `${origin}/${encodeURIComponent(m.doc)}` } : {}),
});

/** Gezielte Änderungen an einem Memo-Text (alles oder nichts, wie Doc.editText). */
function applyMemoEdits(current: string, edits: unknown[]): string {
  if (!edits.length) throw new Error('No edits.');
  let s = current;
  for (const [i, e] of edits.entries()) {
    const edit = (e && typeof e === 'object' ? e : {}) as { find?: unknown; replace?: unknown; append?: unknown };
    if (typeof edit.append === 'string') {
      const sep = !s || s.endsWith('\n') || edit.append.startsWith('\n') ? '' : '\n';
      s += sep + edit.append;
      continue;
    }
    if (typeof edit.find !== 'string' || !edit.find || typeof edit.replace !== 'string') {
      throw new Error(`Edit ${i + 1}: needs "find" and "replace" (or "append").`);
    }
    const at = s.indexOf(edit.find);
    if (at < 0) throw new Error(`Edit ${i + 1}: "find" text not found. Read the memo again (list_memos).`);
    if (s.indexOf(edit.find, at + 1) >= 0) throw new Error(`Edit ${i + 1}: "find" text occurs more than once. Include more surrounding text.`);
    s = s.slice(0, at) + edit.replace + s.slice(at + edit.find.length);
  }
  return cleanText(s);
}

export const MEMO_TOOLS = [
  {
    name: 'list_memos',
    description: 'List or search private memos in the signed-in account (newest first). Requires a personal account token (Authorization: Bearer mdt_…), created in the account menu on md.veerka.mp/memos.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text search' },
        tag: { type: 'string', description: 'Filter by #tag (with or without leading #)' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max memos to return (default 50)' },
        offset: { type: 'integer', minimum: 0, description: 'Skip the first N matching memos' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_memo',
    description: 'Create a new private memo in the signed-in account. Supports Markdown, task lists (- [ ]), inline #tags, and calculations ending in "=". Requires a personal account token (Authorization: Bearer mdt_…).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Memo text (Markdown, optional #tags, - [ ] tasks)' },
      },
      required: ['text'],
    },
  },
  {
    name: 'edit_memo',
    description: 'Edit a private memo by id. Either replace the full text with `text`, or send `edits` applied in order (all or nothing): {"find": "exact text", "replace": "new text"} (must occur once) or {"append": "text"} (added on a new line at the end). Useful for ticking off tasks (- [ ] → - [x]). Requires a personal account token.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memo id (from list_memos or create_memo)' },
        text: { type: 'string', description: 'New full text (replaces everything)' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { find: { type: 'string' }, replace: { type: 'string' }, append: { type: 'string' } },
          },
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_memo',
    description: 'Permanently delete a private memo by id (and any attachments only used by it). If the memo was linked to a shared document, the document itself is kept. Requires a personal account token.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memo id to delete' },
      },
      required: ['id'],
    },
    annotations: { destructiveHint: true },
  },
];

export async function callMemoTool(req: Request, env: Env, origin: string, name: string, args: Record<string, unknown>, ctx: ExecutionContext): Promise<Record<string, unknown>> {
  const user = await bearerUser(req, env);
  if (!user) throw new Error(AUTH_HINT(origin));
  const acc = accountStub(env, user.sub);

  if (name === 'list_memos') {
    const all = await syncLinkedMemos(env, acc, await acc.memos());
    const tagCount = new Map<string, number>();
    for (const m of all) for (const t of tagsOf(m.text)) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    const allTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'de')).map(([t]) => t);
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(200, Math.floor(args.limit)) : 50;
    const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.floor(args.offset) : 0;
    const { items, total, hasMore } = filterMemos(all, {
      q: typeof args.query === 'string' ? args.query : '',
      tag: typeof args.tag === 'string' ? args.tag : '',
      limit,
      offset,
    });
    return { memos: items.map(m => mcpMemo(m, origin)), total, hasMore, allTags };
  }

  if (name === 'create_memo') {
    const text = cleanText(args.text);
    if (!text) throw new Error('Empty memo.');
    if (text.length > MAX_MEMO) throw new Error(`Memo too long (max ${MAX_MEMO} characters).`);
    const m = await acc.addMemo(randomToken(12), text);
    if (!m) throw new Error('Too many memos in this account.');
    return { ...mcpMemo(m, origin), url: `${origin}/memos` };
  }

  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!MEMO_ID.test(id)) throw new Error('Invalid memo id.');

  if (name === 'edit_memo') {
    const hasText = typeof args.text === 'string';
    const hasEdits = Array.isArray(args.edits);
    if (hasText === hasEdits) throw new Error('Send either "text" (whole text) or "edits".');
    const existing = await acc.getMemo(id);
    if (!existing) throw new Error('Memo not found.');
    const [synced] = await syncLinkedMemos(env, acc, [existing]);
    const next = hasText ? cleanText(args.text) : applyMemoEdits(synced.text, args.edits as unknown[]);
    if (!next) throw new Error('Empty memo.');
    if (next.length > MAX_MEMO) throw new Error(`Memo too long (max ${MAX_MEMO} characters).`);
    const out = await saveMemoEdit(env, user, acc, id, next, ctx);
    if (!out) throw new Error('Memo not found.');
    return mcpMemo(out, origin);
  }

  if (name === 'delete_memo') {
    const existing = await acc.getMemo(id);
    if (!existing) throw new Error('Memo not found.');
    ctx.waitUntil(deleteMemoFiles(env, user.sub, await acc.deleteMemo(id)));
    return { ok: true, id };
  }

  throw new Error(`Unknown tool "${name}".`);
}
