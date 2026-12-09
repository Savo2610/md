// Service Worker für md.veerka.mp: die App startet und arbeitet auch offline.
//
//  - Grundgerüst (JS, CSS, Schriften, Icons) wird beim Installieren vorab
//    gespeichert. Die Liste erzeugt der Build (/assets/precache.json).
//  - Dateien unter /assets, /fonts, /icons haben einen Hash im Namen und
//    ändern sich nie: aus dem Speicher, sonst aus dem Netz (und merken).
//  - Seiten: erst das Netz, damit man den neuesten Stand sieht; ohne Netz
//    die zuletzt gespeicherte Fassung, notfalls die Übersicht (/home).
//  - Bilder unter /i/ ändern sich nie: aus dem Speicher.
//  - /api/ und /auth/ (Anmelden) gehen immer ans Netz.
//
// Registriert wird /sw.js?v=<build>. Jeder Deploy installiert dadurch einen
// neuen Worker, der die Dateien des alten Builds wegräumt.

const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const STATIC = `md-static-${VERSION}`;
const PAGES = 'md-pages';
const IMAGES = 'md-images';
const MAX_PAGES = 80;
const MAX_IMAGES = 150;
const APP_SHELLS = new Set(['/home', '/memos', '/pack', '/plan', '/form']);

/** Begrenzt die Größe eines dynamischen Caches (älteste Einträge zuerst, App-Startseiten bleiben). */
async function trimCache(cache, max, keep = null) {
  const keys = await cache.keys();
  let extra = keys.length - max;
  for (const k of keys) {
    if (extra <= 0) break;
    if (keep && keep.has(new URL(k.url).pathname)) continue;
    await cache.delete(k);
    extra--;
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(STATIC);
    try {
      const res = await fetch('/assets/precache.json', { cache: 'no-store' });
      const files = await res.json();
      await cache.addAll(files);
    } catch {
      // Ohne Liste lernt der Speicher eben beim Benutzen.
    }
    try {
      const pages = await caches.open(PAGES);
      await pages.add(new Request('/home', { cache: 'no-store' }));
      await pages.add(new Request('/memos', { cache: 'no-store' }));
      await pages.add(new Request('/pack', { cache: 'no-store' }));
      await pages.add(new Request('/plan', { cache: 'no-store' }));
      await pages.add(new Request('/form', { cache: 'no-store' }));
    } catch { /* offline installiert */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('md-static-') && key !== STATIC) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname === '/sw.js') return;

  if (/^\/(assets|fonts|icons)\//.test(url.pathname) || ['/favicon.svg', '/manifest.webmanifest', '/memos.webmanifest', '/pack.webmanifest', '/plan.webmanifest', '/apple-touch-icon.png', '/memos-touch-icon.png', '/pack-touch-icon.png', '/plan-touch-icon.png'].includes(url.pathname)) {
    event.respondWith(cacheFirst(req, STATIC));
    return;
  }
  if (url.pathname.startsWith('/i/')) {
    event.respondWith(cacheFirst(req, IMAGES, MAX_IMAGES));
    return;
  }
  if (req.mode === 'navigate' || url.pathname.endsWith('.md')) {
    event.respondWith(networkFirst(req));
  }
});

async function cacheFirst(req, name, max = 0) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    const cache = await caches.open(name);
    await cache.put(req, res.clone());
    if (max) void trimCache(cache, max);
  }
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(PAGES);
  // „/“, „/pack/new“, „/plan/new“ und „/form/new“ legen jedes Mal ein neues Dokument an – das nicht speichern.
  const path = new URL(req.url).pathname;
  const key = path === '/' || path === '/pack/new' || path === '/plan/new' || path === '/form/new' ? null : req;
  try {
    const res = await fetch(req);
    // Nur echte Seiten merken (keine Weiterleitungen, keine Fehler).
    // Seiten für noch nicht angelegte Dokumente nicht merken: offline
    // würden sie sonst ein neues Dokument anlegen wollen.
    if (key && res.ok && !res.redirected && res.headers.get('x-md-exists') !== '0') {
      void cache.put(key, res.clone()).then(() => trimCache(cache, MAX_PAGES, APP_SHELLS));
    }
    return res;
  } catch {
    const hit = key && (await cache.match(key, { ignoreSearch: true }));
    if (hit) return hit;
    // Fallback passend zur App: Packlisten, Dienstpläne bzw. Memos statt der Übersicht.
    const app = path.startsWith('/pack') ? '/pack' : path.startsWith('/plan') ? '/plan' : path.startsWith('/form') ? '/form' : path.startsWith('/memos') ? '/memos' : '/home';
    const home = (await cache.match(app)) || (await cache.match('/home'));
    if (home) return home;
    return new Response('Offline – diese Seite wurde noch nie geöffnet.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}
