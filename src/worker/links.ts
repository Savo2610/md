// Adressen: kurze Links zum Teilen und das Gegenstück, aus einem Link
// (oder einer bloßen ID) wieder Dokument und Bearbeitungsschlüssel lesen.
//
// md.veerka.mp ist die eigentliche Adresse (Schlüssel, Konto, App).
// plan.veerka.mp/<id> und forms.veerka.mp/<id> sind kurze Links zum Teilen,
// sie leiten nach md.veerka.mp/plan/<id> bzw. /form/<id> weiter.

import type { DocKind } from './doc';
import { normalizeId } from './access';

export const CANONICAL = 'https://md.veerka.mp';
export const PLAN_HOST = 'plan.veerka.mp';
export const FORM_HOST = 'forms.veerka.mp';

const onCanonical = (origin: string) => new URL(origin).hostname === new URL(CANONICAL).hostname;

/** Links zeigen auf md, auch wenn die Anfrage über plan.veerka.mp oder forms.veerka.mp kam. */
export function linkOrigin(req: Request): string {
  const u = new URL(req.url);
  return u.hostname === PLAN_HOST || u.hostname === FORM_HOST ? CANONICAL : u.origin;
}

export const docUrl = (origin: string, id: string) => `${origin}/${encodeURIComponent(id)}`;
export const packUrl = (origin: string, id: string) => `${origin}/pack/${encodeURIComponent(id)}`;
export const planUrl = (origin: string, id: string) =>
  onCanonical(origin) ? `https://${PLAN_HOST}/${encodeURIComponent(id)}` : `${origin}/plan/${encodeURIComponent(id)}`;
export const formUrl = (origin: string, id: string) =>
  onCanonical(origin) ? `https://${FORM_HOST}/${encodeURIComponent(id)}` : `${origin}/form/${encodeURIComponent(id)}`;

/** Link zum Teilen, passend zur Art. */
export function urlOf(origin: string, id: string, kind: DocKind = 'md'): string {
  if (kind === 'pack') return packUrl(origin, id);
  if (kind === 'plan') return planUrl(origin, id);
  if (kind === 'form') return formUrl(origin, id);
  return docUrl(origin, id);
}

/**
 * ID und Schlüssel aus allem, was Agenten oder Menschen so einfügen: bloße
 * ID, md.veerka.mp/<id>, /pack|plan|form/<id>, plan.veerka.mp/<id>,
 * forms.veerka.mp/<id>, <id>.md, jeweils gern mit #edit=<schlüssel>.
 */
export function parseRef(raw: unknown): { id: string | null; key: string | null } {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const key = /#edit=([\w-]+)/.exec(s)?.[1] ?? null;
  const path = s
    .replace(/#.*$/, '')
    .replace(/\?.*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.md$/, '')
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?(?=\/|$)/i, '')
    .replace(/^\/((pack|plan|form)\/)?/, '');
  return { id: path && !path.includes('/') ? normalizeId(path) : null, key };
}
