// Prüft die API gegen einen laufenden Server (lokal: npm run dev).
//   node tools/test-api.mjs [http://localhost:8790]
// Liest API_KEY und TOTP_SECRET aus .dev.vars.
//
// Gegen die Live-Seite (ohne 2FA-Teil, API-Schlüssel aus ~/.config/md/api-key):
//   MD_API_KEY=$(cat ~/.config/md/api-key) node tools/test-api.mjs https://md.veerka.mp

import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as sync from 'y-protocols/sync';

const BASE = process.argv[2] || 'http://localhost:8790';
const vars = Object.fromEntries(readFileSync('.dev.vars', 'utf8').split('\n').filter(l => /^\w+=/.test(l)).map(l => l.split(/=(.*)/s).slice(0, 2)));
const LIVE = !!process.env.MD_API_KEY;
const API = { authorization: `Bearer ${process.env.MD_API_KEY || vars.API_KEY}` };

let failed = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✓' : '✗'} ${msg}`); if (!cond) failed++; };

function totp(secret, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const out = [];
  for (const ch of secret.toUpperCase().replace(/[=\s-]/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const counter = Math.floor(Date.now() / 30000) + offset;
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const sig = createHmac('sha1', Buffer.from(out)).update(msg).digest();
  const o = sig[sig.length - 1] & 15;
  return String((sig.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

const j = r => r.json();

// ── Agenten-API ─────────────────────────────────────────────────────────────
const id = `api-test-${Date.now().toString(36)}`;
let r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({ id, markdown: '# Von der API\n\nHallo.' }) });
let d = await j(r);
ok(r.status === 201 && d.url.endsWith(id) && d.editUrl.includes('#edit='), 'POST /api/docs legt Dokument an');
const editKey = d.editUrl.split('#edit=')[1];

// Ohne Schlüssel (fremde Agenten): zufällige Adresse, Bearbeiten mit X-Edit-Key.
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'text/markdown' }, body: '# Fremder Agent\n\nHallo.' });
d = await j(r);
ok(r.status === 201 && /^[a-z0-9]+$/.test(d.id) && d.editKey && d.editUrl.endsWith(`#edit=${d.editKey}`), 'POST /api/docs ohne Schlüssel legt Dokument an');
const anon = d;
r = await fetch(`${BASE}/api/docs/${anon.id}`, { method: 'PUT', headers: { 'x-edit-key': anon.editKey, 'content-type': 'text/markdown' }, body: '# Fremder Agent\n\nNeu.' });
ok(r.ok && (await (await fetch(`${BASE}/${anon.id}.md`)).text()).endsWith('Neu.'), 'PUT mit X-Edit-Key aus der Antwort');
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: `${id}-x`, markdown: 'x' }) });
ok(r.status === 403, 'Ohne Schlüssel keine eigene Adresse → 403');
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'text/markdown' }, body: '  ' });
ok(r.status === 400, 'Ohne Schlüssel leer → 400');
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'text/markdown' }, body: 'x'.repeat(200_001) });
ok(r.status === 413, 'Ohne Schlüssel zu lang → 413');
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { authorization: 'Bearer falsch', 'content-type': 'application/json' }, body: '{"markdown":"x"}' });
ok(r.status === 401, 'Falscher Schlüssel → 401');

// Anleitung für Agenten
r = await fetch(`${BASE}/llms.txt`);
ok(r.headers.get('content-type').startsWith('text/markdown') && (await r.text()).includes('/api/docs'), 'GET /llms.txt');
r = await fetch(`${BASE}/`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)', accept: 'text/html' } });
ok(r.status === 200 && (await r.text()).startsWith('# md.veerka.mp'), '/ für Agenten: Anleitung');
r = await fetch(`${BASE}/`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15', accept: 'text/html', 'sec-fetch-mode': 'navigate' } });
ok(r.status === 302, '/ im Browser: neues Dokument');
const HTML = { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15' };
r = await fetch(`${BASE}/leer-${Date.now()}`, { headers: HTML });
ok((await r.text()).includes('class="for-agents"'), 'Neues Dokument: Hinweis für Browser-Agenten');
r = await fetch(`${BASE}/${id}`, { headers: HTML });
ok(!(await r.text()).includes('for-agents'), 'Bestehendes Dokument: kein Hinweis');

r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({ id, markdown: 'x' }) });
ok(r.status === 409, 'Gleiche ID nochmal → 409');

r = await fetch(`${BASE}/${id}.md`);
ok(r.headers.get('content-type').startsWith('text/markdown') && (await r.text()).startsWith('# Von der API'), 'GET /<id>.md liefert Markdown');

r = await fetch(`${BASE}/${id}`, { headers: { accept: 'text/markdown' } });
ok((await r.text()).startsWith('# Von der API'), 'Accept: text/markdown liefert Markdown');

r = await fetch(`${BASE}/${id}`);
let html = await r.text();
ok(html.includes('<h1 id="von-der-api"') && html.includes('<title>Von der API</title>'), 'HTML-Ansicht ist serverseitig gerendert');
ok(r.headers.get('x-robots-tag')?.includes('noindex'), 'noindex gesetzt');
ok(/frame-ancestors 'none'/.test(r.headers.get('content-security-policy') || ''), 'Seite lässt sich nicht einbetten');

r = await fetch(`${BASE}/api/docs/${id}`, { method: 'PUT', headers: { 'x-edit-key': editKey, 'content-type': 'text/markdown' }, body: '# Neu\n\n<script>alert(1)</script>' });
ok(r.ok, 'PUT mit Bearbeitungsschlüssel');
r = await fetch(`${BASE}/${id}`);
html = await r.text();
ok(html.includes('&lt;script&gt;') && !html.includes('<script>alert'), 'Rohes HTML wird escaped');

r = await fetch(`${BASE}/api/docs/${id}`, { method: 'PUT', headers: { 'x-edit-key': 'falsch', 'content-type': 'text/markdown' }, body: 'hack' });
ok(r.status === 401, 'PUT mit falschem Schlüssel → 401');

// ── WebSocket: ohne Schlüssel nur lesen ─────────────────────────────────────
async function wsSession(key, change) {
  const url = `${BASE.replace('http', 'ws')}/api/docs/${id}/ws${key ? `?key=${key}` : ''}`;
  const ws = new WebSocket(url); ws.binaryType = 'arraybuffer';
  const doc = new Y.Doc();
  let hello;
  await new Promise((resolve, reject) => {
    ws.onerror = reject;
    ws.onmessage = ev => {
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      const type = decoding.readVarUint(dec);
      if (type === 9) hello ??= JSON.parse(decoding.readVarString(dec));
      if (type === 0) {
        const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0);
        const sub = sync.readSyncMessage(dec, enc, doc, 'remote');
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (sub === 1) resolve();
      }
    };
    ws.onopen = () => { const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); sync.writeSyncStep1(enc, doc); ws.send(encoding.toUint8Array(enc)); };
  });
  if (change) {
    doc.on('update', (u, origin) => {
      if (origin === 'remote') return;
      const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); sync.writeUpdate(enc, u); ws.send(encoding.toUint8Array(enc));
    });
    doc.getText('md').insert(0, change);
    await new Promise(r => setTimeout(r, 300));
  }
  const text = doc.getText('md').toString();
  ws.close();
  return { text, hello };
}

let s = await wsSession(null, 'EINDRINGLING ');
ok(s.hello?.edit === false && s.text.includes('# Neu'), 'WebSocket ohne Schlüssel: nur lesen');
r = await fetch(`${BASE}/${id}.md`);
ok(!(await r.text()).includes('EINDRINGLING'), 'Änderung ohne Schlüssel wird verworfen');

s = await wsSession(editKey, 'Hallo ');
ok(s.hello?.edit === true, 'WebSocket mit Schlüssel: bearbeiten');
r = await fetch(`${BASE}/${id}.md`);
ok((await r.text()).startsWith('Hallo # Neu'), 'Änderung mit Schlüssel kommt an');

// Kaputte Nachricht: Verbindung zu, Dokument läuft weiter.
{
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/api/docs/${id}/ws?key=${editKey}`);
  const code = await new Promise(resolve => {
    ws.onopen = () => ws.send(new Uint8Array([0, 2, 200, 255, 255, 255, 255, 15]));
    ws.onclose = ev => resolve(ev.code);
    setTimeout(() => resolve(0), 3000);
  });
  r = await fetch(`${BASE}/${id}.md`);
  ok(code === 1007 && (await r.text()).startsWith('Hallo # Neu'), 'Kaputte WebSocket-Nachricht schließt nur die Verbindung');
}

// ── 2FA ─────────────────────────────────────────────────────────────────────
if (LIVE) console.log('– 2FA-Teil übersprungen (Live)');
r = LIVE ? { status: 401 } : await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"code":"000000"}' });
ok(r.status === 401 || r.status === 429, 'Falscher Code → abgelehnt');

// Jeder Code gilt nur einmal: zwei verschiedene Zeitfenster benutzen.
const codes = [-1, 0, 1].map(off => totp(vars.TOTP_SECRET, off));
async function unlockWith(doc) {
  while (codes.length) {
    const res = await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: codes.shift(), doc }) });
    if (res.ok) return res.json();
  }
  return {};
}
d = LIVE ? { editKey } : await unlockWith(id);
ok(d.editKey === editKey && !d.token, 'Code im Dokument → nur dessen Bearbeitungsschlüssel, kein Admin-Token');
d = LIVE ? {} : await unlockWith(undefined);
const admin = LIVE ? process.env.MD_API_KEY : d.token;
ok(!!admin, 'Code ohne Dokument → Admin-Token');

r = await fetch(`${BASE}/api/admin/docs`, { headers: { authorization: `Bearer ${admin}` } });
d = await j(r);
ok(r.ok && d.docs.some(x => x.id === id && !x.pinned), 'Admin-Übersicht listet das Dokument (nicht automatisch behalten)');

// ── Code zum Freischalten (aus „Teilen“) ───────────────────────────────────
r = await fetch(`${BASE}/api/docs/${id}/code`, { method: 'POST' });
ok(r.status === 401, 'Code ohne Bearbeitungsrecht → 401');
r = await fetch(`${BASE}/api/docs/${id}/code`, { method: 'POST', headers: { 'x-edit-key': editKey } });
d = await j(r);
ok(r.ok && /^\d{6}$/.test(d.code) && d.expires > Date.now() + 14 * 60_000, 'Code mit X-Edit-Key → 6 Ziffern, 15 Minuten gültig');
const shareCode = d.code;
d = await j(await fetch(`${BASE}/api/docs/${id}/code`, { method: 'POST', headers: { 'x-edit-key': editKey } }));
ok(d.code === shareCode, 'Erneuter Abruf → derselbe Code');
for (const round of [1, 2]) {
  r = await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: shareCode, doc: id }) });
  d = await j(r);
  ok(r.ok && d.editKey === editKey && !d.ownerKey && !d.token, `Code im Dokument → Bearbeitungsschlüssel, kein Löschrecht (${round}. Mal)`);
}
if (!LIVE) {
  r = await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: shareCode, doc: anon.id }) });
  d = await j(r);
  ok(r.ok && d.id === id && d.editKey === editKey, 'Code in einem anderen Dokument → öffnet sein eigenes');
}
// Überall einlösbar (md.veerka.mp/code).
const open = code => fetch(`${BASE}/api/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
r = await open(shareCode);
d = await j(r);
ok(r.ok && d.id === id && d.kind === 'md' && d.editKey === editKey && !d.ownerKey && d.url.endsWith(`/${id}`), '/api/open: Code → Dokument mit Bearbeitungsschlüssel, ohne Löschrecht');
r = await open('12ab');
ok(r.status === 401, '/api/open: kaputter Code → 401');

// ── Umbenennen ──────────────────────────────────────────────────────────────
const id2 = `${id}-neu`;
r = await fetch(`${BASE}/api/docs/${id}/rename`, { method: 'POST', headers: { 'x-edit-key': 'falsch', 'content-type': 'application/json' }, body: JSON.stringify({ to: id2 }) });
ok(r.status === 401, 'Umbenennen ohne Schlüssel → 401');
r = await fetch(`${BASE}/api/docs/${id}/rename`, { method: 'POST', headers: { 'x-edit-key': editKey, 'content-type': 'application/json' }, body: JSON.stringify({ to: id2.toUpperCase() }) });
d = await j(r);
ok(r.ok && d.id === id2, 'Umbenennen mit Schlüssel');
r = await fetch(`${BASE}/${id}.md`, { redirect: 'manual' });
ok(r.status === 404, 'Selbst gewählte alte Adresse wird frei (keine Weiterleitung)');
r = await fetch(`${BASE}/${id2}.md`);
ok((await r.text()).startsWith('Hallo # Neu'), 'Inhalt unter neuer Adresse');
r = await fetch(`${BASE}/api/docs/${id2}`, { method: 'PUT', headers: { 'x-edit-key': editKey, 'content-type': 'text/markdown' }, body: '# Umgezogen' });
ok(r.ok, 'Bearbeitungsschlüssel gilt weiter');
// Zufällige Adresse → leitet nach dem Umbenennen weiter.
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { ...API, 'content-type': 'text/markdown' }, body: '# Zufall' });
d = await j(r);
const rnd = d.id, rndKey = d.editUrl.split('#edit=')[1];
ok(/^[a-z0-9]{10}$/.test(rnd), 'API ohne ID → zufällige 10-stellige Adresse');
const rnd2 = `${id}-aus-zufall`;
r = await fetch(`${BASE}/api/docs/${rnd}/rename`, { method: 'POST', headers: { 'x-edit-key': rndKey, 'content-type': 'application/json' }, body: JSON.stringify({ to: rnd2 }) });
ok(r.ok, 'Zufällige Adresse umbenennen');
r = await fetch(`${BASE}/${rnd}`, { redirect: 'manual' });
ok(r.status === 301 && r.headers.get('location') === `/${rnd2}`, 'Zufällige alte Adresse leitet weiter');
r = await fetch(`${BASE}/api/docs/${rnd}/rename`, { method: 'POST', headers: { 'x-edit-key': rndKey, 'content-type': 'application/json' }, body: JSON.stringify({ to: 'irgendwas' }) });
ok(r.status === 401, 'Weiterleitung lässt sich nicht nochmal umbenennen');
await fetch(`${BASE}/api/docs/${rnd2}`, { method: 'DELETE', headers: API });
await fetch(`${BASE}/api/docs/${rnd}`, { method: 'DELETE', headers: API });
r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { ...API, 'content-type': 'text/markdown' }, body: 'x' });
const other = (await j(r)).id;
r = await fetch(`${BASE}/api/docs/${id2}/rename`, { method: 'POST', headers: { 'x-edit-key': editKey, 'content-type': 'application/json' }, body: JSON.stringify({ to: other }) });
ok(r.status === 409, 'Belegte Adresse → 409');
await fetch(`${BASE}/api/docs/${other}`, { method: 'DELETE', headers: API });
r = await fetch(`${BASE}/api/admin/docs`, { headers: { authorization: `Bearer ${admin}` } });
d = await j(r);
ok(d.docs.some(x => x.id === id2) && !d.docs.some(x => x.id === id), 'Übersicht zeigt nur die neue Adresse');

r = await fetch(`${BASE}/api/admin/docs`);
ok(r.status === 401, 'Admin-Übersicht ohne Token → 401');

// ── Löschen ─────────────────────────────────────────────────────────────────
r = await fetch(`${BASE}/api/docs/${id2}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } });
ok(r.ok, 'DELETE mit Admin-Token');
r = await fetch(`${BASE}/${id2}.md`);
ok(r.status === 404, 'Gelöschtes Dokument ist weg');
r = await fetch(`${BASE}/api/admin/docs`, { headers: { authorization: `Bearer ${admin}` } });
ok(!(await j(r)).docs.some(x => x.id === id2), 'Und aus der Übersicht verschwunden');
await fetch(`${BASE}/api/docs/${id}`, { method: 'DELETE', headers: API });
await fetch(`${BASE}/api/docs/${anon.id}`, { method: 'DELETE', headers: API });

// ── Whiteboard ──────────────────────────────────────────────────────────────
const board = `${id}-board`;
r = await fetch(`${BASE}/api/docs/${board}/create`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'board' }) });
d = await j(r);
const boardKey = d.editKey;
ok(r.status === 201 && boardKey, 'Board anlegen');
r = await fetch(`${BASE}/${board}`);
ok(/"kind":"board"/.test(await r.text()), 'Seite startet als Board');
r = await fetch(`${BASE}/${board}.md`);
ok((await r.text()) === '# Board\n', 'Leeres Board als Markdown');
r = await fetch(`${BASE}/api/docs/${board}`, { method: 'PUT', headers: { 'x-edit-key': boardKey, 'content-type': 'text/markdown' }, body: '# Text' });
ok(r.status === 409, 'Board lässt sich nicht mit Markdown überschreiben');
r = await fetch(`${BASE}/api/docs/${board}/rename`, { method: 'POST', headers: { 'x-edit-key': boardKey, 'content-type': 'application/json' }, body: JSON.stringify({ to: `${board}-neu` }) });
ok(r.ok, 'Board umbenennen');
r = await fetch(`${BASE}/${board}-neu`);
ok(/"kind":"board"/.test(await r.text()), 'Bleibt nach dem Umbenennen ein Board');
await fetch(`${BASE}/api/docs/${board}-neu`, { method: 'DELETE', headers: API });

// ── Sonstiges ───────────────────────────────────────────────────────────────
r = await fetch(`${BASE}/Gro%C3%9Fe%20K%C3%BCche`, { redirect: 'manual' });
ok(r.status === 301 && r.headers.get('location') === `/${encodeURIComponent('große-küche')}`, 'Adresse wird normalisiert (Kleinbuchstaben, Bindestriche)');
r = await fetch(`${BASE}/`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15', accept: 'text/html' } });
ok(r.status === 302 && /^\/[a-z0-9]{10}$/.test(r.headers.get('location')), 'Startseite leitet auf zufällige ID um');
r = await fetch(`${BASE}/robots.txt`);
ok(!/^Disallow: \/\s*$/m.test((await r.text()).split('END Cloudflare Managed Content').pop()), 'robots.txt sperrt KI-Assistenten nicht');

// ── Konto (nur lokal mit DEV_LOGIN=1) ───────────────────────────────────────
if (!LIVE && vars.DEV_LOGIN === '1') {
  r = await fetch(`${BASE}/api/me`);
  ok(r.status === 401, 'GET /api/me ohne Anmeldung → 401');
  r = await fetch(`${BASE}/auth/login?next=//evil.example`, { redirect: 'manual' });
  ok(r.status === 302 && r.headers.get('location') === '/home', 'Login leitet nur auf eigene Pfade zurück');
  const session = (r.headers.get('set-cookie') || '').match(/md_session=([^;]+)/)?.[1];
  ok(!!session, 'Testlogin setzt Sitzungs-Cookie');
  const C = { cookie: `md_session=${session}` };

  r = await fetch(`${BASE}/api/admin/docs`, { headers: { authorization: `Bearer ${session}` } });
  ok(r.status === 401, 'Sitzungs-Cookie gilt nicht als Admin-Token');
  r = await fetch(`${BASE}/api/me`, { headers: { cookie: `md_session=${admin}` } });
  ok(r.status === 401, 'Admin-Token gilt nicht als Sitzung');
  if (vars.ADMIN_EMAIL === 'test@localhost') {
    r = await fetch(`${BASE}/api/admin/docs`, { headers: C });
    ok(r.status === 200, 'Admin-Konto (ADMIN_EMAIL) kommt ohne Code in die Übersicht');
    r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ markdown: '# An Julian\n\nText.', to: 'julian' }) });
    const sent = await j(r);
    ok(r.status === 201 && sent.sentTo === 'Julian', 'Agent schickt Dokument an Julian');
    r = await fetch(`${BASE}/api/me`, { headers: C });
    const got = (await j(r)).docs.find(x => x.id === sent.id);
    ok(got && got.tags.includes('Agent') && got.editKey === sent.editKey && got.ownerKey && got.title === 'An Julian', 'Kommt mit Tag „Agent“ und Schlüsseln in der Liste des Admin-Kontos an');
    r = await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"markdown":"x","to":"bob"}' });
    ok(r.status === 400, 'Unbekannter Empfänger → 400');
    await fetch(`${BASE}/api/docs/${sent.id}`, { method: 'DELETE', headers: API });
    r = await fetch(`${BASE}/api/docs/${id}/pin`, { method: 'POST', headers: { ...C, 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"pinned":true}' });
    ok(r.status === 401, 'Admin per Cookie: fremde Herkunft abgelehnt');
    r = await fetch(`${BASE}/admin`, { headers: C });
    ok((await r.text()).includes('"admin":true'), '/admin weiß, dass das Konto Admin ist');
    const lockId = `frei-test-${Date.now().toString(36)}`;
    await fetch(`${BASE}/api/docs`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({ id: lockId, markdown: 'x' }) });
    r = await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { ...C, 'content-type': 'application/json' }, body: JSON.stringify({ doc: lockId }) });
    d = await j(r);
    ok(r.ok && d.editKey && d.ownerKey, 'Admin-Konto schaltet Dokument ohne Code frei');
    r = await fetch(`${BASE}/api/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ doc: lockId }) });
    ok(r.status === 401 || r.status === 429, 'Ohne Admin-Konto braucht es weiter den Code');
    await fetch(`${BASE}/api/docs/${lockId}`, { method: 'DELETE', headers: API });
  }

  const own = `konto-test-${Date.now().toString(36)}`;
  r = await fetch(`${BASE}/api/docs/${own}/create`, { method: 'POST', headers: { ...C, 'content-type': 'application/json' }, body: '{}' });
  d = await j(r);
  ok(r.status === 201 && d.editKey, 'Angemeldet: Anlegen ohne Turnstile');
  const ownKey = d.editKey;
  r = await fetch(`${BASE}/api/me`, { headers: C });
  d = await j(r);
  ok(d.user?.name === 'Testkonto' && !('sub' in d.user), '/api/me liefert Konto ohne Google-ID');
  ok(d.docs.some(x => x.id === own && x.editKey === ownKey), 'Neues Dokument steht samt Schlüssel im Konto');

  r = await fetch(`${BASE}/${own}`, { headers: C });
  ok((await r.text()).includes(`"editKey":"${ownKey}"`), 'Dokumentseite bringt den Schlüssel aus dem Konto mit');
  r = await fetch(`${BASE}/${own}`);
  ok(!(await r.text()).includes(ownKey), 'Ohne Anmeldung kein Schlüssel in der Seite');

  r = await fetch(`${BASE}/api/me/docs/${own}/tags`, { method: 'PUT', headers: { ...C, 'content-type': 'application/json' }, body: JSON.stringify({ tags: ['#Rezepte', 'rezepte', ' Reise  2026 ', ''] }) });
  d = await j(r);
  ok(JSON.stringify(d.tags) === '["Rezepte","Reise 2026"]', 'Tags werden gesäubert (ohne #, ohne Doppelte)');
  r = await fetch(`${BASE}/api/me/docs/${own}/tags`, { method: 'PUT', headers: { ...C, 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"tags":["x"]}' });
  ok(r.status === 403, 'Konto-API lehnt fremde Herkunft ab');

  r = await fetch(`${BASE}/api/me/docs`, { method: 'POST', headers: { ...C, 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ id: 'Fremdes Doc', title: 'Alt', opened: 1 }, { id: '../x' }] }) });
  d = await j(r);
  ok(d.docs.some(x => x.id === 'fremdes-doc' && x.editKey === null) && !d.docs.some(x => x.id.includes('/')), 'Liste übernimmt Einträge, normalisiert IDs');

  r = await fetch(`${BASE}/api/docs/${own}/rename`, { method: 'POST', headers: { ...C, 'content-type': 'application/json', 'x-edit-key': ownKey }, body: JSON.stringify({ to: `${own}-neu` }) });
  r = await fetch(`${BASE}/api/me`, { headers: C });
  d = await j(r);
  const moved = d.docs.find(x => x.id === `${own}-neu`);
  ok(moved && moved.tags.length === 2 && !d.docs.some(x => x.id === own), 'Umbenennen nimmt Eintrag samt Tags mit');

  r = await fetch(`${BASE}/api/me/docs/fremdes-doc`, { method: 'DELETE', headers: C });
  r = await fetch(`${BASE}/api/me`, { headers: C });
  ok(!(await j(r)).docs.some(x => x.id === 'fremdes-doc'), 'Eintrag lässt sich aus der Liste nehmen');

  // ── Papierkorb ──
  const bin = `papierkorb-test-${Date.now().toString(36)}`;
  r = await fetch(`${BASE}/api/docs/${bin}/create`, { method: 'POST', headers: { ...C, 'content-type': 'application/json' }, body: '{}' });
  d = await j(r);
  const binEdit = d.editKey, binOwner = d.ownerKey;
  ok(!!binOwner && binOwner !== binEdit, 'Anlegen liefert eigenen Besitzer-Schlüssel');
  await fetch(`${BASE}/api/docs/${bin}`, { method: 'PUT', headers: { 'x-edit-key': binEdit, 'content-type': 'text/markdown' }, body: '# Weg damit' });
  r = await fetch(`${BASE}/api/docs/${bin}/trash`, { method: 'POST', headers: { 'x-edit-key': binEdit } });
  ok(r.status === 401, 'Bearbeitungsschlüssel reicht nicht zum Löschen');
  r = await fetch(`${BASE}/api/docs/${bin}`, { method: 'DELETE', headers: { 'x-owner-key': binOwner } });
  ok(r.status === 409, 'Ersteller kann nicht direkt endgültig löschen');
  r = await fetch(`${BASE}/api/docs/${bin}/trash`, { method: 'POST', headers: { ...C, 'x-owner-key': binOwner } });
  d = await j(r);
  ok(r.ok && d.trashed > 0, 'Ersteller legt Dokument in den Papierkorb');
  r = await fetch(`${BASE}/${bin}`);
  ok(r.status === 410 && !(await r.text()).includes('Weg damit'), 'Gelöschtes Dokument: 410 ohne Inhalt');
  r = await fetch(`${BASE}/${bin}.md`);
  ok(r.status === 410, 'Gelöschtes Dokument: kein Markdown');
  r = await fetch(`${BASE}/api/docs/${bin}`);
  ok(r.status === 410, 'Gelöschtes Dokument: API ohne Schlüssel 410');
  r = await fetch(`${BASE}/api/docs/${bin}`, { headers: { 'x-owner-key': binOwner } });
  ok((await j(r)).markdown === '# Weg damit', 'Ersteller sieht den Inhalt im Papierkorb');
  r = await fetch(`${BASE}/api/docs/${bin}`, { method: 'PUT', headers: { 'x-edit-key': binEdit, 'content-type': 'text/markdown' }, body: 'x' });
  ok(r.status === 401, 'Im Papierkorb nicht bearbeitbar');
  r = await fetch(`${BASE}/api/docs/${bin}/create`, { method: 'POST', headers: { ...C, 'content-type': 'application/json' }, body: '{}' });
  ok(r.status === 409, 'Adresse bleibt im Papierkorb belegt');
  r = await fetch(`${BASE}/api/me`, { headers: C });
  ok((await j(r)).docs.find(x => x.id === bin)?.trashed > 0, 'Konto weiß, dass es im Papierkorb liegt');
  r = await fetch(`${BASE}/api/docs/${bin}/restore`, { method: 'POST', headers: { 'x-owner-key': binOwner } });
  ok(r.ok, 'Wiederherstellen');
  r = await fetch(`${BASE}/${bin}.md`);
  ok(r.ok && (await r.text()) === '# Weg damit', 'Nach dem Wiederherstellen wieder da');
  await fetch(`${BASE}/api/docs/${bin}/trash`, { method: 'POST', headers: { 'x-owner-key': binOwner } });
  r = await fetch(`${BASE}/api/docs/${bin}`, { method: 'DELETE', headers: { 'x-owner-key': binOwner } });
  ok(r.ok, 'Ersteller löscht aus dem Papierkorb endgültig');
  r = await fetch(`${BASE}/api/docs/${bin}`);
  ok(r.status === 404, 'Danach ist es weg');

  // Memos
  const J = { ...C, 'content-type': 'application/json' };
  r = await fetch(`${BASE}/api/me/memos`);
  ok(r.status === 401, 'Memos ohne Anmeldung → 401');
  const mid = `memo-${Date.now().toString(36)}`;
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: mid, text: '\n\nMilch kaufen\r\n- [ ] Brot  \n\n', created: 1000 }) });
  d = await j(r);
  ok(r.status === 201 && d.text === 'Milch kaufen\n- [ ] Brot' && d.created === 1000 && d.html.includes('task'), 'Memo anlegen: Text gesäubert, Zeit übernommen, gerendert');
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: mid, text: 'doppelt' }) });
  ok(r.status === 201 && (await j(r)).text === 'Milch kaufen\n- [ ] Brot', 'Gleiche ID nochmal: nichts doppelt, nichts überschrieben');
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: `${mid}-z`, text: 'Zukunft', created: Date.now() + 86400_000 }) });
  ok((await j(r)).created <= Date.now(), 'Zeit in der Zukunft wird auf jetzt gesetzt');
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: 'kurz', text: 'x' }) });
  ok(r.status === 400, 'Ungültige Memo-ID → 400');
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: `${mid}-leer`, text: '  \n ' }) });
  ok(r.status === 400, 'Leeres Memo → 400');
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: { ...J, origin: 'https://evil.example' }, body: JSON.stringify({ id: `${mid}-evil`, text: 'x' }) });
  ok(r.status === 403, 'Memo von fremder Herkunft abgelehnt');
  r = await fetch(`${BASE}/api/me/memos/${mid}`, { method: 'PUT', headers: J, body: JSON.stringify({ text: '- [x] Brot' }) });
  ok(r.ok && (await j(r)).text === '- [x] Brot', 'Memo bearbeiten');
  r = await fetch(`${BASE}/api/me/memos`, { headers: C });
  d = await j(r);
  const mine = d.memos.filter(m => m.id.startsWith(mid));
  ok(mine.length === 2 && mine[0].id === `${mid}-z`, 'Liste: neueste zuerst');
  r = await fetch(`${BASE}/memos`, { headers: C });
  const memosHtml = await r.text();
  ok(r.ok && memosHtml.includes('"page":"memos"') && memosHtml.includes(mid) && memosHtml.includes('/memos.webmanifest'), '/memos liefert Memos und eigenes App-Manifest');
  r = await fetch(`${BASE}/memos`);
  ok(r.ok && !(await r.text()).includes(mid), '/memos ohne Anmeldung zeigt nichts');
  r = await fetch(`${BASE}/api/me/memos/${mid}`, { method: 'DELETE', headers: C });
  r = await fetch(`${BASE}/api/me/memos`, { headers: C });
  ok(!(await j(r)).memos.some(m => m.id === mid), 'Memo löschen');

  // #tags im Dokument
  const tagDoc = `tag-test-${Date.now().toString(36)}`;
  r = await fetch(`${BASE}/api/docs/${tagDoc}/create`, { method: 'POST', headers: J, body: '{}' });
  const tagKey = (await j(r)).editKey;
  await fetch(`${BASE}/api/docs/${tagDoc}`, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'x-edit-key': tagKey }, body: '# Titel #rezepte\n#schnell, aber nicht https://x.de/#teil, `#code` oder #2026' });
  r = await fetch(`${BASE}/${tagDoc}`, { headers: C });
  const tagHtml = await r.text();
  ok((tagHtml.match(/class="doc-tag"/g) || []).length === 2 && /<title>Titel<\/title>/.test(tagHtml), '#tags werden markiert (nicht URL, Code, Zahl), nicht Teil des Titels');
  await fetch(`${BASE}/api/docs/${tagDoc}`, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'x-edit-key': tagKey }, body: 'Text\n\n#nur #tags\n\nmehr' });
  r = await fetch(`${BASE}/${tagDoc}`, { headers: C });
  ok(/<p class="tag-line">/.test(await r.text()), 'Absatz nur aus Tags ist markiert (wird in der Ansicht ausgeblendet)');
  await fetch(`${BASE}/api/docs/${tagDoc}`, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'x-edit-key': tagKey }, body: '# Titel #rezepte\n#schnell, aber nicht https://x.de/#teil, `#code` oder #2026' });
  await fetch(`${BASE}/${tagDoc}`, { headers: C });
  r = await fetch(`${BASE}/api/me`, { headers: C });
  ok(JSON.stringify((await j(r)).docs.find(x => x.id === tagDoc)?.textTags) === '["rezepte","schnell"]', 'Öffnen übernimmt #tags aus dem Text ins Konto');
  await fetch(`${BASE}/api/docs/${tagDoc}`, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'x-edit-key': tagKey }, body: '# Titel\nohne Tags' });
  await fetch(`${BASE}/${tagDoc}`, { headers: C });
  r = await fetch(`${BASE}/api/me`, { headers: C });
  ok(((await j(r)).docs.find(x => x.id === tagDoc)?.textTags || ['x']).length === 0, 'Tag aus dem Text gelöscht: auch im Konto weg');
  await fetch(`${BASE}/api/docs/${tagDoc}`, { method: 'DELETE', headers: API });

  // Memo → Dokument (verknüpft)
  const did = `${mid}-doc`;
  await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: did, text: '# Aus Memo\n- [ ] eins' }) });
  r = await fetch(`${BASE}/api/me/memos/${did}/doc`, { method: 'POST', headers: C });
  d = await j(r);
  ok(r.status === 201 && /^[a-z0-9]{10}$/.test(d.doc) && d.editKey, 'Memo → Dokument mit zufälliger Adresse');
  const linked = d;
  r = await fetch(`${BASE}/${linked.doc}.md`);
  ok((await r.text()) === '# Aus Memo\n- [ ] eins', 'Dokument hat den Text des Memos');
  r = await fetch(`${BASE}/api/me/memos/${did}/doc`, { method: 'POST', headers: C });
  ok((await j(r)).doc === linked.doc, 'Zweites Mal: dasselbe Dokument');
  await fetch(`${BASE}/api/docs/${linked.doc}`, { method: 'PUT', headers: { 'content-type': 'text/markdown', 'x-edit-key': linked.editKey }, body: '# Aus Memo\n- [ ] eins\n- [ ] zwei' });
  r = await fetch(`${BASE}/api/me/memos`, { headers: C });
  ok((await j(r)).memos.find(m => m.id === did)?.text.includes('zwei'), 'Änderung im Dokument kommt im Memo an');
  await fetch(`${BASE}/api/me/memos/${did}`, { method: 'PUT', headers: J, body: JSON.stringify({ text: '# Aus Memo\n- [x] eins\n- [ ] zwei' }) });
  r = await fetch(`${BASE}/${linked.doc}.md`);
  ok((await r.text()).includes('- [x] eins'), 'Abhaken im Memo landet im Dokument');
  await fetch(`${BASE}/api/docs/${linked.doc}`, { method: 'DELETE', headers: API });
  r = await fetch(`${BASE}/api/me/memos`, { headers: C });
  d = (await j(r)).memos.find(m => m.id === did);
  ok(d && !d.doc && d.text.includes('zwei'), 'Dokument weg: Memo bleibt mit letztem Stand, ohne Verknüpfung');
  await fetch(`${BASE}/api/me/memos/${did}`, { method: 'DELETE', headers: C });

  // Anhänge
  const audio = new Uint8Array(4000).map((_, i) => i % 251);
  r = await fetch(`${BASE}/api/me/memos/files`, { method: 'POST', headers: { ...C, 'content-type': 'audio/mp4', 'x-file-name': 'Sprachmemo.m4a' }, body: audio });
  d = await j(r);
  ok(r.status === 201 && /^\/m\/[\w-]+\.m4a$/.test(d.url), 'Anhang hochladen');
  const fileUrl = d.url;
  r = await fetch(`${BASE}${fileUrl}`);
  ok(r.status === 404, 'Anhang ohne Anmeldung → 404');
  r = await fetch(`${BASE}/api/admin/memos`, { headers: API });
  ok(r.status === 404, 'Kein Lesezugriff auf Memos per API-Schlüssel');
  r = await fetch(`${BASE}${fileUrl}`, { headers: { ...C, range: 'bytes=100-199' } });
  const part = new Uint8Array(await r.arrayBuffer());
  ok(r.status === 206 && r.headers.get('content-range') === 'bytes 100-199/4000' && part.length === 100 && part[0] === 100 % 251, 'Anhang mit Range (für Audio auf iOS)');
  r = await fetch(`${BASE}/api/me/memos/files`, { method: 'POST', headers: { ...C, 'content-type': 'text/html', 'x-file-name': 'x.html' }, body: '<script>alert(1)</script>' });
  const htmlUrl = (await j(r)).url;
  r = await fetch(`${BASE}${htmlUrl}`, { headers: C });
  ok(r.headers.get('content-type') === 'application/octet-stream' && /attachment/.test(r.headers.get('content-disposition') || ''), 'HTML-Anhang wird nur heruntergeladen');
  ok(/sandbox/.test(r.headers.get('content-security-policy') || ''), 'Anhang mit CSP-Sandbox');
  // Auch als Bild eines Dokuments (Memo → Dokument kopiert Anhänge nach /i/) nie als Seite.
  {
    const hid = `${mid}-html`;
    await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: hid, text: `[x](${htmlUrl})` }) });
    r = await fetch(`${BASE}/api/me/memos/${hid}/doc`, { method: 'POST', headers: J });
    const hdoc = (await j(r)).doc;
    const link = (await (await fetch(`${BASE}/${hdoc}.md`)).text()).match(/\/i\/[^)]+/)?.[0];
    r = await fetch(`${BASE}${link}`);
    ok(!!link && r.headers.get('content-type') === 'application/octet-stream' && /attachment/.test(r.headers.get('content-disposition') || ''), 'HTML-Anhang im Dokument wird nur heruntergeladen');
    await fetch(`${BASE}/api/me/memos/${hid}`, { method: 'DELETE', headers: J });
  }
  const fid = `${mid}-f`;
  await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: fid, text: `[Sprachmemo 0:02](${fileUrl})` }) });
  await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: J, body: JSON.stringify({ id: `${fid}2`, text: `Nochmal: [x](${fileUrl})` }) });
  await fetch(`${BASE}/api/me/memos/${fid}`, { method: 'DELETE', headers: C });
  r = await fetch(`${BASE}${fileUrl}`, { headers: C });
  ok(r.ok, 'Anhang bleibt, solange ein anderes Memo ihn nutzt');
  await fetch(`${BASE}/api/me/memos/${fid}2`, { method: 'PUT', headers: J, body: JSON.stringify({ text: 'ohne Anhang' }) });
  await new Promise(res => setTimeout(res, 300));
  r = await fetch(`${BASE}${fileUrl}`, { headers: C });
  ok(r.status === 404, 'Anhang weg, wenn kein Memo ihn mehr nutzt');
  await fetch(`${BASE}/api/me/memos/${fid}2`, { method: 'DELETE', headers: C });
  r = await fetch(`${BASE}/api/admin/memos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"memos":[]}' });
  ok(r.status === 401, 'Memo-Umzug nur für Admin');
  if (vars.ADMIN_EMAIL === 'test@localhost') {
    r = await fetch(`${BASE}/api/admin/memos`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({ memos: [{ id: `${mid}-alt`, text: 'Aus der alten App', created: 5000 }, { text: '' }] }) });
    ok(r.ok && (await j(r)).queued >= 1, 'Memo-Umzug: Admin bereitet Memos vor');
    await fetch(`${BASE}/memos`, { headers: C });
    r = await fetch(`${BASE}/api/me/memos`, { headers: C });
    d = await j(r);
    ok(d.memos.some(m => m.id === `${mid}-alt` && m.created === 5000), 'Beim Öffnen von /memos landen sie im Admin-Konto');
  }

  // Persönliche API-Schlüssel & Memos über REST + MCP
  r = await fetch(`${BASE}/api/me/tokens`, { headers: C });
  ok(r.ok && Array.isArray((await j(r)).tokens), 'GET /api/me/tokens (nur Cookie)');
  r = await fetch(`${BASE}/api/me/tokens`, { method: 'POST', headers: J, body: JSON.stringify({ name: 'Muse' }) });
  const tok1 = await j(r);
  ok(r.status === 201 && tok1.name === 'Muse' && tok1.token.startsWith('mdt_') && tok1.id, 'POST /api/me/tokens legt persönlichen Schlüssel an');
  const PAT = { authorization: `Bearer ${tok1.token}` };
  const PATJ = { ...PAT, 'content-type': 'application/json' };
  r = await fetch(`${BASE}/api/me/tokens`, { headers: C });
  d = await j(r);
  ok(d.tokens.some(t => t.id === tok1.id && t.name === 'Muse' && !('token' in t) && !('hash' in t)), 'Liste der Schlüssel enthält weder Klartext noch Hash');
  r = await fetch(`${BASE}/api/me/tokens`, { headers: PAT });
  ok(r.status === 401, 'Schlüssel-Verwaltung geht nicht mit Bearer-Schlüssel');
  r = await fetch(`${BASE}/api/me`, { method: 'DELETE', headers: PAT });
  ok(r.status === 401, 'Konto löschen geht nicht mit Bearer-Schlüssel');
  r = await fetch(`${BASE}/api/admin/docs`, { headers: PAT });
  ok(r.status === 401, 'Persönlicher Schlüssel gilt nicht als Admin');
  r = await fetch(`${BASE}/api/me/memos`, { headers: { ...C, authorization: 'Bearer mdt_kaputt.sig' } });
  ok(r.status === 401, 'Kaputter Bearer-Schlüssel fällt nicht still aufs Cookie zurück');

  // REST /api/me/memos mit Bearer (auch ohne ID und fremder Origin)
  r = await fetch(`${BASE}/api/me/memos`, { method: 'POST', headers: { ...PATJ, origin: 'https://muse.example' }, body: JSON.stringify({ text: 'Einkauf #alltag\n- [ ] Hafermilch' }) });
  const pm1 = await j(r);
  ok(r.status === 201 && pm1.id && pm1.text.includes('Hafermilch'), 'POST /api/me/memos per Bearer ohne eigene ID');
  r = await fetch(`${BASE}/api/me/memos/${pm1.id}`, { headers: PAT });
  ok(r.ok && (await j(r)).id === pm1.id, 'GET /api/me/memos/<id> per Bearer');
  r = await fetch(`${BASE}/api/me/memos?q=hafer&tag=Alltag&limit=5`, { headers: PAT });
  d = await j(r);
  ok(r.ok && d.total === 1 && d.memos[0].id === pm1.id && d.hasMore === false, 'GET /api/me/memos mit Suche und Tag-Filter');
  r = await fetch(`${BASE}/api/me/memos/${pm1.id}/funk`, { method: 'POST', headers: PAT });
  ok(r.status === 403, 'Auf Funk senden bleibt dem Browser-Cookie vorbehalten');
  r = await fetch(`${BASE}/api/me/memos/files`, { method: 'POST', headers: { ...PAT, 'content-type': 'text/plain', 'x-file-name': 'notiz.txt' }, body: 'Hallo' });
  const patFile = (await j(r)).url;
  r = await fetch(`${BASE}${patFile}`, { headers: PAT });
  ok(r.ok && (await r.text()) === 'Hallo', 'Anhang hochladen und abrufen per Bearer');
  await fetch(`${BASE}/api/me/memos/${pm1.id}`, { method: 'PUT', headers: PATJ, body: JSON.stringify({ text: `Einkauf #alltag\n[notiz.txt](${patFile})` }) });
  await fetch(`${BASE}/api/me/memos/${pm1.id}`, { method: 'DELETE', headers: PAT });

  // MCP mit persönlichem Schlüssel (Memos + Dokumente aus einem Connector)
  const mcpCall = (name, args, headers = {}) => fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).then(x => x.json());
  d = await mcpCall('list_memos', {});
  ok(d.result.isError === true && /API-Schlüssel/.test(d.result.content[0].text), 'MCP list_memos ohne persönlichen Schlüssel → Hinweis');
  d = await mcpCall('create_memo', { text: 'Reiseplanung #urlaub\n- [ ] Zug buchen' }, PAT);
  const mm = d.result.structuredContent;
  ok(!d.result.isError && mm?.id && mm.tags.includes('urlaub') && mm.url.endsWith('/memos'), 'MCP create_memo mit persönlichem Schlüssel');
  d = await mcpCall('list_memos', { query: 'zug', tag: '#urlaub' }, PAT);
  ok(!d.result.isError && d.result.structuredContent.memos.some(x => x.id === mm.id) && d.result.structuredContent.allTags.includes('urlaub'), 'MCP list_memos filtert nach Text und Tag');
  d = await mcpCall('edit_memo', { id: mm.id, edits: [{ find: '- [ ] Zug buchen', replace: '- [x] Zug buchen' }, { append: '- [ ] Hotel prüfen' }] }, PAT);
  ok(!d.result.isError && d.result.structuredContent.text.includes('- [x] Zug buchen') && d.result.structuredContent.text.includes('- [ ] Hotel prüfen'), 'MCP edit_memo mit find/replace und append');
  d = await mcpCall('edit_memo', { id: mm.id, edits: [{ find: 'gibtsnicht', replace: 'x' }] }, PAT);
  ok(d.result.isError === true, 'MCP edit_memo: fehlende Stelle → Fehler');
  d = await mcpCall('delete_memo', { id: mm.id }, PAT);
  ok(!d.result.isError && d.result.structuredContent.ok === true, 'MCP delete_memo');
  d = await mcpCall('delete_memo', { id: mm.id }, PAT);
  ok(d.result.isError === true, 'MCP delete_memo auf unbekannte ID → Fehler');

  // Dokument per MCP mit persönlichem Schlüssel: klappt ohne 401, landet im Konto, bearbeitbar ohne #edit=
  const patDocId = `pat-doc-${Date.now().toString(36)}`;
  d = await mcpCall('create_doc', { id: patDocId, markdown: '# Von Muse\n\nHallo.' }, PAT);
  ok(!d.result.isError && d.result.structuredContent.id === patDocId, 'MCP create_doc mit persönlichem Schlüssel');
  d = await mcpCall('edit_doc', { doc: `${BASE}/${patDocId}`, edits: [{ append: 'Nachtrag.' }] }, PAT);
  ok(!d.result.isError && (await (await fetch(`${BASE}/${patDocId}.md`)).text()).endsWith('Nachtrag.'), 'MCP edit_doc mit persönlichem Schlüssel ohne #edit=');
  await fetch(`${BASE}/api/docs/${patDocId}`, { method: 'DELETE', headers: API });

  // Widerrufen: sofort ungültig
  r = await fetch(`${BASE}/api/me/tokens/${tok1.id}`, { method: 'DELETE', headers: C });
  ok(r.ok, 'DELETE /api/me/tokens/<id> widerruft Schlüssel');
  r = await fetch(`${BASE}/api/me/memos`, { headers: PAT });
  ok(r.status === 401, 'Widerrufener Schlüssel → 401 auf REST');
  d = await mcpCall('list_memos', {}, PAT);
  ok(d.result.isError === true, 'Widerrufener Schlüssel → Fehler auf MCP');

  // Zweiter Schlüssel wird beim Löschen des Kontos mit ungültig
  const tok2 = await j(await fetch(`${BASE}/api/me/tokens`, { method: 'POST', headers: J, body: JSON.stringify({ name: 'Rest' }) }));
  r = await fetch(`${BASE}/api/me`, { method: 'DELETE', headers: C });
  ok(r.ok && /md_session=;/.test(r.headers.get('set-cookie') || ''), 'Konto löschen räumt das Cookie weg');
  r = await fetch(`${BASE}/api/me/memos`, { headers: { authorization: `Bearer ${tok2.token}` } });
  ok(r.status === 401, 'Konto löschen macht persönliche Schlüssel ungültig');
  r = await fetch(`${BASE}/api/me/memos`, { headers: C });
  ok(r.ok && (await j(r)).memos.length === 0, 'Konto löschen nimmt die Memos mit');
  r = await fetch(`${BASE}/api/me`, { headers: C });
  ok(r.ok && (await j(r)).docs.length === 0, 'Gelöschtes Konto ist leer');
  await fetch(`${BASE}/api/docs/${own}-neu`, { method: 'DELETE', headers: API });
}

// ── Dienstpläne ─────────────────────────────────────────────────────────────
{
  const planId = `${id}-plan`;
  r = await fetch(`${BASE}/api/plans`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({
    id: planId, title: 'Testplan', info: 'Bitte eintragen.',
    shifts: [{ title: 'Früh', date: '2030-05-01', start: '08:00', end: '12:00', tasks: [{ name: 'Kasse', need: 1 }, { name: 'Grill', need: 2 }] }],
    polls: [{ title: 'Termin?', options: ['Mai', 'Juni'], maybe: true }],
  }) });
  d = await j(r);
  ok(r.status === 201 && (d.url.endsWith(`/plan/${planId}`) || d.url === `https://plan.veerka.mp/${planId}`) && d.editUrl.includes('#edit='), 'POST /api/plans legt Dienstplan an');
  const planKey = d.editKey;
  r = await fetch(`${BASE}/${planId}`, { redirect: 'manual', headers: HTML });
  ok(r.status === 302 && r.headers.get('location') === `/plan/${planId}`, '/<id> eines Plans leitet nach /plan/<id>');
  r = await fetch(`${BASE}/plan/${planId}`, { headers: HTML });
  ok(r.ok && (await r.text()).includes('"kind":"plan"'), '/plan/<id> liefert die Plan-Seite');
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  const [shift] = d.shifts, [kasse, grill] = shift.tasks, [poll] = d.polls;
  ok(d.title === 'Testplan' && kasse.need === 1 && grill.need === 2 && poll.options.length === 2, 'GET /api/plans/<id> mit IDs');
  ok((await (await fetch(`${BASE}/${planId}.md`)).text()).includes('- Grill (0/2)'), 'Plan als Markdown');

  const act = (body, headers = {}) => fetch(`${BASE}/api/plans/${planId}/act`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const tok = n => `test-token-${n}-xxxxxxxxxx`;
  const race = await Promise.all([1, 2, 3, 4, 5].map(n => act({ type: 'signup', block: shift.id, task: kasse.id, name: `P${n}`, token: tok(n) })));
  ok(race.filter(x => x.ok).length === 1 && race.filter(x => x.status === 409).length === 4, 'Letzter Platz: von fünf gleichzeitig kommt genau einer dran');
  const winner = race.findIndex(x => x.ok) + 1;
  r = await act({ type: 'signup', block: shift.id, task: grill.id, name: 'Doppelt', token: tok(winner) });
  ok(r.status === 409, 'Nicht zweimal in derselben Schicht');
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  const mine = d.shifts[0].tasks[0].signups[0];
  r = await act({ type: 'unsign', signup: mine.id, token: tok(99) });
  ok(r.status === 409, 'Fremde können niemanden austragen');
  r = await act({ type: 'unsign', signup: mine.id, token: tok(winner) });
  ok(r.ok, 'Austragen mit eigenem Schlüssel');
  r = await act({ type: 'signup', block: shift.id, task: grill.id, name: 'Oma Erna', other: true, token: tok(1) });
  ok(r.ok, 'Jemand anderen eintragen (auch wenn man selbst schon in der Schicht steht)');
  r = await act({ type: 'signup', block: shift.id, task: grill.id, name: 'oma erna', other: true, token: tok(2) });
  ok(r.status === 409, 'Derselbe Name nicht zweimal in einer Schicht');
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  const erna = d.shifts[0].tasks[1].signups.find(x => x.name === 'Oma Erna');
  ok((await act({ type: 'unsign', signup: erna.id, token: tok(3) })).status === 409, 'Fremde tragen eingetragene Andere nicht aus');
  ok((await act({ type: 'unsign', signup: erna.id, token: tok(1) })).ok, 'Wer jemanden eingetragen hat, kann ihn austragen');
  r = await act({ type: 'vote', block: poll.id, name: 'Anna', picks: { [poll.options[0].id]: 1, [poll.options[1].id]: 2 }, token: tok(1) });
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.ok && d.polls[0].options[0].yes[0] === 'Anna' && d.polls[0].options[1].maybe[0] === 'Anna', 'Abstimmen mit ja und vielleicht');
  await act({ type: 'signup', block: shift.id, task: grill.id, name: 'Anna', token: tok(1) });
  r = await act({ type: 'rename', name: 'Anna B.', token: tok(1) });
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.ok && d.polls[0].options[0].yes[0] === 'Anna B.' && d.shifts[0].tasks[1].signups.some(x => x.name === 'Anna B.'), 'Eigenen Namen ändern: Eintragung und Antwort');

  // Für jemand anderen abstimmen, die Antwort später ändern; Fremde dürfen das nicht.
  r = await act({ type: 'vote', block: poll.id, name: 'Opa Karl', picks: { [poll.options[1].id]: 1 }, other: true, token: tok(4) });
  const karl = (await j(r)).id;
  ok(r.ok && typeof karl === 'string', 'Für jemand anderen abstimmen');
  ok((await act({ type: 'vote', block: poll.id, name: 'Opa Karl', picks: { [poll.options[0].id]: 1 }, target: karl, token: tok(5) })).status === 409, 'Fremde ändern diese Antwort nicht');
  r = await act({ type: 'vote', block: poll.id, name: 'Opa Karl', picks: { [poll.options[0].id]: 1 }, target: karl, token: tok(4) });
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.ok && d.polls[0].options[0].yes.includes('Opa Karl') && !d.polls[0].options[1].yes.includes('Opa Karl'), 'Wer für jemanden abgestimmt hat, ändert die Antwort');

  // Kommentare: schreiben, nur selbst (oder Planer) löschen.
  r = await act({ type: 'comment', block: shift.id, name: 'Anna B.', text: 'Bringe Bänke mit', token: tok(1) });
  const cid = (await j(r)).id;
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.ok && d.shifts[0].comments[0].text === 'Bringe Bänke mit', 'Kommentieren');
  ok((await act({ type: 'uncomment', comment: cid, token: tok(2) })).status === 409, 'Fremde löschen keinen Kommentar');
  ok((await act({ type: 'uncomment', comment: cid, token: tok(1) })).ok, 'Eigenen Kommentar löschen');

  const patch = (ops, key = planKey) => fetch(`${BASE}/api/plans/${planId}`, { method: 'PATCH', headers: { 'x-edit-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ ops }) });
  r = await patch([{ op: 'set_plan', title: 'x' }], 'falsch');
  ok(r.status === 401, 'PATCH ohne passenden Schlüssel → 401');
  r = await patch([{ op: 'set_plan', title: 'Darf nicht' }, { op: 'remove', id: 'gibtsnicht' }]);
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.status === 400 && d.title === 'Testplan', 'PATCH ganz oder gar nicht');
  r = await patch([{ op: 'add_shift', ref: 'spaet', title: 'Spät', date: '2030-05-01', start: '12:00', end: '16:00', need: 3 }, { op: 'add_task', shift: 'spaet', name: 'Kasse', need: 1 }, { op: 'update_task', shift: shift.id, task: grill.id, need: 4 }]);
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  ok(r.ok && d.shifts.length === 2 && d.shifts[1].tasks.length === 2 && d.shifts[0].tasks[1].need === 4, 'PATCH mit ref, add_task und update_task');
  // Nachtschicht: Datum ist der Veranstaltungstag, nach Mitternacht kommt nach dem Abend.
  r = await patch([{ op: 'add_shift', title: 'Nacht', date: '2030-05-01', start: '00:30', end: '03:00', need: 1 }, { op: 'add_shift', title: 'Abend', date: '2030-05-01', start: '22:00', end: '00:30', need: 1 }]);
  d = await j(await fetch(`${BASE}/api/plans/${planId}`));
  const order = d.shifts.map(x => x.title);
  ok(r.ok && order.indexOf('Abend') < order.indexOf('Nacht') && order.indexOf('Nacht') === order.length - 1, 'Nachtschicht nach der Abendschicht');
  r = await patch([{ op: 'set_plan', group: 'task' }]);
  ok(r.ok && (await j(await fetch(`${BASE}/api/plans/${planId}`))).group === 'task' && (await (await fetch(`${BASE}/${planId}.md`)).text()).includes('## Kasse'), 'Ordnung nach Aufgabe (auch im Markdown)');
  r = await patch([{ op: 'set_plan', closed: true }]);
  r = await act({ type: 'signup', block: shift.id, task: grill.id, name: 'Zu spät', token: tok(7) });
  ok(r.status === 409, 'Geschlossen: kein Eintragen');
  r = await act({ type: 'signup', block: shift.id, task: grill.id, name: 'Vom Planer' }, { 'x-edit-key': planKey });
  ok(r.ok, 'Planer trägt auch bei geschlossenem Plan ein');
  r = await fetch(`${BASE}/api/docs/${planId}`, { method: 'PUT', headers: { 'x-edit-key': planKey, 'content-type': 'text/markdown' }, body: 'x' });
  ok(r.status === 409, 'Plan lässt sich nicht als Markdown ersetzen');

  // MCP
  const rpc = body => fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }).then(x => x.status === 202 ? null : x.json());
  d = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  ok(d.result?.protocolVersion === '2025-06-18' && d.result.capabilities.tools, 'MCP initialize');
  ok((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })) === null, 'MCP Benachrichtigung → 202');
  d = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  ok(['create_plan', 'get_plan', 'edit_plan'].every(n => d.result.tools.some(t => t.name === n)), 'MCP tools/list');
  d = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'edit_plan', arguments: { plan: `${BASE}/plan/${planId}#edit=${planKey}`, ops: [{ op: 'set_plan', info: 'Per MCP' }] } } });
  ok(!d.result.isError && (await j(await fetch(`${BASE}/api/plans/${planId}`))).info === 'Per MCP', 'MCP edit_plan mit Bearbeiten-Link');
  d = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'edit_plan', arguments: { plan: planId, ops: [] } } });
  ok(d.result.isError === true, 'MCP edit_plan ohne Schlüssel → Fehler');
  await fetch(`${BASE}/api/docs/${planId}`, { method: 'DELETE', headers: API });
}

// ── Packlisten für Agenten ──────────────────────────────────────────────────
{
  const packId = `${id}-pack`;
  r = await fetch(`${BASE}/api/packs`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({
    id: packId, title: 'Camping', items: ['Schlafsack', '3x Gaskartusche', { name: 'Zelt', qty: 2, mode: 'shared' }],
  }) });
  d = await j(r);
  const packKey = d.editKey;
  ok(r.status === 201 && d.editUrl.endsWith(`/pack/${packId}#edit=${packKey}`), 'POST /api/packs legt Packliste an');
  d = await j(await fetch(`${BASE}/api/packs/${packId}`));
  const zelt = d.items?.find(i => i.name === 'Zelt'), gas = d.items?.find(i => i.name === 'Gaskartusche');
  ok(d.title.endsWith('Camping') && zelt?.mode === 'shared' && zelt.qty === 2 && gas?.qty === 3 && gas.category === 'ausruestung', 'GET /api/packs/<id>: Menge, Modus, Kategorie');
  r = await fetch(`${BASE}/api/packs/${packId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: [] }) });
  ok(r.status === 401, 'PATCH Packliste ohne Schlüssel → 401');
  r = await fetch(`${BASE}/api/packs/${packId}`, { method: 'PATCH', headers: { 'x-edit-key': packKey, 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'add_item', name: 'Grill', mode: 'shared' }, { op: 'remove_item', id: 'gibtsnicht' }] }) });
  ok(r.status === 400 && !(await j(await fetch(`${BASE}/api/packs/${packId}`))).items.some(i => i.name === 'Grill'), 'PATCH Packliste ganz oder gar nicht');
  r = await fetch(`${BASE}/api/packs/${packId}`, { method: 'PATCH', headers: { 'x-edit-key': packKey, 'content-type': 'application/json' }, body: JSON.stringify({ ops: [{ op: 'add_item', name: 'Grill' }, { op: 'update_item', id: zelt.id, qty: 1 }, { op: 'remove_item', id: gas.id }] }) });
  d = await j(await fetch(`${BASE}/api/packs/${packId}`));
  ok(r.ok && d.items.some(i => i.name === 'Grill') && d.items.find(i => i.id === zelt.id).qty === 1 && !d.items.some(i => i.id === gas.id), 'PATCH Packliste: hinzufügen, ändern, entfernen');
  const rpc = body => fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }).then(x => x.json());
  d = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'edit_pack', arguments: { pack: `${BASE}/pack/${packId}#edit=${packKey}`, ops: [{ op: 'set_title', title: '🏕️ Zelten' }] } } });
  ok(!d.result.isError && (await j(await fetch(`${BASE}/api/packs/${packId}`))).title === '🏕️ Zelten', 'MCP edit_pack mit Bearbeiten-Link');
  await fetch(`${BASE}/api/docs/${packId}`, { method: 'DELETE', headers: API });
}

// ── Formulare ───────────────────────────────────────────────────────────────
{
  const formId = `form-test-${Date.now().toString(36)}`;
  r = await fetch(`${BASE}/api/forms`, { method: 'POST', headers: { ...API, 'content-type': 'application/json' }, body: JSON.stringify({
    id: formId, title: 'Testumfrage',
    questions: [
      { type: 'text', title: 'Name', required: true },
      { type: 'choice', title: 'Farbe', options: ['Rot', 'Blau'], other: true },
      { type: 'multi', title: 'Obst', options: ['Apfel', 'Birne'] },
      { type: 'scale', title: 'Laune', min: 0, max: 10 },
      { type: 'email', title: 'Mail' },
      { type: 'grid', title: 'Raster', rows: ['A', 'B'], cols: ['x', 'y'], required: true },
    ],
  }) });
  d = await j(r);
  ok(r.status === 201 && /\/(form\/)?form-test-/.test(d.url) && d.editKey, 'POST /api/forms legt Formular an');
  const formKey = d.editKey;
  const form = await j(await fetch(`${BASE}/api/forms/${formId}`));
  const q = Object.fromEntries(form.questions.map(x => [x.title, x.id]));
  ok(form.questions.length === 6 && form.responses === 0 && form.questions[1].other === true, 'GET /api/forms/<id>: Fragen ohne Antworten');
  // Lokal gilt Cloudflares Test-Secret: jedes Token besteht, ein fehlendes nicht.
  // Live besteht das Dummy-Token Turnstile nicht; dort geht es mit API-Schlüssel (überspringt Turnstile).
  const submit = (answers, token = 'XXXX.DUMMY.TOKEN.XXXX') => fetch(`${BASE}/api/forms/${formId}/submit`, { method: 'POST', headers: { 'content-type': 'application/json', ...(LIVE && token ? API : {}) }, body: JSON.stringify({ answers, token }) });
  r = await submit({ [q.Name]: 'Ada', [q.Raster]: { A: 'x', B: 'y' } }, '');
  ok(r.status === 403, 'Absenden ohne Turnstile-Token → 403');
  r = await submit({ [q.Farbe]: 'Rot' });
  d = await j(r);
  ok(r.status === 400 && d.errors[q.Name] && d.errors[q.Raster], 'Pflichtfragen fehlen → 400 mit Fehlern je Frage');
  r = await submit({ [q.Name]: 'Ada', [q.Raster]: { A: 'x' } });
  ok(r.status === 400 && (await j(r)).errors[q.Raster], 'Raster als Pflicht: jede Zeile');
  r = await submit({ [q.Name]: 'Ada', [q.Mail]: 'kaputt', [q.Raster]: { A: 'x', B: 'y' } });
  ok(r.status === 400 && (await j(r)).errors[q.Mail], 'Ungültige E-Mail → 400');
  r = await submit({ [q.Name]: 'Ada', [q.Obst]: ['Kiwi'], [q.Raster]: { A: 'x', B: 'y' } });
  ok(r.status === 400, 'Unbekannte Option ohne „Sonstiges“ → 400');
  r = await submit({ [q.Name]: 'Ada', [q.Farbe]: 'Grün', [q.Obst]: ['Birne', 'Apfel'], [q.Laune]: 0, [q.Raster]: { A: 'x', B: 'y' }, fremd: 'weg' });
  ok(r.ok && (await j(r)).n === 1, 'Gültige Antwort (mit „Sonstiges“, Skala ab 0) → n = 1');
  r = await fetch(`${BASE}/api/forms/${formId}/responses`);
  ok(r.status === 401, 'Antworten ohne Schlüssel → 401');
  d = await j(await fetch(`${BASE}/api/forms/${formId}/responses`, { headers: { 'x-edit-key': formKey } }));
  const a = d.responses[0]?.answers || {};
  ok(d.responses.length === 1 && a[q.Farbe] === 'Grün' && a[q.Obst].join() === 'Apfel,Birne' && a[q.Laune] === 0 && !('fremd' in a), 'Antworten mit Schlüssel, gesäubert und geordnet');
  ok(!(await (await fetch(`${BASE}/${formId}.md`)).text()).includes('Ada'), 'Markdown des Formulars enthält keine Antworten');
  const rpc = body => fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) }).then(x => x.json());
  d = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_form_responses', arguments: { form: `${BASE}/form/${formId}` } } });
  ok(d.result.isError, 'MCP get_form_responses ohne Schlüssel → Fehler');
  d = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_form_responses', arguments: { form: `${BASE}/form/${formId}#edit=${formKey}` } } });
  ok(!d.result.isError && d.result.structuredContent.responses.length === 1, 'MCP get_form_responses mit Bearbeiten-Link');
  const imp = list => fetch(`${BASE}/api/forms/${formId}/responses`, { method: 'POST', headers: { 'x-edit-key': formKey, 'content-type': 'application/json' }, body: JSON.stringify({ responses: list }) });
  r = await fetch(`${BASE}/api/forms/${formId}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"responses":[]}' });
  ok(r.status === 401, 'Import ohne Schlüssel → 401');
  r = await imp([{ at: '2026-03-22T01:51:33Z', answers: { [q.Farbe]: 'Blau' } }, { at: '2026-04-13T15:49:40Z', answers: { [q.Obst]: ['Lila'] } }]);
  ok(r.status === 400 && (await j(await fetch(`${BASE}/api/forms/${formId}`))).responses === 1, 'Import mit unpassender Antwort: ganz oder gar nicht');
  r = await imp([{ at: '2026-04-13T15:49:40Z', answers: { [q.Farbe]: 'Rot' } }, { at: '2026-03-22T01:51:33Z', answers: { [q.Farbe]: 'Blau', [q.Laune]: 7 } }]);
  d = await j(await fetch(`${BASE}/api/forms/${formId}/responses`, { headers: { 'x-edit-key': formKey } }));
  ok(r.ok && d.responses.length === 3 && d.responses[1].at === Date.parse('2026-03-22T01:51:33Z') && d.responses[1].n === 2, 'Import ohne Pflichtfragen, mit Originalzeit, nach Zeit nummeriert');
  r = await fetch(`${BASE}/api/forms/${formId}/responses`, { method: 'DELETE', headers: { 'x-edit-key': formKey } });
  ok(r.ok && (await j(await fetch(`${BASE}/api/forms/${formId}`))).responses === 0, 'Alle Antworten löschen');
  r = await fetch(`${BASE}/api/docs/${formId}`, { method: 'PUT', headers: { ...API, 'content-type': 'text/markdown' }, body: 'x' });
  ok(r.status === 409, 'Formular lässt sich nicht als Markdown ersetzen');
  const patch = (ops, key = formKey) => fetch(`${BASE}/api/forms/${formId}`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...(key ? { 'x-edit-key': key } : {}) }, body: JSON.stringify({ ops }) });
  r = await patch([{ op: 'set_form', title: 'X' }], '');
  ok(r.status === 401, 'PATCH Formular ohne Schlüssel → 401');
  r = await patch([{ op: 'set_form', title: 'Geändert' }, { op: 'remove_question', id: 'gibtsnicht' }]);
  ok(r.status === 400 && (await j(await fetch(`${BASE}/api/forms/${formId}`))).title === 'Testumfrage', 'PATCH Formular ganz oder gar nicht');
  r = await patch([
    { op: 'set_form', title: 'Geändert' },
    { op: 'add_question', type: 'choice', title: 'Neu', options: ['A', 'B'], after: q.Name, ref: 'neu' },
    { op: 'update_question', id: 'neu', options: ['A', 'C', 'D'], required: true },
    { op: 'update_question', id: q.Raster, type: 'rating', max: 7 },
    { op: 'move_question', id: q.Mail, after: null },
    { op: 'remove_question', id: q.Obst },
  ]);
  d = await j(r);
  const f2 = await j(await fetch(`${BASE}/api/forms/${formId}`));
  const neu = f2.questions.find(x => x.title === 'Neu');
  ok(r.ok && f2.title === 'Geändert' && f2.questions[0].id === q.Mail && f2.questions[2].id === neu.id && neu.options.join() === 'A,C,D' && neu.required
    && f2.questions.find(x => x.id === q.Raster).type === 'rating' && !f2.questions.some(x => x.id === q.Obst) && d.results[1].id === neu.id, 'PATCH Formular: hinzufügen (ref, after), ändern, verschieben, entfernen');
  d = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'edit_form', arguments: { form: `${BASE}/form/${formId}#edit=${formKey}`, ops: [{ op: 'set_form', title: 'Per MCP' }] } } });
  ok(!d.result.isError && (await j(await fetch(`${BASE}/api/forms/${formId}`))).title === 'Per MCP', 'MCP edit_form mit Bearbeiten-Link');
  await fetch(`${BASE}/api/docs/${formId}`, { method: 'DELETE', headers: API });
}

// ── MCP: Dokumente ──────────────────────────────────────────────────────────
{
  const rpc = (body, headers = {}) => fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) }).then(x => x.json());
  const call = (name, args, headers) => rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers);
  d = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  ok(d.result?.serverInfo?.name === 'md', 'MCP heißt „md“');
  d = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = d.result.tools.map(t => t.name);
  ok(['create_doc', 'get_doc', 'edit_doc', 'create_plan', 'create_pack', 'create_form', 'get_form_responses', 'list_memos', 'create_memo', 'edit_memo', 'delete_memo'].every(n => names.includes(n)), 'MCP: ein Server für alle Arten');
  ok(d.result.tools.find(t => t.name === 'get_doc').annotations.readOnlyHint === true && d.result.tools.find(t => t.name === 'list_memos').annotations.readOnlyHint === true && d.result.tools.find(t => t.name === 'delete_memo').annotations.destructiveHint === true && 'id' in d.result.tools.find(t => t.name === 'create_pack').inputSchema.properties && !('id' in d.result.tools.find(t => t.name === 'create_memo').inputSchema.properties), 'MCP: Hinweise und id beim Anlegen');
  const mid = `${id}-mcp`;
  d = await call('create_doc', { id: mid, markdown: '# MCP-Test\n\nEins\n\nZwei\n' }, API);
  const mc = d.result.structuredContent;
  ok(!d.result.isError && mc.id === mid && mc.kind === 'md' && mc.editUrl.endsWith(`/${mid}#edit=${mc.editKey}`), 'MCP create_doc (mit API-Schlüssel und eigener Adresse)');
  d = await call('create_doc', { id: `${mid}-x`, markdown: 'x' });
  ok(d.result.isError, 'MCP create_doc: eigene Adresse ohne Schlüssel → Fehler');
  d = await call('get_doc', { doc: `${BASE}/${mid}.md` });
  ok(!d.result.isError && d.result.structuredContent.title === 'MCP-Test' && d.result.structuredContent.markdown.includes('Zwei'), 'MCP get_doc mit .md-Link');
  d = await call('edit_doc', { doc: mid, edits: [{ append: 'x' }] });
  ok(d.result.isError, 'MCP edit_doc ohne Schlüssel → Fehler');
  d = await call('edit_doc', { doc: mc.editUrl, edits: [{ find: 'Eins', replace: 'Eins!' }, { find: 'gibtsnicht', replace: 'x' }] });
  ok(d.result.isError && !(await (await fetch(`${BASE}/${mid}.md`)).text()).includes('Eins!'), 'MCP edit_doc ganz oder gar nicht');
  d = await call('edit_doc', { doc: mid, edit_key: mc.editKey, edits: [{ find: 'Eins', replace: 'Eins!' }, { append: 'Drei' }] });
  ok(!d.result.isError && (await (await fetch(`${BASE}/${mid}.md`)).text()) === '# MCP-Test\n\nEins!\n\nZwei\n\nDrei', 'MCP edit_doc: ersetzen und anhängen');
  d = await call('edit_doc', { doc: mc.editUrl, edits: [{ find: '\n\n', replace: ' ' }] });
  ok(d.result.isError && /more than once/.test(d.result.content[0].text), 'MCP edit_doc: mehrdeutige Stelle → Fehler');
  d = await call('edit_doc', { doc: mc.editUrl, markdown: '# Neu', edits: [] });
  ok(d.result.isError, 'MCP edit_doc: entweder markdown oder edits');
  d = await call('edit_doc', { doc: mc.editUrl, markdown: '# Neu' });
  ok(!d.result.isError && (await (await fetch(`${BASE}/${mid}.md`)).text()) === '# Neu', 'MCP edit_doc: ganzen Text ersetzen');
  d = await call('edit_doc', { doc: mid, edits: [{ append: 'Per API-Schlüssel' }] }, API);
  ok(!d.result.isError && (await (await fetch(`${BASE}/${mid}.md`)).text()).endsWith('Per API-Schlüssel'), 'MCP edit_doc mit API-Schlüssel statt Bearbeitungsschlüssel');
  await fetch(`${BASE}/api/docs/${mid}`, { method: 'DELETE', headers: API });
}

console.log(failed ? `\n${failed} fehlgeschlagen` : '\nAlles grün');
process.exit(failed ? 1 : 0);
