// JSON-API unter /api/… (Übersicht der Routen in index.ts).

import { randomToken, sha256b64url, signToken, timingSafeEqual, verifyTotp } from './crypto';
import { MAX_CHARS, SHARE_FOR, docKind } from './doc';
import { packUmzug } from './packliste';
import { accountStub, docStub, registry, type Env } from './env';
import { INBOX_TAG } from './agents';
import { clearSessionCookie, createAccountToken, currentUser, memoUser } from './auth';
import { TOKEN_ID, type AccountDoc } from './account';
import { canEdit, isAdmin, isAdminUser, isOwner, normalizeId, turnstileOk } from './access';
import { fail, ip, json, origin, readBytes, readJson, readText, sameOrigin } from './http';
import { fxRates } from './fx';
import { linkPreview } from './link-preview';
import { deleteAllMemoFiles, memosApi, queueAdminMemos } from './memos';
import { accountBoot } from './pages';
import { plansApi } from './plans';
import { packsApi } from './packs';
import { formsApi } from './forms';
import { createDoc } from './docs';
import { isProblem } from './create';
import { linkOrigin, urlOf } from './links';

const ADMIN_TTL = 12 * 3600;
const MAX_IMAGE = 6 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/avif': 'avif' };
const BAD_ID = 'Ungültige Adresse. Erlaubt: Buchstaben, Ziffern, - und _ (max. 80).';

const docUrl = (req: Request, id: string) => `${origin(req)}/${encodeURIComponent(id)}`;

export async function api(req: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // ohne "api"
  const method = req.method;

  if (parts[0] === 'unlock' && method === 'POST') return unlock(req, env);
  if (parts[0] === 'open' && method === 'POST') return openByCode(req, env);
  if (parts[0] === 'fx' && method === 'GET') {
    const rates = await fxRates();
    if (!rates) return fail(503, 'Keine Kurse.');
    return json({ rates }, 200, { 'cache-control': 'public, max-age=3600' });
  }
  if (parts[0] === 'me') return me(req, env, parts.slice(1), ctx);
  if (parts[0] === 'pack' && parts[1] === 'umzug' && !parts[2]) return packUmzug(req, env);
  if (parts[0] === 'admin') {
    if (!(await isAdmin(req, env))) return fail(401, 'Nicht freigeschaltet.');
    if (parts[1] === 'docs' && method === 'GET') return json(await registry(env).list(url.searchParams.get('q') || ''));
    if (parts[1] === 'memos' && method === 'POST') return queueAdminMemos(req, env);
    return fail(404, 'Unbekannt.');
  }
  if (parts[0] === 'docs') return docs(req, env, url, parts.slice(1));
  if (parts[0] === 'plans') return plansApi(req, env, parts.slice(1));
  if (parts[0] === 'packs') return packsApi(req, env, parts.slice(1), linkOrigin(req));
  if (parts[0] === 'forms') return formsApi(req, env, parts.slice(1), linkOrigin(req));
  return fail(404, 'Unbekannt.');
}

// ── Dokumente: /api/docs/… ──────────────────────────────────────────────────

async function docs(req: Request, env: Env, url: URL, parts: string[]): Promise<Response> {
  const method = req.method;

  // POST /api/docs – Agent legt ein Dokument an (Regeln in create.ts und docs.ts).
  if (!parts.length && method === 'POST') {
    const body = await readMarkdownBody(req);
    if (!body) return fail(413, 'Too long.');
    const r = await createDoc(req, env, origin(req), body);
    return isProblem(r) ? fail(r.status, r.error) : json(r, 201);
  }

  const id = parts[0] ? normalizeId(parts[0]) : null;
  if (!id) return fail(400, 'Invalid id.');
  const stub = docStub(env, id);
  const action = parts[1];

  if (!action && method === 'GET') {
    const info = await stub.info(true);
    if (info.movedTo) return Response.redirect(`${origin(req)}/api/docs/${encodeURIComponent(info.movedTo)}`, 301);
    if (!info.exists) return fail(404, 'Document not found.');
    if (info.trashed) {
      if (!(await isOwner(req, env, id))) return fail(410, 'Document was deleted.');
      const p = await stub.peek();
      return json({ id, title: p?.title || '', markdown: p?.markdown || '', trashed: info.trashed, url: docUrl(req, id) });
    }
    return json({ id, title: info.title, markdown: info.markdown, updated: info.updated, url: docUrl(req, id) });
  }

  if (!action && method === 'PUT') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Edit key is missing or wrong (header X-Edit-Key).');
    const body = await readMarkdownBody(req);
    if (!body || body.markdown.length > MAX_CHARS) return fail(413, 'Too long.');
    const { markdown } = body;
    const kind = (await stub.info()).kind;
    if (kind && kind !== 'md') return fail(409, kind === 'board' ? 'Boards cannot be replaced as Markdown.' : `This is not a Markdown document. Change it with PATCH /api/${kind}s/<id> (see /llms.txt).`);
    if (!(await stub.replace(markdown))) return fail(404, 'Document not found.');
    return json({ id, url: docUrl(req, id) });
  }

  if (!action && method === 'DELETE') {
    // Admin jederzeit; der Ersteller nur, was schon im Papierkorb liegt.
    if (!(await isAdmin(req, env))) {
      if (!(await stub.checkOwner(req.headers.get('x-owner-key')))) return fail(401, 'Nicht freigeschaltet.');
      if (!(await stub.info()).trashed) return fail(409, 'Erst in den Papierkorb legen.');
    }
    await stub.destroy();
    const user = await currentUser(req, env);
    if (user) await accountStub(env, user.sub).remove(id);
    return json({ ok: true });
  }

  if (action === 'create' && method === 'POST') {
    const [admin, user, body] = await Promise.all([isAdmin(req, env), currentUser(req, env), readJson<{ token: string; kind: string }>(req)]);
    if (user && !sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
    if (!admin) {
      const { success } = await env.CREATE_LIMIT.limit({ key: user ? `u:${user.sub}` : ip(req) });
      if (!success) return fail(429, 'Zu viele neue Dokumente. Bitte kurz warten.');
      // Angemeldet braucht es keinen Spam-Schutz.
      if (!user && !(await turnstileOk(env, body.token, ip(req)))) return fail(403, 'Spam-Schutz nicht bestanden. Bitte Seite neu laden.');
    }
    const kind = docKind(body.kind);
    const editKey = await stub.create(id, '', undefined, kind);
    if (!editKey) return fail(409, 'Dieses Dokument wurde gerade von jemand anderem angelegt.');
    const ownerKey = await stub.ownerKey();
    if (user) await accountStub(env, user.sub).upsert([{ id, editKey, ownerKey, opened: Date.now(), kind: kind === 'md' ? '' : kind }]);
    return json({ editKey, ownerKey }, 201);
  }

  if ((action === 'trash' || action === 'restore') && method === 'POST') {
    if (!(await isOwner(req, env, id))) return fail(401, 'Nur wer das Dokument angelegt hat, kann es löschen.');
    const user = await currentUser(req, env);
    if (action === 'trash') {
      const at = await stub.trash();
      if (!at) return fail(404, 'Dokument nicht gefunden.');
      if (user) await accountStub(env, user.sub).setTrashed(id, at);
      return json({ trashed: at });
    }
    if (!(await stub.restore())) return fail(404, 'Nicht im Papierkorb.');
    if (user) await accountStub(env, user.sub).setTrashed(id, 0);
    return json({ ok: true });
  }

  if (action === 'ws') {
    if (req.headers.get('upgrade') !== 'websocket') return fail(426, 'WebSocket erwartet.');
    const headers = new Headers({ Upgrade: 'websocket' });
    const key = url.searchParams.get('key');
    if (key) headers.set('X-Md-Key', key);
    return stub.fetch(new Request('https://doc/ws', { headers }));
  }

  if (action === 'images' && method === 'POST') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Keine Berechtigung.');
    const { success } = await env.UPLOAD_LIMIT.limit({ key: ip(req) });
    if (!success) return fail(429, 'Zu viele Bilder auf einmal. Bitte kurz warten.');
    const type = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = IMAGE_TYPES[type];
    if (!ext) return fail(415, 'Nur JPEG, PNG, WebP, GIF oder AVIF.');
    const data = await readBytes(req, MAX_IMAGE);
    if (!data) return fail(413, 'Bild zu groß (max. 6 MB).');
    if (!data.byteLength) return fail(400, 'Leeres Bild.');
    const prefix = await stub.reserveImage(data.byteLength);
    if (!prefix) return fail(507, 'Speicher für Bilder in diesem Dokument ist voll (25 MB).');
    const file = `${randomToken(9)}.${ext}`;
    try {
      await env.IMAGES.put(`${prefix}/${file}`, data, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } });
    } catch (err) {
      await stub.releaseImage(data.byteLength);
      throw err;
    }
    return json({ url: `/i/${encodeURIComponent(prefix)}/${file}` }, 201);
  }

  if (action === 'rename' && method === 'POST') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Keine Berechtigung.');
    const body = await readJson<{ to: string }>(req);
    const to = typeof body.to === 'string' ? normalizeId(body.to) : null;
    if (!to) return fail(400, BAD_ID);
    if (to === id) return json({ id });
    const data = await stub.moveData();
    if (!data) return fail(404, 'Dokument nicht gefunden.');
    let created: string | null = null;
    try {
      created = await docStub(env, to).create(to, '', data);
    } catch (err) {
      await stub.cancelMove();
      throw err;
    }
    if (!created) {
      await stub.cancelMove();
      return fail(409, 'Diese Adresse ist schon vergeben.');
    }
    await stub.moveTo(to);
    const user = await currentUser(req, env);
    if (user) await accountStub(env, user.sub).rename(id, to);
    return json({ id: to, url: docUrl(req, to) });
  }

  if (action === 'title' && method === 'GET') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Keine Berechtigung.');
    const { success } = await env.UPLOAD_LIMIT.limit({ key: ip(req) });
    if (!success) return fail(429, 'Zu viele Anfragen.');
    return json(await linkPreview(url.searchParams.get('url') || ''));
  }

  // Code zum Freischalten für andere: nur wer selbst bearbeiten darf.
  // Der Code gilt überall (md.veerka.mp/code), darum vergibt ihn die Registry.
  if (action === 'code' && method === 'POST') {
    if (!(await canEdit(req, env, id))) return fail(401, 'Keine Berechtigung.');
    const editKey = await stub.getEditKey();
    if (!editKey) return fail(404, 'Dokument nicht gefunden.');
    return json(await registry(env).shareCode(id, SHARE_FOR, await sha256b64url(editKey)));
  }

  if (action === 'pin' && method === 'POST') {
    if (!(await isAdmin(req, env))) return fail(401, 'Nicht freigeschaltet.');
    const body = await readJson<{ pinned: boolean }>(req);
    await stub.setPinned(!!body.pinned);
    return json({ ok: true });
  }

  return fail(404, 'Unbekannt.');
}

/** Höchstgröße für Markdown-Anfragen in Bytes (4 Bytes/Zeichen UTF-8 + JSON-Rahmen). */
const MAX_BODY_BYTES = MAX_CHARS * 4 + 4096;

async function readMarkdownBody(req: Request): Promise<{ markdown: string; id?: string; to?: string } | null> {
  const query = new URL(req.url).searchParams;
  const raw = await readText(req, MAX_BODY_BYTES);
  if (raw === null) return null;
  if ((req.headers.get('content-type') || '').includes('application/json')) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(raw); } catch { /* leer */ }
    const body = (parsed && typeof parsed === 'object' ? parsed : {}) as { markdown?: unknown; content?: unknown; id?: unknown; to?: unknown };
    return {
      markdown: String(body.markdown ?? body.content ?? ''),
      id: typeof body.id === 'string' ? body.id : undefined,
      to: typeof body.to === 'string' ? body.to.trim() || undefined : query.get('to') || undefined,
    };
  }
  return { markdown: raw, id: query.get('id') || undefined, to: query.get('to')?.trim() || undefined };
}

// ── Konto: /api/me/… ────────────────────────────────────────────────────────

async function me(req: Request, env: Env, parts: string[], ctx: ExecutionContext): Promise<Response> {
  // Memos akzeptieren neben dem Sitzungs-Cookie auch einen persönlichen
  // Bearer-Schlüssel (für Muse, MCP-Clients, Kurzbefehle …). Alles andere
  // unter /api/me (Konto löschen, Schlüssel verwalten, Dokumentliste) bleibt
  // dem Browser-Cookie vorbehalten.
  if (parts[0] === 'memos') {
    const auth = await memoUser(req, env);
    if (!auth) return fail(401, 'Nicht angemeldet.');
    if (auth.via === 'cookie' && !sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
    return memosApi(req, env, auth.user, parts.slice(1), ctx, auth.via);
  }

  const user = await currentUser(req, env);
  if (!user) return fail(401, 'Nicht angemeldet.');
  if (!sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
  const acc = accountStub(env, user.sub);

  if (!parts.length) {
    if (req.method === 'GET') {
      // Admin: was Agenten geschickt haben, kommt jetzt in die Liste.
      if (isAdminUser(user, env)) {
        const inbox = await registry(env).takeInbox();
        if (inbox.length) await acc.upsert(inbox.map(d => ({ id: d.id, title: d.title, editKey: d.editKey, ownerKey: d.ownerKey, opened: d.at, tags: [INBOX_TAG], kind: d.kind || '' })));
      }
      return json({ user: accountBoot(user, env).user, docs: await acc.list() });
    }
    if (req.method === 'DELETE') {
      await acc.destroy();
      await deleteAllMemoFiles(env, user.sub);
      return json({ ok: true }, 200, { 'set-cookie': clearSessionCookie(req) });
    }
  }
  if (parts[0] === 'tokens') {
    if (parts.length === 1 && req.method === 'GET') return json({ tokens: await acc.listTokens() });
    if (parts.length === 1 && req.method === 'POST') {
      if (!env.SESSION_SECRET) return fail(503, 'Auf dem Server fehlt SESSION_SECRET.');
      const b = await readJson<{ name?: unknown }>(req);
      const created = await createAccountToken(env, user, b.name);
      if (!created) return fail(507, 'Höchstens 20 Schlüssel pro Konto.');
      return json(created, 201);
    }
    const tid = parts[1] || '';
    if (parts.length === 2 && req.method === 'DELETE' && TOKEN_ID.test(tid)) {
      await acc.revokeToken(tid);
      return json({ ok: true });
    }
    return fail(404, 'Unbekannt.');
  }
  if (parts[0] !== 'docs') return fail(404, 'Unbekannt.');

  if (parts.length === 1 && req.method === 'POST') {
    const { items } = await readJson<{ items: Partial<AccountDoc>[] }>(req);
    if (!Array.isArray(items)) return fail(400, 'items fehlt.');
    const clean = items.map(it => ({ ...it, id: typeof it?.id === 'string' ? normalizeId(it.id) || '' : '' })).filter(it => it.id);
    return json({ docs: await acc.upsert(clean) });
  }

  const id = parts[1] ? normalizeId(parts[1]) : null;
  if (!id) return fail(400, 'Ungültige ID.');
  if (parts.length === 2 && req.method === 'DELETE') {
    await acc.remove(id);
    return json({ ok: true });
  }
  if (parts[2] === 'tags' && req.method === 'PUT') {
    const { tags } = await readJson<{ tags: string[] }>(req);
    const doc = await acc.setTags(id, tags);
    if (!doc) return fail(404, 'Nicht in deiner Liste.');
    return json(doc);
  }
  return fail(404, 'Unbekannt.');
}

// ── Freischalten mit Code ───────────────────────────────────────────────────

/**
 * POST /api/open { code }: Code aus „Teilen“ (6 Ziffern) → das Dokument dazu
 * samt Bearbeitungsschlüssel, egal wo man ihn eingibt. Eigene Bremse für
 * Fehlversuche, getrennt von der 2FA: Wer hier rät, sperrt nicht /admin.
 */
async function openByCode(req: Request, env: Env): Promise<Response> {
  const { code } = await readJson<{ code: string }>(req);
  const reg = registry(env);
  const who = ip(req);
  if (!(await reg.codeAllowed(who))) return fail(429, 'Zu viele Fehlversuche. Bitte in einer Stunde erneut probieren.');
  const shared = typeof code === 'string' ? await reg.lookupShareCode(code) : null;
  if (!shared) {
    await reg.recordCodeFail(who);
    return fail(401, 'Code stimmt nicht oder ist abgelaufen.');
  }
  return unlockDoc(req, env, shared.doc, false, shared.keyHash || undefined);
}

/**
 * POST /api/unlock { code, doc? }: 2FA-Code. Mit Dokument dessen Schlüssel
 * (auch zum Löschen), ohne Dokument ein Admin-Token für /admin. Ein Code aus
 * „Teilen“ gilt hier auch (unter der strengeren 2FA-Bremse) und öffnet sein
 * Dokument, nicht unbedingt das in `doc`; nur zum Bearbeiten, nicht zum Löschen.
 */
async function unlock(req: Request, env: Env): Promise<Response> {
  const body = await readJson<{ code: string; doc: string }>(req);
  const doc = typeof body.doc === 'string' ? body.doc : '';
  // Angemeldet mit dem Admin-Google-Konto: ein Dokument ohne Code freischalten.
  if (doc && !body.code && isAdminUser(await currentUser(req, env), env)) {
    if (!sameOrigin(req)) return fail(403, 'Fremde Herkunft.');
    return unlockDoc(req, env, doc, true);
  }
  const twoFa = !!env.TOTP_SECRET && !!env.SESSION_SECRET;
  if (!doc && !twoFa) return fail(503, '2FA ist auf dem Server nicht eingerichtet.');
  const reg = registry(env);
  const who = ip(req);
  if (!(await reg.unlockAllowed(who))) return fail(429, 'Zu viele Fehlversuche. Bitte in einer Stunde erneut probieren.');
  const shared = doc && typeof body.code === 'string' ? await reg.lookupShareCode(body.code) : null;
  if (shared) return unlockDoc(req, env, shared.doc, false, shared.keyHash || undefined);
  const match = twoFa ? await verifyTotp(env.TOTP_SECRET!, body.code) : null;
  if (!match) {
    await reg.recordFail(who);
    return fail(401, 'Code stimmt nicht.');
  }
  if (!(await reg.useCode(match.counter))) return fail(401, 'Dieser Code wurde schon benutzt. Bitte den nächsten abwarten.');

  if (doc) return unlockDoc(req, env, doc, true);
  const token = await signToken(env.SESSION_SECRET!, ADMIN_TTL);
  return json({ token, expiresIn: ADMIN_TTL });
}

/**
 * Bearbeitungsschlüssel eines Dokuments (nach geprüftem Code bzw. Admin), mit
 * `owner` auch der Besitzer-Schlüssel zum Löschen. Dazu ID, Art und Link,
 * damit der Browser hinspringen kann (der Code kann zu einem anderen
 * Dokument gehören als dem offenen).
 */
async function unlockDoc(req: Request, env: Env, raw: string, owner: boolean, expectedKeyHash?: string): Promise<Response> {
  let id = normalizeId(raw);
  if (!id) return fail(400, 'Ungültige ID.');
  let info = await docStub(env, id).info();
  if (info.movedTo) { id = info.movedTo; info = await docStub(env, id).info(); }
  const stub = docStub(env, id);
  const editKey = await stub.getEditKey();
  if (!editKey) return fail(404, 'Dokument nicht gefunden.');
  if (expectedKeyHash && !timingSafeEqual(await sha256b64url(editKey), expectedKeyHash)) {
    return fail(401, 'Code stimmt nicht oder ist abgelaufen.');
  }
  // Wer mit 2FA freischalten darf, darf das Dokument auch löschen (gilt so auch für alte Dokumente).
  const ownerKey = owner ? await stub.ensureOwnerKey() : null;
  const kind = info.kind || 'md';
  const user = await currentUser(req, env);
  if (user) await accountStub(env, user.sub).upsert([{ id, editKey, ownerKey, opened: Date.now(), title: info.title, kind: kind === 'md' ? '' : kind }]);
  return json({ id, kind, title: info.title, url: urlOf(linkOrigin(req), id, kind), editKey, ownerKey });
}
