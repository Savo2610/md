// Kleine Helfer für Antworten und Anfragen, die alle Teile des Workers nutzen.

export const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export const fail = (status: number, error: string) => json({ error }, status);

export const text = (body: string, status = 200, headers: HeadersInit = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export const notFound = () => text('Nicht gefunden', 404);

export function redirect(location: string, status = 302, setCookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of setCookies) headers.append('set-cookie', c);
  return new Response(null, { status, headers });
}

/** Weiterleitung eines umbenannten Dokuments auf seine neue Adresse. */
export const moved = (to: string, suffix: string) => redirect(`/${encodeURIComponent(to)}${suffix}`, 301);

/** JSON-Body oder {} (kaputter, fehlender oder zu großer Body zählt als leer). */
export async function readJson<T extends object>(req: Request, maxBytes = 2 * 1024 * 1024): Promise<Partial<T>> {
  const raw = await readText(req, maxBytes);
  if (!raw) return {};
  try {
    const data: unknown = JSON.parse(raw);
    return data && typeof data === 'object' ? (data as Partial<T>) : {};
  } catch {
    return {};
  }
}

export const ip = (req: Request) => req.headers.get('cf-connecting-ip') || 'local';
export const origin = (req: Request) => new URL(req.url).origin;

/**
 * Ändernde Anfragen mit Cookie nur von dieser Seite aus (zusätzlich zu
 * SameSite=Lax). Ohne Origin-Header (z. B. curl) zählt die Anfrage als eigene.
 */
export function sameOrigin(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const from = req.headers.get('origin');
  return !from || from === origin(req);
}

export function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Liest den Request-Body bis höchstens `max` Bytes (schützt bei fehlendem
 * Content-Length vor zu großen Chunked-Uploads). Liefert null bei Überschreitung.
 */
export async function readBytes(req: Request, max: number): Promise<Uint8Array | null> {
  const cl = Number(req.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > max) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** Liest Text-Body bis höchstens `maxBytes`; null bei Überschreitung. */
export async function readText(req: Request, maxBytes: number): Promise<string | null> {
  const buf = await readBytes(req, maxBytes);
  return buf ? new TextDecoder().decode(buf) : null;
}
