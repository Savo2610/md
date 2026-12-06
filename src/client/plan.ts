// Dienstplan: Schichten nach Tagen, freie Plätze antippen und eintragen
// (sich selbst oder andere), Umfragen beantworten. Wer den Planungs-Link hat,
// baut den Plan direkt auf derselben Seite (Ansicht „Planen“). Datenmodell
// in src/shared/plan.ts.
//
// Gerätewissen (nur im Browser):
//   md:plan-token   geheimer Schlüssel; sein Hash steht als pid an den eigenen
//                   Eintragungen (nur damit kann man sich wieder austragen)
//   md:name         eigener Name (derselbe wie in den Einstellungen)
//   md:plan-view:<id>  zuletzt gewählte Ansicht der Planer (plan | sign)

import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { IndexeddbPersistence } from 'y-indexeddb';
import { Provider } from './provider';
import { $, el, store, dialog, ask, recent, menu, ago, type MenuItem } from './ui';
import { account, accountItems } from './account';
import { toolMenu, NEW } from './nav';
import {
  addOption, addPoll, addShift, addTask, cleanDate, detachTasks, cleanName, cleanTime, dayLabel, duplicateShift, duration, isNight, minutes, planBlocks, planMarkdown, planMeta,
  removeBlock, removeOption, removeTask, setMeta, signupsByTask, planSignups, taskGroups, commentsOf, moveTask, moveOption, movePoll, moveGroup, MAX_COMMENT, timeRange, updateBlock, updateOption, updateTask, votesOf,
  MAX_NEED, type PlanPoll, type PlanShift, type PlanTask, type Pick, type Signup, type TaskGroup,
} from '../shared/plan';
import type { EditorStatus, Peer } from './editor';

export interface PlanOptions {
  id: string;
  parent: HTMLElement;
  exists: boolean;
  editable: boolean;
  name: string;
  /** Angemeldet: eigene Kennung vom Server (gilt auf allen Geräten). */
  planMe?: string;
  wsUrl(): string;
  auth(): Record<string, string>;
  ensureCreated(): Promise<boolean>;
  onStatus(s: EditorStatus): void;
  onTitle(t: string): void;
  onNotice(n: { type: string; edit?: boolean; to?: string }): void;
  toast(msg: string): void;
}

export interface PlanHandle {
  markdown(): string;
  title(): string;
  setEditable(on: boolean): void;
  setName(name: string): void;
  reconnect(): void;
  markCreated(): void;
  menuItems(): MenuItem[];
  destroy(): void;
}

const TYPING = 'plan-typing';
const LOCAL = 'plan-local';
const PEER_COLORS = ['#1a8cff', '#e5484d', '#30a46c', '#f76b15', '#8e4ec6', '#d6409f', '#0797a0', '#a18072'];
const ICON = {
  x: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  check: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  maybe: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 6.2a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9v.6M8 11.6v.1"/></svg>',
  plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>',
  minus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9"/></svg>',
  more: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h.01M8 8h.01M12.5 8h.01"/></svg>',
  clock: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/></svg>',
  calendar: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10v8.5H3z M3 7h10 M5.5 3v3 M10.5 3v3"/></svg>',
  pin: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14z"/><circle cx="8" cy="6.5" r="1.5"/></svg>',
  list: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/></svg>',
  free: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2.5" stroke-dasharray="2.2 2"/></svg>',
  person: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.5" r="2.7"/><path d="M2.8 13.8c.6-2.6 2.7-4.1 5.2-4.1s4.6 1.5 5.2 4.1"/></svg>',
  pencil: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 3l2.5 2.5-7.5 7.5H3v-2.5z"/></svg>',
};

// ── Wer bin ich ─────────────────────────────────────────────────────────────

function token(): string {
  let t = store.get('md:plan-token');
  if (!t || !/^[\w-]{16,64}$/.test(t)) {
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
    t = [...crypto.getRandomValues(new Uint8Array(24))].map(b => abc[b % 64]).join('');
    store.set('md:plan-token', t);
  }
  return t;
}

/** Gleiche Rechnung wie auf dem Server (plans.ts → guestPid). */
async function guestPid(t: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`plan:${t}`));
  return `g${[...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Eigener Name: aus den Einstellungen, sonst der volle Name des Kontos. */
const settingsName = () => store.get('md:name') || account.user?.name || '';

function saveName(name: string) {
  store.set('md:name', name);
  dispatchEvent(new CustomEvent('md:name'));
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function addMinutes(time: string, min: number): string {
  if (!time) return '';
  const [h, m] = time.split(':').map(Number);
  const t = (h * 60 + m + min) % (24 * 60);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** Kurzes Datum für Listen: „Sa 12.12.“ */
const shortDay = (date: string) => {
  if (!date) return '';
  const wd = new Date(`${date}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' }).replace(/\.$/, '');
  return `${wd} ${date.slice(8, 10)}.${date.slice(5, 7)}.`;
};

/** Schmaler Bildschirm (Handy): Leiste unten, Blätter von unten. */
const narrow = () => matchMedia('(max-width: 600px)').matches;

/**
 * Blatt von unten über der Tastatur halten (sonst schiebt sie sich am Handy
 * darüber, wenn man im Blatt tippt).
 */
function aboveKeyboard(d: HTMLDialogElement) {
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => { d.style.marginBottom = `${Math.max(0, innerHeight - vv.height - vv.offsetTop)}px`; };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  d.addEventListener('close', () => { vv.removeEventListener('resize', fit); vv.removeEventListener('scroll', fit); });
}

/** Am Handy die Auswahl des Telefons (Rädchen, Kalender), am Rechner Tippen. */
const touch = () => matchMedia('(pointer: coarse)').matches;

/**
 * Uhrzeit aus Getipptem: „9“ → 09:00, „930“ → 09:30, „1230“ → 12:30,
 * „12:3“ → 12:30. Leer bleibt leer, Unsinn gibt null.
 */
export function parseTime(raw: string): string | null {
  const t = raw.trim();
  if (!t) return '';
  let h: string, m: string;
  const sep = /^(\d{1,2})\D+(\d{0,2})$/.exec(t);
  if (sep) { h = sep[1]; m = sep[2].padEnd(2, '0'); }
  else {
    const d = t.replace(/\D/g, '');
    if (!d || d.length > 4) return null;
    if (d.length <= 2) { h = d; m = '00'; } else { h = d.slice(0, d.length - 2); m = d.slice(-2); }
  }
  return cleanTime(`${h}:${m}`) || null;
}

/**
 * Datum aus Getipptem: „12.12.“, „1212“, „12.12.26“, „12122026“. Ohne Jahr:
 * das Jahr von `base` (bzw. heute), liegt es dann weit zurück, das nächste.
 */
export function parseDate(raw: string, base = ''): string | null {
  const t = raw.trim();
  if (!t) return '';
  let parts = t.split(/\D+/).filter(Boolean);
  if (parts.length === 1) {
    const d = parts[0];
    if (d.length <= 2) parts = [d];
    else if (d.length <= 4) parts = d.length === 3 ? [d.slice(0, 1), d.slice(1)] : [d.slice(0, 2), d.slice(2)];
    else if (d.length === 6 || d.length === 8) parts = [d.slice(0, 2), d.slice(2, 4), d.slice(4)];
    else return null;
  }
  const ref = base || today();
  const day = Number(parts[0]);
  const month = parts[1] ? Number(parts[1]) : Number(ref.slice(5, 7));
  let year = parts[2] ? Number(parts[2].length === 2 ? `20${parts[2]}` : parts[2]) : Number(ref.slice(0, 4));
  const iso = (y: number) => `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (!parts[2] && !base && iso(year) < addDays(today(), -60)) year++;
  const out = iso(year);
  const check = new Date(`${out}T12:00:00Z`);
  if (!cleanDate(out) || check.getUTCDate() !== day || check.getUTCMonth() + 1 !== month) return null;
  return out;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Beim Tippen formatieren, der Doppelpunkt kommt von selbst: „9“ → „09:“,
 * „12“ → „12:“, „123“ → „12:3“, „1230“ → „12:30“. Minuten ab 6 sind Einer.
 */
export function maskTime(raw: string): string {
  const d = raw.replace(/\D/g, '').slice(0, 4);
  if (!d) return '';
  // Stunde einstellig, wenn sie nicht zweistellig sein kann (3–9, oder 24–29).
  const one = /^[3-9]/.test(d) || (d.length >= 2 && Number(d.slice(0, 2)) > 23);
  if (!one && d.length < 2) return d;
  const h = one ? `0${d[0]}` : d.slice(0, 2);
  let m = d.slice(one ? 1 : 2, one ? 3 : 4);
  if (/^[6-9]/.test(m)) m = `0${m[0]}`;
  return `${h}:${m}`;
}

/** Ebenso fürs Datum: „1“ → „1“, „12“ → „12.“, „1212“ → „12.12.“, dann das Jahr. */
export function maskDate(raw: string): string {
  const d = raw.replace(/\D/g, '').slice(0, 8);
  if (!d) return '';
  let i = 0;
  const part = (first: RegExp) => {
    if (i >= d.length) return '';
    if (first.test(d[i])) { i += 1; return `0${d[i - 1]}`; }
    const p = d.slice(i, i + 2);
    i += p.length;
    return p;
  };
  const day = part(/[4-9]/);
  if (day.length < 2) return day;
  const month = part(/[2-9]/);
  if (month.length < 2) return `${day}.${month}`;
  return `${day}.${month}.${d.slice(i, i + 4)}`;
}

/** Uhrzeiten zur Auswahl: alle halbe Stunde. */
const TIMES = Array.from({ length: 48 }, (_, k) => `${String(Math.floor(k / 2)).padStart(2, '0')}:${k % 2 ? '30' : '00'}`);

/**
 * Tippfeld wie ein Zahlenschloss: Reinklicken markiert alles, und steht schon
 * ein fertiger Wert drin, fängt die erste Ziffer neu an (statt anzuhängen).
 */
function freshTyping(i: HTMLInputElement, complete: RegExp) {
  let clicked = false;
  i.addEventListener('mousedown', () => { clicked = document.activeElement !== i; });
  i.addEventListener('focus', () => i.select());
  // Sonst hebt das Loslassen der Maus die Markierung wieder auf.
  i.addEventListener('mouseup', e => { if (clicked) { e.preventDefault(); i.select(); clicked = false; } });
  i.addEventListener('keydown', e => {
    if (/^\d$/.test(e.key) && complete.test(i.value) && i.selectionStart === i.selectionEnd) i.value = '';
  });
}

const showDate = (iso: string) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : '');

/** „Schicht 3“ → „Schicht 4“, sonst derselbe Titel. */
const nextTitle = (t: string) => t.replace(/(\d+)(\D*)$/, (_, n, rest) => `${Number(n) + 1}${rest}`);

/** Text mit Zeilenumbrüchen und klickbaren Links (ohne HTML aus dem Text). */
function richText(text: string, cls: string): HTMLElement {
  const p = el('div', { class: cls });
  for (const [i, line] of text.split('\n').entries()) {
    if (i) p.append(el('br'));
    for (const part of line.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)])/g)) {
      if (/^https?:\/\//.test(part)) p.append(el('a', { href: part, target: '_blank', rel: 'noopener noreferrer' }, part.replace(/^https?:\/\//, '')));
      else if (part) p.append(part);
    }
  }
  return p;
}

const svgIcon = (svg: string) => { const s = el('span', { class: 'pl-ico' }); s.innerHTML = svg; return s; };

function iconButton(svg: string, label: string, onClick: (e: MouseEvent) => void, cls = ''): HTMLButtonElement {
  const b = el('button', { type: 'button', class: `pl-icon ${cls}`.trim(), title: label, 'aria-label': label });
  b.innerHTML = svg;
  b.addEventListener('click', onClick);
  return b;
}

// ── Kleines Fenster direkt am Knopf ─────────────────────────────────────────
// Menüs und Eingaben erscheinen dort, wo man getippt hat. Ein Menü auf dem
// Handy kommt als Blatt von unten (wie die anderen Menüs von md).

let openPop: { close(): void; anchor: HTMLElement } | null = null;

function popover(anchor: HTMLElement, content: HTMLElement, align: 'left' | 'right' = 'left'): () => void {
  if (openPop?.anchor === anchor) { openPop.close(); return () => {}; }
  openPop?.close();
  const box = el('div', { class: 'pl-pop', role: 'dialog' }, content);
  document.body.append(box);
  const r = anchor.getBoundingClientRect();
  const w = box.offsetWidth, h = box.offsetHeight;
  const left = Math.min(Math.max(8, align === 'right' ? r.right - w : r.left), innerWidth - w - 8);
  let top = r.bottom + 6;
  if (top + h > innerHeight - 8 && r.top - h - 6 > 8) top = r.top - h - 6;
  box.style.left = `${left + scrollX}px`;
  box.style.top = `${top + scrollY}px`;
  const outside = (e: PointerEvent) => { const t = e.target as Node; if (!box.contains(t) && !anchor.contains(t)) close(); };
  const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close(); anchor.focus(); } };
  setTimeout(() => addEventListener('pointerdown', outside, true), 0);
  addEventListener('keydown', key, true);
  function close() {
    box.remove();
    removeEventListener('pointerdown', outside, true);
    removeEventListener('keydown', key, true);
    if (openPop?.close === close) openPop = null;
  }
  openPop = { close, anchor };
  return close;
}

function popMenu(anchor: HTMLElement, items: [string, () => void, string?][]) {
  if (matchMedia('(max-width: 600px)').matches) { menu('right', items); return; }
  const list = el('div', { class: 'pl-pop-menu' });
  const close = popover(anchor, list, 'right');
  for (const [label, run, cls] of items) {
    const b = el('button', { type: 'button', class: cls || '' }, label);
    b.addEventListener('click', () => { close(); run(); });
    list.append(b);
  }
  list.querySelector('button')?.focus();
}

/** Ein Feld mit Knopf im Fenster am Knopf (Name eintragen, Namen ändern). */
function popForm(anchor: HTMLElement, opts: { value: string; placeholder: string; button: string; submit: (v: string) => void }) {
  const input = el('input', { type: 'text', value: opts.value, placeholder: opts.placeholder, autocomplete: 'name', maxlength: '60', 'aria-label': opts.placeholder }) as HTMLInputElement;
  const form = el('form', { class: 'pl-pop-form' }, input, el('button', { type: 'submit', class: 't boxed' }, opts.button));
  const close = popover(anchor, form);
  form.addEventListener('submit', e => {
    e.preventDefault();
    const v = cleanName(input.value);
    if (!v) { input.focus(); return; }
    close();
    opts.submit(v);
  });
  setTimeout(() => { input.focus(); input.select(); }, 20);
}

/** Kommentar schreiben, im Fenster am Knopf. Enter schickt ab, Umschalt+Enter macht eine neue Zeile. */
function popComment(anchor: HTMLElement, submit: (text: string) => void) {
  const area = el('textarea', { rows: '3', placeholder: 'Kommentar', maxlength: String(MAX_COMMENT), 'aria-label': 'Kommentar' }) as HTMLTextAreaElement;
  const form = el('form', { class: 'pl-pop-form pl-pop-comment' }, area, el('button', { type: 'submit', class: 't boxed' }, 'Senden'));
  const close = popover(anchor, form, 'right');
  const send = () => { const t = area.value.trim(); if (!t) { area.focus(); return; } close(); submit(t); };
  form.addEventListener('submit', e => { e.preventDefault(); send(); });
  area.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  setTimeout(() => area.focus(), 20);
}

// ── Mit KI erstellen ────────────────────────────────────────────────────────

/**
 * Prompt zum Kopieren für den eigenen KI-Assistenten: neuen Plan anlegen
 * (per MCP bzw. API), oder mit `edit` einen bestehenden ändern. Dann steht
 * der Planungs-Link drin (der gibt Bearbeitungsrechte, darum nur für Planer).
 */
export function aiPrompt(edit?: { id: string; key: string; empty: boolean }) {
  const live = location.hostname === 'md.veerka.mp';
  const mcp = live ? 'https://plan.veerka.mp/mcp' : `${location.origin}/mcp`;
  const guide = `${location.origin}/llms.txt`;
  const link = edit && `${live ? `https://plan.veerka.mp/${encodeURIComponent(edit.id)}` : `${location.origin}/plan/${encodeURIComponent(edit.id)}`}#edit=${edit.key}`;
  const text = edit
    ? `Ändere für mich diesen Dienstplan auf md.veerka.mp:
${link}

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung). Lies den Plan mit get_plan, ändere ihn mit edit_plan (der Link oben enthält den Schlüssel).
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Shift plans“ (GET und PATCH ${location.origin}/api/plans/${encodeURIComponent(edit.id)}, Schlüssel im Header X-Edit-Key: ${edit.key}).

Lass bestehende Eintragungen stehen, wenn ich nichts anderes sage. Sag mir danach kurz, was du geändert hast.

${edit.empty ? 'Lege an' : 'Ändere'}: `
    : `Lege für mich einen Dienstplan auf md.veerka.mp an.

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung), Werkzeug create_plan.
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Shift plans“ (POST ${location.origin}/api/plans).

Gib mir danach den Planungs-Link (editUrl) und den Link zum Eintragen (url).

Der Plan: `;
  const area = el('textarea', { class: 'pl-ai-text', rows: '12', spellcheck: 'false', 'aria-label': 'Prompt' }) as HTMLTextAreaElement;
  area.value = text;
  const copy = el('button', { type: 'button', class: 't boxed' }, 'Prompt kopieren');
  const body = el('div', { class: 'pl-ai' }, area, el('div', { class: 'pl-ai-foot' }, copy));
  dialog(edit && !edit.empty ? 'Mit KI bearbeiten' : 'Mit KI erstellen', body);
  copy.addEventListener('click', async () => {
    const ok = await navigator.clipboard.writeText(area.value).then(() => true, () => false);
    if (!ok) { area.select(); return; }
    copy.textContent = 'Kopiert';
    setTimeout(() => (copy.textContent = 'Prompt kopieren'), 1500);
  });
  setTimeout(() => { area.focus(); area.setSelectionRange(area.value.length, area.value.length); }, 30);
}

export function mountPlan(o: PlanOptions): PlanHandle {
  // ── Daten ─────────────────────────────────────────────────────────────────

  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  const myColor = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
  const myToken = token();
  let myPids: string[] = o.planMe ? [o.planMe] : [];
  guestPid(myToken).then(p => { myPids = [...myPids, p]; render(); });
  let myName = settingsName();

  let canEdit = o.editable;
  let created = o.exists;
  let creating: Promise<boolean> | null = null;
  const viewKey = `md:plan-view:${o.id}`;
  /** Planer: Plan bauen („plan“) oder ansehen wie alle anderen („sign“). */
  let view: 'plan' | 'sign' = (store.get(viewKey) as 'plan' | 'sign') || 'plan';
  let filter: 'all' | 'free' | 'mine' = 'all';
  let peers: Peer[] = [];
  let pending = false;
  let destroyed = false;
  /** Gerade unterwegs: Knöpfe sperren, bis die Antwort da ist. */
  const busy = new Set<string>();
  /** Antworten auf Umfragen, die noch beim Server sind (sonst springt die Auswahl beim schnellen Tippen zurück). */
  const localPicks = new Map<string, { picks: Record<string, Pick>; n: number }>();
  /** Planen: aufgeklappte Notizen bzw. Uhrzeitfelder, die noch leer sind. */
  const opened = new Set<string>();
  /** Per Enter angefügte Aufgaben bzw. Antworten: bleiben sie leer, verschwinden sie wieder. */
  const fresh = new Set<string>();

  /** Neues Feld nach Enter: leer verlassen (oder noch mal Enter) nimmt es wieder weg. */
  function optional(input: HTMLInputElement | HTMLTextAreaElement, key: string, remove: () => void): boolean {
    if (!fresh.has(key)) return false;
    const drop = () => { if (fresh.delete(key) && !input.value.trim()) change(remove); };
    input.addEventListener('blur', () => { if (!rendering && input.isConnected) drop(); });
    input.addEventListener('input', () => { if (input.value.trim()) fresh.delete(key); });
    return true;
  }

  const planning = () => canEdit && view === 'plan';
  const setAwareness = () => awareness.setLocalStateField('user', canEdit ? { name: myName || 'Planer', color: myColor } : null);
  setAwareness();

  // Erst den Stand aus dem Browser laden, dann verbinden: So geht nichts
  // davon als „Änderung“ an den Server (Teilnehmer dürfen nichts schreiben).
  const idb = new IndexeddbPersistence(`md:${o.id}`, ydoc);
  let provider: Provider | null = null;
  const local = idb.whenSynced.then(() => {
    if (destroyed) return;
    provider = new Provider(ydoc, awareness, o.wsUrl, {
      status: () => report(),
      synced: () => { report(); render(); },
      notice: n => o.onNotice(n),
      pending: p => { pending = p; report(); },
    });
    if (created) provider.connect();
    render();
  });

  awareness.on('change', () => {
    const list: Peer[] = [];
    awareness.getStates().forEach((s, id) => {
      if (id === ydoc.clientID || !s.user) return;
      list.push({ name: s.user.name, color: s.user.color, id });
    });
    peers = list;
    report();
  });

  function report() {
    o.onStatus({ status: provider?.status ?? 'connecting', synced: !!provider?.synced, pending, peers });
  }

  ydoc.on('afterTransaction', (tr: Y.Transaction) => {
    if (tr.origin === TYPING) { o.onTitle(planMeta(ydoc).title); return; }
    scheduleRender();
  });

  /** Ändern als Planer: legt den Plan beim ersten Mal an. */
  async function change(fn: () => void, origin: string = LOCAL) {
    if (!canEdit) return;
    if (!created) {
      creating ??= o.ensureCreated();
      if (!(await creating)) { creating = null; return; }
      created = true;
    }
    ydoc.transact(fn, origin);
  }

  /** Eintragen, Austragen, Abstimmen: geht über den Server (der prüft freie Plätze). */
  async function act(body: Record<string, unknown>, key: string, asPlanner = false): Promise<Record<string, unknown> | null> {
    if (!created) return null;
    if (!navigator.onLine) { o.toast('Offline. Eintragen geht nur mit Verbindung.'); return null; }
    busy.add(key);
    render();
    try {
      const res = await fetch(`/api/plans/${encodeURIComponent(o.id)}/act`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(asPlanner ? o.auth() : {}) },
        body: JSON.stringify({ ...body, token: myToken }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { o.toast(data.error || 'Ging nicht.'); return null; }
      return data;
    } catch {
      o.toast('Keine Verbindung.');
      return null;
    } finally {
      busy.delete(key);
      render();
    }
  }

  function setMyName(name: string) {
    myName = name;
    saveName(name);
    setAwareness();
  }

  /** Name für Umfragen: gemerkt oder einmal fragen (am Knopf). */
  function withName(anchor: HTMLElement, run: (name: string) => void) {
    if (myName) { run(myName); return; }
    popForm(anchor, { value: '', placeholder: 'Dein Name', button: 'Weiter', submit: n => { setMyName(n); run(n); } });
  }

  /**
   * Freien Platz angetippt: Name steht schon drin (der eigene, solange man in
   * dieser Schicht noch nicht steht), ändern heißt jemand anderen eintragen.
   */
  function signup(anchor: HTMLElement, shift: string, task: string, mineHere: boolean) {
    popForm(anchor, {
      value: mineHere ? '' : myName,
      placeholder: mineHere || myName ? 'Name' : 'Dein Name',
      button: 'Eintragen',
      submit: name => {
        // Noch kein eigener Name: der erste Eintrag ist man selbst.
        if (!myName && !mineHere) setMyName(name);
        const other = mineHere || name.toLowerCase() !== myName.toLowerCase();
        act({ type: 'signup', block: shift, task, name, other }, `t:${shift}|${task}`);
      },
    });
  }

  /**
   * Handy: Blatt von unten. Ein Tippen trägt einen selbst ein; darunter, wen
   * man hier schon eingetragen hat (ein Tippen), und ein Feld für andere.
   */
  function signSheet(s: PlanShift, t: PlanTask, mineHere: boolean) {
    // Wer in dieser Schicht schon steht (auch bei einer anderen Aufgabe), geht nicht noch mal.
    const taken = new Set(planSignups(ydoc).filter(x => x.block === s.id).map(x => x.name.toLowerCase()));
    const body = el('div', { class: 'pl-sheet' });
    const when = [shortDay(s.date), timeRange(s), isNight(s.start) ? 'nachts' : ''].filter(Boolean).join(' · ');
    if (when) body.append(el('p', { class: 'pl-sheet-when' }, when));
    const d = dialog([t.name, s.title].filter(Boolean).join(' · ') || 'Eintragen', body);
    d.classList.add('pl-sheet-dlg');
    aboveKeyboard(d);
    const go = async (name: string) => {
      d.close();
      if (!myName && !mineHere) setMyName(name);
      const other = mineHere || name.toLowerCase() !== myName.toLowerCase();
      const res = await act({ type: 'signup', block: s.id, task: t.id, name, other }, `t:${s.id}|${t.id}`);
      if (res) navigator.vibrate?.(12);
    };
    if (myName && !mineHere && !taken.has(myName.toLowerCase())) {
      const me = el('button', { type: 'button', class: 'pl-sheet-me' }, el('span', {}, 'Mich eintragen'), el('span', { class: 'pl-sheet-name' }, myName));
      me.addEventListener('click', () => go(myName));
      body.append(me);
    }
    const known = [...new Set(planSignups(ydoc).filter(x => x.by && isMine(x.by)).map(x => x.name))].filter(n => !taken.has(n.toLowerCase()));
    if (known.length) {
      const row = el('div', { class: 'pl-sheet-known' });
      for (const n of known.slice(0, 8)) {
        const b = el('button', { type: 'button' }, n);
        b.addEventListener('click', () => go(n));
        row.append(b);
      }
      body.append(row);
    }
    const input = el('input', { type: 'text', placeholder: myName ? 'Andere Person' : 'Dein Name', autocomplete: 'name', maxlength: '60', enterkeyhint: 'done', 'aria-label': myName ? 'Andere Person' : 'Dein Name' }) as HTMLInputElement;
    const form = el('form', { class: 'pl-sheet-form' }, input, el('button', { type: 'submit', class: 't boxed' }, 'Eintragen'));
    form.addEventListener('submit', e => {
      e.preventDefault();
      const v = cleanName(input.value);
      if (!v) { input.focus(); return; }
      go(v);
    });
    body.append(form);
    // Ohne Namen gleich tippen; sonst keine Tastatur, die das Blatt verdeckt.
    if (!myName) setTimeout(() => input.focus(), 30);
  }

  async function unsign(s: Signup, asPlanner = false) {
    if (asPlanner && !(await ask(`${s.name} austragen?`, '', 'Austragen'))) return;
    await act({ type: 'unsign', signup: s.id }, `s:${s.id}`, asPlanner);
  }

  /** Eigenen Namen ändern: in den Einstellungen und an allen eigenen Einträgen dieses Plans. */
  function rename(anchor: HTMLElement) {
    popForm(anchor, {
      value: myName, placeholder: 'Dein Name', button: 'Ändern',
      submit: name => {
        if (name === myName) return;
        setMyName(name);
        act({ type: 'rename', name }, 'rename');
      },
    });
  }

  /** Umfrage: für wen man gerade abstimmt (fehlt: für sich selbst). pid fehlt, solange die Antwort neu ist. */
  const proxy = new Map<string, { name: string; pid?: string }>();
  const voterKey = (p: PlanPoll) => { const x = proxy.get(p.id); return x ? x.pid || `new:${x.name}` : 'me'; };
  const currentVote = (p: PlanPoll) => {
    const x = proxy.get(p.id);
    if (!x) return myVote(p);
    return x.pid ? votesOf(ydoc, p.id).find(v => v.pid === x.pid) : undefined;
  };

  function vote(anchor: HTMLElement, p: PlanPoll, option: string) {
    const x = proxy.get(p.id);
    const go = async (name: string) => {
      const lk = `${p.id}|${voterKey(p)}`;
      const cur = localPicks.get(lk)?.picks ?? currentVote(p)?.picks ?? {};
      const next: Record<string, Pick> = { ...cur };
      // Antippen schaltet weiter: nichts → ja → (vielleicht →) nichts.
      const now = cur[option];
      if (!now) next[option] = 1;
      else if (now === 1 && p.maybe) next[option] = 2;
      else delete next[option];
      if (!p.multi && next[option] === 1) for (const k of Object.keys(next)) if (k !== option && next[k] === 1) delete next[k];
      const entry = { picks: next, n: (localPicks.get(lk)?.n ?? 0) + 1 };
      localPicks.set(lk, entry);
      render();
      // Für jemand anderen: erst neu anlegen, danach diese Antwort ändern (falls es sie noch gibt).
      const exists = x?.pid && votesOf(ydoc, p.id).some(v => v.pid === x.pid);
      const extra = !x ? {} : exists ? { target: x.pid } : { other: true };
      const res = await act({ type: 'vote', block: p.id, name, picks: next, ...extra }, `v:${p.id}`);
      if (x && res && typeof res.id === 'string') {
        x.pid = res.id;
        localPicks.delete(lk);
      }
      const latest = localPicks.get(lk);
      if (latest && (latest.n === entry.n || !res)) localPicks.delete(lk);
      render();
    };
    if (x) go(x.name); else withName(anchor, go);
  }

  const isMine = (pid: string) => myPids.includes(pid);
  const myVote = (p: PlanPoll) => votesOf(ydoc, p.id).find(v => isMine(v.pid));

  // ── Darstellung ───────────────────────────────────────────────────────────

  const root = el('div', { class: 'plan' });
  o.parent.append(root);

  // Neu zeichnen ersetzt die Knöpfe. Zwischen Drücken und Loslassen darf das
  // nicht passieren, sonst geht der Klick verloren: dann bis danach warten.
  let renderQueued = false;
  let pointerDown = false;
  let deferred = false;
  root.addEventListener('pointerdown', () => { pointerDown = true; }, true);
  const release = () => {
    pointerDown = false;
    if (deferred) { deferred = false; setTimeout(scheduleRender, 0); }
  };
  addEventListener('pointerup', release, true);
  addEventListener('pointercancel', release, true);
  function scheduleRender() {
    if (pointerDown) { deferred = true; return; }
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; if (pointerDown) deferred = true; else render(); });
  }

  let rendering = false;

  /** Neu zeichnen, ohne dem Tippenden Fokus und Cursor zu nehmen. */
  function render() {
    if (destroyed) return;
    const active = document.activeElement as HTMLInputElement | null;
    const focusKey = active && root.contains(active) ? active.dataset.f : undefined;
    const sel = focusKey && 'selectionStart' in active! ? [active!.selectionStart, active!.selectionEnd] : null;
    // Getipptes, das noch nicht im Plan steht (Uhrzeit, Datum, neue Person): nicht verlieren.
    const keep = focusKey && active!.dataset.keep !== undefined ? active!.value : null;
    const scrollY = window.scrollY;

    const meta = planMeta(ydoc);
    o.onTitle(meta.title);
    root.classList.toggle('planning', planning());
    root.classList.remove('has-tabbar', 'tabbar-filter');
    // Beim Ersetzen meldet der Browser „Feld verlassen“: das zählt nicht.
    rendering = true;
    // Offene Uhrzeit-Auswahl am Feld mit dem Fokus: danach wieder auf.
    const relist = focusKey && openPop?.anchor.contains(active) ? focusKey : null;
    root.replaceChildren(header(meta), ...body(meta));
    // Fenster an einem Knopf, den es nicht mehr gibt: zu.
    if (openPop && !openPop.anchor.isConnected) openPop.close();
    if (relist) listOnFocus = relist;

    if (focusKey) {
      const again = root.querySelector<HTMLInputElement>(`[data-f="${CSS.escape(focusKey)}"]`);
      if (again) {
        if (keep !== null && again.dataset.keep !== undefined) again.value = keep;
        again.focus({ preventScroll: true });
        if (sel && again.setSelectionRange && again.type !== 'date' && again.type !== 'time' && again.type !== 'number') {
          try { again.setSelectionRange(sel[0], sel[1]); } catch { /* egal */ }
        }
      }
    }
    rendering = false;
    if (relist && listOnFocus === relist) listOnFocus = null;
    if (Math.abs(window.scrollY - scrollY) > 1) window.scrollTo(0, scrollY);
  }

  /** Eingabefeld, das beim Tippen direkt in den Plan schreibt. */
  function field(key: string, value: string, write: (v: string) => void, attrs: Record<string, string> = {}, multiline = false): HTMLInputElement | HTMLTextAreaElement {
    const input = multiline
      ? el('textarea', { rows: '1', ...attrs }) as HTMLTextAreaElement
      : el('input', { type: 'text', ...attrs }) as HTMLInputElement;
    input.value = value;
    input.dataset.f = key;
    const grow = () => { if (multiline) { input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; } };
    input.addEventListener('input', () => { grow(); change(() => write(input.value), TYPING); });
    // Beim Verlassen neu zeichnen (beim Tippen nicht, das nähme den Fokus).
    input.addEventListener('change', scheduleRender);
    if (multiline) requestAnimationFrame(grow);
    return input;
  }

  function header(meta: ReturnType<typeof planMeta>): HTMLElement {
    const h = el('header', { class: 'pl-head' });
    if (canEdit) {
      const tabs = el('div', { class: 'pl-tabs', role: 'tablist', 'aria-label': 'Ansicht' });
      for (const [v, label] of [['plan', 'Planen'], ['sign', 'Eintragen']] as const) {
        const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(view === v) }, label);
        b.addEventListener('click', () => { view = v; store.set(viewKey, v); render(); });
        tabs.append(b);
      }
      h.append(tabs);
    }
    if (planning()) {
      h.append(
        field('meta:title', meta.title, v => setMeta(ydoc, { title: v }), { class: 'pl-title-input', placeholder: 'Titel', 'aria-label': 'Titel', maxlength: '120' }),
        field('meta:info', meta.info, v => setMeta(ydoc, { info: v }), { class: 'pl-info-input', placeholder: 'Beschreibung, Ort, Treffpunkt …', 'aria-label': 'Beschreibung' }, true),
      );
      if (meta.closed) h.append(el('p', { class: 'pl-closed' }, 'Eintragen geschlossen'));
      // Ältere Pläne hatten ein eigenes Feld „Ort“: wandert in die Beschreibung.
      if (meta.place) queueMicrotask(() => change(() => setMeta(ydoc, { info: `${meta.place}\n${meta.info}`.trim(), place: '' })));
      return h;
    }
    h.append(el('h1', { class: 'pl-title' }, meta.title || (created ? 'Dienstplan' : 'Neuer Dienstplan')));
    // Ort gibt es nur noch bei älteren Plänen (heute steht er in der Beschreibung).
    if (meta.place) h.append(el('p', { class: 'pl-place-text' }, svgIcon(ICON.pin), meta.place));
    if (meta.info.trim()) h.append(richText(meta.info.trim(), 'pl-info'));
    return h;
  }

  function body(meta: ReturnType<typeof planMeta>): HTMLElement[] {
    const blocks = planBlocks(ydoc);
    const byTask = signupsByTask(ydoc);
    const out: HTMLElement[] = [];
    const shifts = blocks.filter((b): b is PlanShift => b.type === 'shift');
    const polls = blocks.filter((b): b is PlanPoll => b.type === 'poll');
    const now = today();
    const byGroup = meta.group === 'task';

    if (!planning()) {
      // Überblick und Filter.
      let places = 0, taken = 0;
      for (const s of shifts) for (const t of s.tasks) { places += t.need; taken += Math.min(t.need, byTask.get(`${s.id}|${t.id}`)?.length || 0); }
      const mine = shifts.filter(s => [...s.tasks].some(t => byTask.get(`${s.id}|${t.id}`)?.some(x => isMine(x.pid))));
      const bits = [shifts.length ? `${shifts.length} ${shifts.length === 1 ? 'Schicht' : 'Schichten'}` : '', places ? `${places - taken} von ${places} Plätzen frei` : ''].filter(Boolean);
      const bar = el('div', { class: 'pl-bar' });
      if (bits.length || meta.closed) bar.append(el('span', { class: 'pl-stats' }, [...bits, meta.closed ? 'Eintragen geschlossen' : ''].filter(Boolean).join(' · ')));
      if (shifts.length) {
        const seg = el('div', { class: 'pl-filter', role: 'radiogroup', 'aria-label': 'Filter' });
        for (const [v, label] of [['all', 'Alle'], ['free', 'Frei'], ['mine', mine.length ? `Meine (${mine.length})` : 'Meine']] as const) {
          const b = el('button', { type: 'button', role: 'radio', 'aria-checked': String(filter === v) }, label);
          b.addEventListener('click', () => { filter = v; render(); });
          seg.append(b);
        }
        bar.append(seg);
      }
      if (myName && (mine.length || polls.some(p => myVote(p)))) {
        const who = el('button', { type: 'button', class: 'pl-me', title: 'Namen ändern' }, `Du: ${myName}`);
        who.addEventListener('click', () => rename(who));
        bar.append(who);
      }
      if (bar.childNodes.length) out.push(bar);
    }

    // Umfragen oben.
    if (polls.length && (planning() || filter === 'all')) {
      out.push(el('h2', { class: 'pl-day' }, polls.length === 1 ? 'Umfrage' : 'Umfragen'));
      for (const p of polls) out.push(planning() ? pollEditor(p) : pollCard(p));
    }

    let shown = 0;
    if (byGroup) {
      // Nach Aufgabe: Grill mit seinen Zeiten, dann Theke …
      for (const g of taskGroups(ydoc)) {
        if (planning()) { out.push(groupEditor(g, byTask)); shown++; continue; }
        const slots = g.slots.filter(({ shift, task }) => {
          const list = byTask.get(`${shift.id}|${task.id}`) || [];
          const past = !!shift.date && shift.date < now;
          if (filter === 'free') return list.length < task.need && !past;
          if (filter === 'mine') return list.some(x => isMine(x.pid));
          return true;
        });
        if (!slots.length) continue;
        out.push(el('h2', { class: 'pl-day' }, g.name || 'Ohne Aufgabe'));
        for (const { shift, task } of slots) { out.push(slotCard(shift, task, byTask, !!shift.date && shift.date < now)); shown++; }
      }
    } else {
      // Nach Zeit: Tage, darin die Schichten.
      let day: string | null = null;
      for (const s of shifts) {
        const free = s.tasks.some(t => (byTask.get(`${s.id}|${t.id}`)?.length || 0) < t.need);
        const mine = s.tasks.some(t => byTask.get(`${s.id}|${t.id}`)?.some(x => isMine(x.pid)));
        const past = !!s.date && s.date < now;
        if (!planning() && filter === 'free' && (!free || past)) continue;
        if (!planning() && filter === 'mine' && !mine) continue;
        if (s.date !== day) {
          day = s.date;
          out.push(el('h2', { class: `pl-day${past ? ' past' : ''}` }, dayLabel(s.date, !!s.date && s.date.slice(0, 4) !== now.slice(0, 4))));
        }
        out.push(planning() ? shiftEditor(s, byTask) : shiftCard(s, byTask, past));
        shown++;
      }
    }

    if (planning()) {
      // Handy: + unten rechts (mit dem Daumen), fragt Schicht oder Umfrage.
      const fab: HTMLButtonElement = el('button', { type: 'button', class: 'pl-fab', title: 'Hinzufügen', 'aria-label': 'Hinzufügen' });
      fab.innerHTML = ICON.plus;
      fab.addEventListener('click', () => popMenu(fab, [
        [byGroup ? 'Neue Aufgabe' : 'Neue Schicht', () => (byGroup ? newGroup() : newShift(shifts[shifts.length - 1]))],
        ['Neue Umfrage', () => change(() => { const id = addPoll(ydoc, { options: ['', ''] }); focusLater(`${id}:title`); })],
      ]));
      out.push(fab);
      const add = el('div', { class: 'pl-add' });
      const addS = el('button', { type: 'button', class: 't boxed' }, byGroup ? '+ Aufgabe' : '+ Schicht');
      addS.addEventListener('click', () => (byGroup ? newGroup() : newShift(shifts[shifts.length - 1])));
      const addP = el('button', { type: 'button', class: 't boxed' }, '+ Umfrage');
      addP.addEventListener('click', () => change(() => { const id = addPoll(ydoc, { options: ['', ''] }); focusLater(`${id}:title`); }));
      add.append(addS, addP);
      out.push(add);
    } else if (!shown && !(polls.length && filter === 'all')) {
      out.push(el('p', { class: 'pl-empty' }, filter === 'mine' ? 'Du hast dich noch nirgends eingetragen.' : filter === 'free' ? 'Alles belegt.' : 'Noch keine Schichten.'));
    }
    const bar = tabBar(shifts, byTask);
    if (bar) out.push(bar);
    return out;
  }

  /**
   * Handy: Leiste unten, mit dem Daumen erreichbar. Planer wechseln dort
   * zwischen Eintragen und Planen (der Filter bleibt oben); alle anderen
   * haben dort den Filter Alle · Frei · Meine.
   */
  function tabBar(shifts: PlanShift[], byTask: Map<string, Signup[]>): HTMLElement | null {
    if (!shifts.length && !canEdit) return null;
    const now = today();
    let free = 0, mine = 0;
    for (const s of shifts) {
      const past = !!s.date && s.date < now;
      for (const t of s.tasks) {
        const list = byTask.get(`${s.id}|${t.id}`) || [];
        if (!past) free += Math.max(0, t.need - list.length);
        mine += list.filter(x => isMine(x.pid)).length;
      }
    }
    const nav = el('nav', { class: 'pl-tabbar', role: 'tablist', 'aria-label': 'Ansicht' });
    const tab = (key: string, label: string, icon: string, count: number, on: boolean, run: () => void) => {
      const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(on) }, svgIcon(icon), el('span', { class: 'pl-tab-label' }, label, count ? el('span', { class: 'pl-tab-count' }, String(count)) : ''));
      b.dataset.tab = key;
      b.addEventListener('click', () => { if (on) { scrollTo({ top: 0, behavior: 'smooth' }); return; } run(); render(); scrollTo({ top: 0 }); });
      nav.append(b);
    };
    if (canEdit) {
      const sign = !planning();
      const set = (v: typeof view) => () => { view = v; store.set(viewKey, v); };
      tab('sign', 'Eintragen', ICON.list, 0, sign, set('sign'));
      tab('plan', 'Planen', ICON.pencil, 0, !sign, set('plan'));
    } else {
      const pick = (f: typeof filter) => () => { filter = f; };
      tab('all', 'Alle', ICON.list, 0, filter === 'all', pick('all'));
      tab('free', 'Frei', ICON.free, free, filter === 'free', pick('free'));
      tab('mine', 'Meine', ICON.person, mine, filter === 'mine', pick('mine'));
      root.classList.add('tabbar-filter');
    }
    root.classList.add('has-tabbar');
    return nav;
  }

  let focusTarget: string | null = null;
  function focusLater(key: string, scroll = true) {
    focusTarget = key;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const t = focusTarget && root.querySelector<HTMLInputElement>(`[data-f="${CSS.escape(focusTarget)}"]`);
      focusTarget = null;
      if (!t) return;
      t.focus();
      if (scroll) t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      // Am Handy gleich die Auswahl des Telefons öffnen.
      if (t.type === 'time' || t.type === 'date') { try { t.showPicker?.(); } catch { /* nicht überall erlaubt */ } }
    }));
  }

  /** Nächste Zeit nach einer Schicht: beginnt, wo sie endet, gleiche Länge. */
  const following = (last: PlanShift) => {
    const len = minutes(last.start, last.end);
    const start = last.end || last.start;
    return { date: last.date, start, end: len && start ? addMinutes(start, len) : '' };
  };

  /** Neue Schicht: schließt an die letzte an (gleicher Tag, gleiche Länge, gleiche Aufgaben). */
  function newShift(last?: PlanShift) {
    change(() => {
      const id = last
        ? duplicateShift(ydoc, last.id, { title: last.title ? nextTitle(last.title) : '', ...following(last), note: '' })
        : addShift(ydoc, { title: 'Schicht 1', date: today(), need: 1 });
      if (id) focusLater(`${id}:title`);
    });
  }

  /** Nach Aufgabe: neue Aufgabe (eine erste Schicht mit dieser Aufgabe). */
  function newGroup() {
    change(() => {
      const last = planBlocks(ydoc).filter((b): b is PlanShift => b.type === 'shift')[0];
      const id = addShift(ydoc, { date: last?.date || today(), tasks: [{ name: '', need: 1 }] });
      if (id) focusLater('group::name');
    });
  }

  /** Nach Aufgabe: weitere Zeit für diese Aufgabe, im Anschluss an die letzte. */
  function newSlot(g: TaskGroup) {
    const last = g.slots[g.slots.length - 1];
    change(() => {
      const id = addShift(ydoc, { ...(last ? following(last.shift) : { date: today() }), tasks: [{ name: g.name, need: last?.task.need ?? 1 }] });
      if (id) focusLater(`${id}:start`, false);
    });
  }

  // ── Bausteine ─────────────────────────────────────────────────────────────

  /** Eingetragene und freie Plätze einer Aufgabe (zum Eintragen). */
  function peopleRow(s: PlanShift, t: PlanTask, byTask: Map<string, Signup[]>, mineHere: boolean): HTMLElement {
    const closed = planMeta(ydoc).closed;
    const list = byTask.get(`${s.id}|${t.id}`) || [];
    const people = el('div', { class: 'pl-people' });
    for (const x of list) {
      const mine = isMine(x.pid);
      const added = !!x.by && isMine(x.by);
      const slot = el('span', { class: `pl-slot${mine ? ' me' : ''}` }, x.name);
      if ((mine || added) && !closed) slot.append(iconButton(ICON.x, mine ? 'Austragen' : `${x.name} austragen`, () => unsign(x), busy.has(`s:${x.id}`) ? 'busy' : ''));
      else if (canEdit) slot.append(iconButton(ICON.x, `${x.name} austragen`, () => unsign(x, true), 'quiet'));
      people.append(slot);
    }
    const freeN = t.need - list.length;
    if (freeN > 0) {
      const key = `t:${s.id}|${t.id}`;
      const show = Math.min(freeN, 3);
      for (let i = 0; i < show; i++) {
        const label = i === show - 1 && freeN > show ? `frei +${freeN - show + 1}` : 'frei';
        const b = el('button', { type: 'button', class: 'pl-slot free' }, label);
        if (closed) b.disabled = true;
        else {
          b.title = 'Eintragen';
          b.disabled = busy.has(key);
          b.addEventListener('click', () => (narrow() ? signSheet(s, t, mineHere) : signup(b, s.id, t.id, mineHere)));
        }
        people.append(b);
      }
    }
    return people;
  }

  /** Kommentare unter einer Karte: klein, mit Name; eigene (Planer: alle) löschbar. */
  function commentList(block: string): HTMLElement | '' {
    const list = commentsOf(ydoc, block);
    if (!list.length) return '';
    const box = el('div', { class: 'pl-comments' });
    for (const c of list) {
      const row = el('div', { class: 'pl-comment' }, el('b', {}, c.name), ' ', el('span', {}, c.text), el('span', { class: 'pl-comment-at' }, ago(c.at)));
      if (isMine(c.pid)) row.append(iconButton(ICON.x, 'Kommentar löschen', () => act({ type: 'uncomment', comment: c.id }, `c:${c.id}`), 'quiet'));
      else if (canEdit) row.append(iconButton(ICON.x, 'Kommentar löschen', async () => { if (await ask('Kommentar löschen?', '', 'Löschen')) act({ type: 'uncomment', comment: c.id }, `c:${c.id}`, true); }, 'quiet'));
      box.append(row);
    }
    return box;
  }

  function comment(anchor: HTMLElement, block: string) {
    withName(anchor, name => popComment(anchor, text => act({ type: 'comment', block, name, text }, `k:${block}`)));
  }

  /** ⋯ an Karten zum Eintragen: Kommentieren (und bei Umfragen: für weitere Person). */
  function cardMore(block: string, extra: [string, (b: HTMLElement) => void][] = []): HTMLElement {
    const b: HTMLButtonElement = iconButton(ICON.more, 'Mehr', () => popMenu(b, [
      ...extra.map(([label, run]) => [label, () => run(b)] as [string, () => void]),
      ['Kommentieren', () => comment(b, block)],
    ]), 'quiet pl-card-more');
    return b;
  }

  /** Planen: Nach oben / Nach unten, nur wo es geht. */
  function moveItems(index: number, count: number, move: (dir: number) => void): [string, () => void][] {
    const items: [string, () => void][] = [];
    if (index > 0) items.push(['Nach oben', () => move(-1)]);
    if (index < count - 1) items.push(['Nach unten', () => move(1)]);
    return items;
  }

  /** Uhrzeit wie „15:00–17:30“, nachts mit Hinweis (das Datum ist der Veranstaltungstag). */
  const whenText = (s: PlanShift) => el('span', { class: 'pl-time' }, timeRange(s) || 'Ganztägig', isNight(s.start) ? el('span', { class: 'pl-night' }, 'nachts') : '');

  // ── Schicht: Ansicht zum Eintragen ────────────────────────────────────────

  function shiftCard(s: PlanShift, byTask: Map<string, Signup[]>, past: boolean): HTMLElement {
    let need = 0, have = 0;
    for (const t of s.tasks) { need += t.need; have += Math.min(t.need, byTask.get(`${s.id}|${t.id}`)?.length || 0); }
    const mineHere = s.tasks.some(t => byTask.get(`${s.id}|${t.id}`)?.some(x => isMine(x.pid)));
    const card = el('section', { class: `pl-card pl-shift${have >= need ? ' full' : ''}${mineHere ? ' mine' : ''}${past ? ' past' : ''}` });
    const len = duration(minutes(s.start, s.end));
    card.append(el('div', { class: 'pl-card-head' },
      el('div', { class: 'pl-when' }, whenText(s), len ? el('span', { class: 'pl-len' }, len) : ''),
      el('h3', {}, s.title || 'Schicht'),
      el('span', { class: 'pl-head-end' }, el('span', { class: 'pl-count', title: `${have} von ${need} Plätzen belegt` }, `${have}/${need}`), cardMore(s.id)),
    ));
    if (s.note.trim()) card.append(richText(s.note.trim(), 'pl-note'));
    const single = s.tasks.length === 1 && !s.tasks[0].name;
    const rows = el('div', { class: 'pl-tasks' });
    for (const t of s.tasks) {
      rows.append(el('div', { class: single ? 'pl-task single' : 'pl-task' }, single ? '' : el('span', { class: 'pl-task-name' }, t.name || 'Aufgabe'), peopleRow(s, t, byTask, mineHere)));
    }
    card.append(rows, commentList(s.id));
    return card;
  }

  /** Nach Aufgabe: eine Zeile pro Zeit (Tag, Uhrzeit, Plätze). */
  function slotCard(s: PlanShift, t: PlanTask, byTask: Map<string, Signup[]>, past: boolean): HTMLElement {
    const list = byTask.get(`${s.id}|${t.id}`) || [];
    const mineHere = s.tasks.some(x => byTask.get(`${s.id}|${x.id}`)?.some(y => isMine(y.pid)));
    const card = el('section', { class: `pl-card pl-slot-card${list.length >= t.need ? ' full' : ''}${list.some(x => isMine(x.pid)) ? ' mine' : ''}${past ? ' past' : ''}` });
    card.append(el('div', { class: 'pl-slot-head' },
      el('span', { class: 'pl-slot-day' }, shortDay(s.date)),
      whenText(s),
      s.title ? el('span', { class: 'pl-slot-title' }, s.title) : '',
      el('span', { class: 'pl-head-end' }, el('span', { class: 'pl-count' }, `${Math.min(list.length, t.need)}/${t.need}`), cardMore(s.id)),
    ), peopleRow(s, t, byTask, mineHere));
    if (s.note.trim()) card.append(richText(s.note.trim(), 'pl-note'));
    card.append(commentList(s.id));
    return card;
  }

  // ── Planen: Felder ────────────────────────────────────────────────────────

  /** Nach „+ Uhrzeit“: dieses Feld zeigt beim Reinkommen gleich die Auswahl. */
  let listOnFocus: string | null = null;

  /**
   * Auswahl unter dem Uhrzeitfeld (halbstündlich). Mit `from` (Ende einer
   * Schicht) ab dem Beginn, mit Dauer daneben. Das Feld behält den Fokus,
   * man kann weitertippen; Pfeiltasten wählen, Enter übernimmt.
   */
  function timeList(wrap: HTMLElement, input: HTMLInputElement, from: string, pick: (v: string) => void) {
    const box = el('div', { class: 'pl-times', role: 'listbox', 'aria-label': 'Uhrzeiten' });
    box.addEventListener('mousedown', e => e.preventDefault());
    const times = from ? Array.from({ length: 47 }, (_, k) => addMinutes(from, (k + 1) * 30)) : TIMES;
    const items = times.map(t => {
      const b = el('button', { type: 'button', role: 'option', tabindex: '-1' }, el('span', {}, t));
      if (from) b.append(el('span', { class: 'pl-times-len' }, duration(minutes(from, t) || 24 * 60)));
      b.dataset.t = t;
      b.addEventListener('click', () => pick(t));
      box.append(b);
      return b;
    });
    const close = popover(wrap, box);
    let active = -1;
    const show = (k: number, center = false) => {
      const b = items[k];
      if (!b) return;
      box.scrollTop = center ? b.offsetTop - box.clientHeight / 2 + b.offsetHeight / 2 : Math.min(Math.max(box.scrollTop, b.offsetTop + b.offsetHeight - box.clientHeight), b.offsetTop);
    };
    const near = (v: string) => {
      if (!v) return -1;
      const exact = times.indexOf(v);
      if (exact >= 0) return exact;
      return times.findIndex(t => t.startsWith(v.length < 3 ? v.padStart(2, '0').slice(0, 2) : v.slice(0, 3)));
    };
    const start = near(input.value);
    if (start >= 0) { items[start].classList.add('near'); show(start, true); }
    else if (!from) show(TIMES.indexOf('09:00'));
    return {
      close,
      open: () => box.isConnected,
      /** Beim Tippen mitlaufen. */
      follow(v: string) {
        active = -1;
        items.forEach(b => b.classList.remove('on', 'near'));
        const k = near(v);
        if (k >= 0) { items[k].classList.add('near'); show(k, true); }
      },
      move(dir: number) {
        const from = active >= 0 ? active : Math.max(-1, items.findIndex(b => b.classList.contains('near')) - (dir > 0 ? 1 : -1));
        active = Math.min(items.length - 1, Math.max(0, from + dir));
        items.forEach((b, k) => b.classList.toggle('on', k === active));
        items.forEach(b => b.classList.remove('near'));
        show(active);
      },
      /** Mit Pfeiltasten gewählt: übernehmen. */
      choose(): boolean {
        if (active < 0) return false;
        pick(times[active]);
        return true;
      },
    };
  }

  /**
   * Uhrzeit: solange leer ein „+ Uhrzeit“ (ein leeres Feld sähe in Safari
   * schon ausgefüllt aus). Am Rechner ein Tippfeld, der Doppelpunkt kommt
   * von selbst („1230“ → 12:30), die Uhr daneben zeigt eine Auswahl; am Handy
   * gleich das Rädchen des Telefons.
   */
  function timeInput(key: string, value: string, write: (v: string) => void, opts: { label: string; add: string; next?: () => void; from?: string }): HTMLElement {
    if (touch()) {
      const i = el('input', { type: 'time', value, 'aria-label': opts.label, step: '300' }) as HTMLInputElement;
      i.dataset.f = key;
      i.addEventListener('change', () => change(() => write(i.value)));
      if (value) return i;
      // Ohne Uhrzeit liegt das Feld unsichtbar über „+ Uhrzeit“: ein Tippen öffnet das Rädchen.
      i.classList.add('pl-time-ghost');
      return el('label', { class: 't pl-add-time pl-add-native' }, opts.add, i);
    }
    if (!value && !opened.has(key)) {
      const b = el('button', { type: 'button', class: 't pl-add-time' }, opts.add);
      b.addEventListener('click', () => { opened.add(key); listOnFocus = key; render(); focusLater(key, false); });
      return b;
    }
    const close = () => { if (opened.delete(key)) scheduleRender(); };
    const i = el('input', { type: 'text', class: 'pl-tf', value, placeholder: 'hh:mm', inputmode: 'numeric', autocomplete: 'off', 'aria-label': opts.label }) as HTMLInputElement;
    i.dataset.f = key;
    i.dataset.keep = '';
    const wrap = el('span', { class: 'pl-tf-wrap' });
    let done = false;
    let list: ReturnType<typeof timeList> | null = null;
    const hide = () => { if (list?.open()) list.close(); list = null; };
    const commit = (v: string) => { done = true; change(() => write(v)); };
    const picked = (v: string) => { i.value = v; hide(); commit(v); opts.next?.(); };
    const showList = () => { if (list?.open()) return; list = timeList(wrap, i, opts.from || '', picked); };
    freshTyping(i, /^\d{2}:\d{2}$/);
    i.addEventListener('focus', () => {
      done = false;
      if (listOnFocus === key) { listOnFocus = null; showList(); }
    });
    i.addEventListener('input', e => {
      if ((e as InputEvent).inputType?.startsWith('insert') && i.selectionStart === i.value.length) i.value = maskTime(i.value);
      list?.follow(i.value);
      // Fertig getippt: übernehmen, weiter zum nächsten Feld.
      if ((e as InputEvent).inputType?.startsWith('insert') && /^\d{2}:\d{2}$/.test(i.value)) {
        const v = parseTime(i.value);
        if (v) { hide(); commit(v); opts.next?.(); }
      }
    });
    const finish = () => {
      if (done && i.value === (parseTime(i.value) ?? '')) return;
      const v = parseTime(i.value);
      if (v === null) { i.value = value; o.toast('Uhrzeit bitte als 1230 oder 12:30.'); return; }
      i.value = v;
      if (v !== value) commit(v);
      if (!v) close();
    };
    i.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!list?.open()) showList(); else list.move(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (list?.open() && list.choose()) return;
        hide(); finish(); opts.next?.();
      }
      if (e.key === 'Escape') {
        if (list?.open()) { e.preventDefault(); e.stopPropagation(); hide(); return; }
        i.value = value; i.blur();
      }
    });
    // Beim Neuzeichnen verschwindet das Feld kurz: das ist kein Verlassen.
    i.addEventListener('blur', () => { if (rendering || !i.isConnected) return; hide(); finish(); scheduleRender(); });
    const btn = iconButton(ICON.clock, 'Uhrzeit auswählen', () => {
      if (list?.open()) { hide(); return; }
      if (document.activeElement !== i) { listOnFocus = key; i.focus(); } else showList();
    }, 'quiet pl-tf-btn');
    // Die Uhr nimmt dem Feld nicht den Fokus (sonst wäre es leer und weg).
    btn.addEventListener('mousedown', e => e.preventDefault());
    wrap.append(i, btn);
    return wrap;
  }

  /** Datum: am Rechner tippen („1212“ → 12.12., Jahr ergänzt), am Handy der Kalender des Telefons. */
  function dateInput(key: string, value: string, write: (v: string) => void): HTMLElement {
    if (touch()) {
      const d = el('input', { type: 'date', value, 'aria-label': 'Datum' }) as HTMLInputElement;
      d.dataset.f = key;
      d.addEventListener('change', () => change(() => write(d.value)));
      return d;
    }
    const i = el('input', { type: 'text', class: 'pl-tf pl-df', value: showDate(value), placeholder: 'tt.mm.jjjj', inputmode: 'numeric', autocomplete: 'off', 'aria-label': 'Datum' }) as HTMLInputElement;
    i.dataset.f = key;
    i.dataset.keep = '';
    freshTyping(i, /^\d{2}\.\d{2}\.\d{4}$/);
    i.addEventListener('input', e => {
      if ((e as InputEvent).inputType?.startsWith('insert') && i.selectionStart === i.value.length) i.value = maskDate(i.value);
    });
    const finish = () => {
      const v = parseDate(i.value, value);
      if (v === null) { i.value = showDate(value); o.toast('Datum bitte als 1212 oder 12.12.2026.'); return; }
      i.value = showDate(v);
      if (v !== value && v) change(() => write(v));
    };
    i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); finish(); i.blur(); } if (e.key === 'Escape') { i.value = showDate(value); i.blur(); } });
    i.addEventListener('blur', () => { if (rendering || !i.isConnected) return; finish(); scheduleRender(); });
    const picker = el('input', { type: 'date', value, tabindex: '-1', 'aria-hidden': 'true', class: 'pl-picker' }) as HTMLInputElement;
    picker.addEventListener('change', () => { if (picker.value) { i.value = showDate(picker.value); change(() => write(picker.value)); } });
    const btn = iconButton(ICON.calendar, 'Datum auswählen', () => { try { picker.showPicker(); } catch { picker.focus(); } }, 'quiet pl-tf-btn');
    return el('span', { class: 'pl-tf-wrap' }, i, picker, btn);
  }

  /** Tag, Beginn, Ende einer Schicht; „+ Ende“ erst, wenn es einen Beginn gibt. */
  function whenEditor(s: PlanShift, only?: PlanTask): HTMLElement {
    const startKey = `${s.id}:start`, endKey = `${s.id}:end`;
    // Nach Aufgabe: Teilt sich die Aufgabe die Schicht mit anderen, bekommen die vorher ihre eigene.
    const write = (fields: Record<string, string>) => {
      if (only) detachTasks(ydoc, s.id, only.id);
      updateBlock(ydoc, s.id, fields);
    };
    const toEnd = () => { if (!s.end) { opened.add(endKey); listOnFocus = endKey; } focusLater(endKey, false); };
    const row = el('div', { class: 'pl-edit-row pl-when-edit' },
      dateInput(`${s.id}:date`, s.date, v => write({ date: v })),
      timeInput(startKey, s.start, v => write(v ? { start: v } : { start: '', end: '' }), { label: 'Beginn', add: '+ Uhrzeit', next: toEnd }),
    );
    if (s.start || opened.has(startKey)) {
      if (s.end || opened.has(endKey)) row.append(el('span', { class: 'pl-dash' }, '–'));
      row.append(timeInput(endKey, s.end, v => write({ end: v }), { label: 'Ende', add: '+ Ende', from: s.start }));
    }
    if (isNight(s.start)) row.append(el('span', { class: 'pl-night' }, 'nachts'));
    return row;
  }

  /** Plätze: − Zahl +. Ab 6 einmal der Hinweis auf Umfragen. */
  let hinted = false;
  function stepper(s: PlanShift, t: PlanTask): HTMLElement {
    const set = (n: number) => {
      if (n > 5 && t.need <= 5 && !hinted) { hinted = true; o.toast('Passt eine Umfrage vielleicht besser?'); }
      change(() => updateTask(ydoc, s.id, t.id, { need: n }));
    };
    return el('div', { class: 'pl-stepper', title: 'Plätze' },
      iconButton(ICON.minus, 'Ein Platz weniger', () => set(t.need - 1), t.need <= 1 ? 'off' : ''),
      el('span', { class: 'pl-need' }, String(t.need)),
      iconButton(ICON.plus, 'Ein Platz mehr', () => set(t.need + 1), t.need >= MAX_NEED ? 'off' : ''),
    );
  }

  /** Eingetragene mit ×, dazu ein Feld „+ Person“ (Planer tragen von Hand ein). */
  function plannerPeople(s: PlanShift, t: PlanTask, byTask: Map<string, Signup[]>): HTMLElement {
    const list = byTask.get(`${s.id}|${t.id}`) || [];
    const people = el('div', { class: 'pl-people' });
    for (const x of list) people.append(el('span', { class: 'pl-slot' }, x.name, iconButton(ICON.x, `${x.name} austragen`, () => unsign(x, true), 'quiet')));
    if (list.length < t.need) {
      const add = el('input', { type: 'text', class: 'pl-add-person', placeholder: '+ Person', 'aria-label': 'Person eintragen', maxlength: '60', enterkeyhint: 'done', autocomplete: 'off' }) as HTMLInputElement;
      add.dataset.f = `${s.id}:${t.id}:add`;
      // Steht noch nicht im Plan: beim Neuzeichnen mitnehmen.
      add.dataset.keep = '';
      // Gespeichert mit Enter oder beim Verlassen des Felds (am Handy tippt man oft einfach weiter).
      const save = async () => {
        const name = cleanName(add.value);
        if (!name) return;
        add.value = '';
        const res = await act({ type: 'signup', block: s.id, task: t.id, name }, `t:${s.id}|${t.id}`, true);
        if (!res && add.isConnected && !add.value) add.value = name;
      };
      add.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        save();
      });
      add.addEventListener('blur', () => { if (!rendering && add.isConnected) save(); });
      people.append(add);
    }
    return people;
  }

  function noteField(id: string, note: string): HTMLElement | null {
    if (!note && !opened.has(`${id}:note`)) return null;
    const f = field(`${id}:note`, note, v => updateBlock(ydoc, id, { note: v }), { class: 'pl-note-input', placeholder: 'Notiz', 'aria-label': 'Notiz' }, true);
    f.addEventListener('blur', () => { if (!rendering && !f.value.trim() && opened.delete(`${id}:note`)) scheduleRender(); });
    return f;
  }

  const noteItem = (id: string, note: string): [string, () => void] | null =>
    note || opened.has(`${id}:note`) ? null : ['Notiz', () => { opened.add(`${id}:note`); render(); focusLater(`${id}:note`, false); }];

  const countSignups = (s: PlanShift, byTask: Map<string, Signup[]>, only?: PlanTask) =>
    (only ? [only] : s.tasks).reduce((sum, t) => sum + (byTask.get(`${s.id}|${t.id}`)?.length || 0), 0);

  // ── Schicht: Planen ───────────────────────────────────────────────────────

  function shiftEditor(s: PlanShift, byTask: Map<string, Signup[]>): HTMLElement {
    const card = el('section', { class: 'pl-card pl-shift editing' });
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      const note = noteItem(s.id, s.note);
      if (note) items.push(note);
      items.push(
        ['Duplizieren', () => change(() => { const id = duplicateShift(ydoc, s.id, { title: s.title ? nextTitle(s.title) : '', ...following(s) }); if (id) focusLater(`${id}:title`); })],
        ['Löschen', async () => {
          const n = countSignups(s, byTask);
          if (n && !(await ask('Schicht löschen?', `${n === 1 ? 'Eine Person ist' : `${n} Personen sind`} eingetragen.`, 'Löschen'))) return;
          change(() => removeBlock(ydoc, s.id));
        }, 'danger'],
      );
      popMenu(more, items);
    });
    card.append(el('div', { class: 'pl-edit-row' },
      field(`${s.id}:title`, s.title, v => updateBlock(ydoc, s.id, { title: v }), { class: 'pl-h3-input', placeholder: 'Schicht', 'aria-label': 'Name der Schicht', maxlength: '120' }),
      more,
    ));
    card.append(whenEditor(s));
    const note = noteField(s.id, s.note);
    if (note) card.append(note);

    const rows = el('div', { class: 'pl-tasks' });
    for (const t of s.tasks) {
      const list = byTask.get(`${s.id}|${t.id}`) || [];
      const k = s.tasks.indexOf(t);
      const items: [string, () => void, string?][] = [...moveItems(k, s.tasks.length, dir => change(() => moveTask(ydoc, s.id, t.id, dir)))];
      if (s.tasks.length > 1) items.push(['Entfernen', async () => {
        if (list.length && !(await ask('Aufgabe entfernen?', `${list.length === 1 ? 'Eine Person ist' : `${list.length} Personen sind`} dafür eingetragen.`, 'Entfernen'))) return;
        change(() => removeTask(ydoc, s.id, t.id));
      }, 'danger']);
      const remove: HTMLElement = items.length
        ? iconButton(ICON.more, 'Mehr', () => popMenu(remove, items), 'quiet')
        : el('span', { class: 'pl-icon-space' });
      const name = field(`${s.id}:${t.id}:name`, t.name, v => updateTask(ydoc, s.id, t.id, { name: v }), { placeholder: s.tasks.length === 1 ? 'Aufgabe (optional)' : 'Aufgabe', 'aria-label': 'Aufgabe', maxlength: '60', enterkeyhint: 'next' });
      // Enter: gleich die nächste Aufgabe (bleibt sie leer, verschwindet sie wieder).
      const isFresh = optional(name, `${s.id}:${t.id}`, () => { if (!(byTask.get(`${s.id}|${t.id}`) || []).length) removeTask(ydoc, s.id, t.id); });
      name.addEventListener('keydown', e => {
        if ((e as KeyboardEvent).key !== 'Enter' || (e as KeyboardEvent).isComposing) return;
        e.preventDefault();
        if (isFresh && !name.value.trim()) { name.blur(); return; }
        change(() => { const id = addTask(ydoc, s.id, '', 1); if (id) { fresh.add(`${s.id}:${id}`); focusLater(`${s.id}:${id}:name`, false); } });
      });
      rows.append(el('div', { class: 'pl-task editing' },
        el('div', { class: 'pl-task-line' }, name, stepper(s, t), remove),
        plannerPeople(s, t, byTask),
      ));
    }
    const addTaskBtn = el('button', { type: 'button', class: 't pl-add-task' }, '+ Aufgabe');
    addTaskBtn.addEventListener('click', () => change(() => { const id = addTask(ydoc, s.id, '', 1); if (id) focusLater(`${s.id}:${id}:name`); }));
    rows.append(addTaskBtn);
    card.append(rows, commentList(s.id));
    return card;
  }

  // ── Nach Aufgabe: Planen ──────────────────────────────────────────────────

  /** Eine Aufgabe mit allen ihren Zeiten; der Name gilt für alle. */
  function groupEditor(g: TaskGroup, byTask: Map<string, Signup[]>): HTMLElement {
    const card = el('section', { class: 'pl-card pl-group editing' });
    const name = field(`group:${g.key}:name`, g.name, v => { for (const { shift, task } of g.slots) updateTask(ydoc, shift.id, task.id, { name: v }); },
      { class: 'pl-h3-input', placeholder: 'Aufgabe, z. B. Grill', 'aria-label': 'Aufgabe', maxlength: '60' });
    const groups = taskGroups(ydoc);
    const more = iconButton(ICON.more, 'Mehr', () => popMenu(more, [...moveItems(groups.findIndex(x => x.key === g.key), groups.length, dir => change(() => moveGroup(ydoc, g.key, dir))), ['Löschen', async () => {
      const n = g.slots.reduce((sum, x) => sum + countSignups(x.shift, byTask, x.task), 0);
      if (n && !(await ask('Aufgabe löschen?', `${n === 1 ? 'Eine Person ist' : `${n} Personen sind`} eingetragen.`, 'Löschen'))) return;
      change(() => { for (const x of g.slots) removeSlot(x.shift, x.task); });
    }, 'danger']]));
    card.append(el('div', { class: 'pl-edit-row' }, name, more));
    const rows = el('div', { class: 'pl-tasks' });
    for (const { shift, task } of g.slots) {
      const del = iconButton(ICON.x, 'Zeit entfernen', async () => {
        const n = countSignups(shift, byTask, task);
        if (n && !(await ask('Zeit entfernen?', `${n === 1 ? 'Eine Person ist' : `${n} Personen sind`} eingetragen.`, 'Entfernen'))) return;
        change(() => removeSlot(shift, task));
      }, 'quiet');
      const people = plannerPeople(shift, task, byTask);
      people.prepend(stepper(shift, task));
      rows.append(el('div', { class: 'pl-task editing pl-slot-edit' },
        el('div', { class: 'pl-task-line' }, whenEditor(shift, task), del),
        people,
      ));
    }
    const addSlot = el('button', { type: 'button', class: 't pl-add-task' }, '+ Zeit');
    addSlot.addEventListener('click', () => newSlot(g));
    rows.append(addSlot);
    card.append(rows);
    return card;
  }

  /** Zeit einer Aufgabe entfernen: die Aufgabe aus der Schicht, die leere Schicht ganz. */
  function removeSlot(s: PlanShift, t: PlanTask) {
    if (s.tasks.length <= 1) removeBlock(ydoc, s.id);
    else removeTask(ydoc, s.id, t.id);
  }

  // ── Umfrage ───────────────────────────────────────────────────────────────

  function pollCard(p: PlanPoll): HTMLElement {
    const closed = planMeta(ydoc).closed;
    const votes = votesOf(ydoc, p.id);
    const mine = localPicks.get(`${p.id}|${voterKey(p)}`)?.picks ?? currentVote(p)?.picks ?? {};
    const card = el('section', { class: 'pl-card pl-poll' });
    const forOther: [string, (b: HTMLElement) => void][] = closed ? [] : [['Für weitere Person abstimmen', b => popForm(b, { value: '', placeholder: 'Name', button: 'Weiter', submit: name => { proxy.set(p.id, { name }); render(); } })]];
    card.append(el('div', { class: 'pl-card-head' },
      el('h3', {}, p.title || 'Umfrage'),
      el('span', { class: 'pl-head-end' }, el('span', { class: 'pl-count' }, votes.length === 1 ? '1 Antwort' : `${votes.length} Antworten`), cardMore(p.id, forOther)),
    ));
    if (p.note.trim()) card.append(richText(p.note.trim(), 'pl-note'));
    const max = Math.max(1, ...p.options.map(o => votes.filter(v => v.picks[o.id] === 1).length));
    const list = el('div', { class: 'pl-options', role: p.multi ? 'group' : 'radiogroup', 'aria-label': p.title || 'Umfrage' });
    for (const opt of p.options) {
      const yes = votes.filter(v => v.picks[opt.id] === 1);
      const maybe = votes.filter(v => v.picks[opt.id] === 2);
      const pick = mine[opt.id];
      const b = el('button', { type: 'button', class: `pl-option${pick === 1 ? ' yes' : pick === 2 ? ' maybe' : ''}`, role: p.multi ? 'checkbox' : 'radio', 'aria-checked': pick === 1 ? 'true' : pick === 2 ? 'mixed' : 'false' });
      if (closed) b.disabled = true;
      b.addEventListener('click', () => vote(b, p, opt.id));
      const box = el('span', { class: `pl-box${p.multi ? '' : ' round'}` });
      box.innerHTML = pick === 1 ? ICON.check : pick === 2 ? ICON.maybe : '';
      const fill = el('span', { class: 'pl-fill' });
      fill.style.width = `${(yes.length / max) * 100}%`;
      const names = [...yes.map(v => v.name), ...maybe.map(v => `${v.name} (?)`)];
      b.append(box, el('span', { class: 'pl-opt-label' }, opt.label || 'Antwort'), el('span', { class: 'pl-opt-count' }, `${yes.length}${maybe.length ? ` + ${maybe.length}?` : ''}`), fill);
      list.append(el('div', { class: 'pl-opt-row' }, b, names.length ? el('div', { class: 'pl-opt-names' }, names.join(', ')) : ''));
    }
    card.append(list);
    // Für wen man abstimmt: nur sichtbar, wenn man schon für jemand anderen abgestimmt hat.
    const others = closed ? [] : votes.filter(v => v.by && isMine(v.by));
    const x = closed ? undefined : proxy.get(p.id);
    if (others.length || x || (p.maybe && !closed)) {
      const who = el('div', { class: 'pl-voters' });
      const pick = (label: string, active: boolean, run: () => void) => {
        const b = el('button', { type: 'button', class: `pl-voter${active ? ' on' : ''}`, 'aria-pressed': String(active) }, label);
        b.addEventListener('click', run);
        who.append(b);
      };
      if (others.length || x) {
        pick(myName ? `Du (${myName})` : 'Du', !x, () => { proxy.delete(p.id); render(); });
        for (const v of others) pick(v.name, x?.pid === v.pid, () => { proxy.set(p.id, { name: v.name, pid: v.pid }); render(); });
        if (x && !x.pid) pick(x.name, true, () => {});
      }
      if (p.maybe && !closed) who.append(el('span', { class: 'pl-legend' }, svgIcon(ICON.check), 'ja', svgIcon(ICON.maybe), 'vielleicht'));
      card.append(who);
    }
    card.append(commentList(p.id));
    return card;
  }

  function pollEditor(p: PlanPoll): HTMLElement {
    const votes = votesOf(ydoc, p.id);
    const card = el('section', { class: 'pl-card pl-poll editing' });
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      const note = noteItem(p.id, p.note);
      if (note) items.push(note);
      const polls = planBlocks(ydoc).filter(b => b.type === 'poll');
      items.push(...moveItems(polls.findIndex(b => b.id === p.id), polls.length, dir => change(() => movePoll(ydoc, p.id, dir))));
      items.push(['Löschen', async () => {
        if (votes.length && !(await ask('Umfrage löschen?', `${votes.length === 1 ? 'Eine Antwort geht' : `${votes.length} Antworten gehen`} verloren.`, 'Löschen'))) return;
        change(() => removeBlock(ydoc, p.id));
      }, 'danger']);
      popMenu(more, items);
    });
    // Fragen sind oft lang: Feld wächst mit (Enter geht zur ersten Antwort).
    const question = field(`${p.id}:title`, p.title, v => updateBlock(ydoc, p.id, { title: v }), { class: 'pl-h3-input', placeholder: 'Frage', 'aria-label': 'Frage', maxlength: '120', enterkeyhint: 'next' }, true);
    question.addEventListener('keydown', e => {
      if ((e as KeyboardEvent).key !== 'Enter' || (e as KeyboardEvent).isComposing) return;
      e.preventDefault();
      if (p.options[0]) focusLater(`${p.id}:${p.options[0].id}`, false);
    });
    card.append(el('div', { class: 'pl-edit-row' }, question, more));
    const note = noteField(p.id, p.note);
    if (note) card.append(note);
    const list = el('div', { class: 'pl-options' });
    for (const opt of p.options) {
      const n = votes.filter(v => v.picks[opt.id]).length;
      const label = field(`${p.id}:${opt.id}`, opt.label, v => updateOption(ydoc, p.id, opt.id, v), { placeholder: 'Antwort', 'aria-label': 'Antwort', maxlength: '120', enterkeyhint: 'next' });
      const isFresh = optional(label, `${p.id}:${opt.id}`, () => removeOption(ydoc, p.id, opt.id));
      label.addEventListener('keydown', e => {
        if ((e as KeyboardEvent).key !== 'Enter' || (e as KeyboardEvent).isComposing) return;
        e.preventDefault();
        if (isFresh && !label.value.trim()) { label.blur(); return; }
        change(() => { const id = addOption(ydoc, p.id, ''); if (id) { fresh.add(`${p.id}:${id}`); focusLater(`${p.id}:${id}`, false); } });
      });
      const k = p.options.indexOf(opt);
      const optMore: HTMLButtonElement = iconButton(ICON.more, 'Mehr', () => popMenu(optMore, [
        ...moveItems(k, p.options.length, dir => change(() => moveOption(ydoc, p.id, opt.id, dir))),
        ['Entfernen', () => change(() => removeOption(ydoc, p.id, opt.id)), 'danger'],
      ]), 'quiet');
      list.append(el('div', { class: 'pl-task-line' },
        label,
        el('span', { class: 'pl-opt-count' }, n ? String(n) : ''),
        optMore,
      ));
    }
    const addOpt = el('button', { type: 'button', class: 't pl-add-task' }, '+ Antwort');
    addOpt.addEventListener('click', () => change(() => { const id = addOption(ydoc, p.id, ''); if (id) focusLater(`${p.id}:${id}`); }));
    list.append(addOpt);
    card.append(list);
    const check = (label: string, on: boolean, set: (v: boolean) => void) => {
      const box = el('input', { type: 'checkbox', ...(on ? { checked: '' } : {}) }) as HTMLInputElement;
      box.addEventListener('change', () => change(() => set(box.checked)));
      return el('label', { class: 'pl-check' }, box, label);
    };
    card.append(el('div', { class: 'pl-settings' },
      check('Mehrere Antworten', p.multi, v => updateBlock(ydoc, p.id, { multi: v })),
      check('„Vielleicht“', p.maybe, v => updateBlock(ydoc, p.id, { maybe: v })),
    ), commentList(p.id));
    return card;
  }

  /** KI-Prompt für diesen Plan (mit Planungs-Link); noch nicht angelegt: erst anlegen. */
  async function openAi(empty: boolean) {
    if (!created) {
      creating ??= o.ensureCreated();
      if (!(await creating)) { creating = null; return; }
      created = true;
    }
    const key = o.auth()['x-edit-key'];
    aiPrompt(key ? { id: o.id, key, empty } : undefined);
  }

  // ── Drucken: Aushang auf einer Seite ──────────────────────────────────────
  // Eigene, schlichte Fassung nur fürs Papier: Tage, Schichten als Tabelle,
  // freie Plätze als Linie zum Reinschreiben. Die Ausrichtung wählt man erst
  // im Druckdialog, darum entstehen zwei fertige Fassungen (hochkant 1–2
  // Spalten, quer 2–4), jede mit der größten Schrift, die auf eine Seite
  // passt. Die Spalten verteilen wir selbst (Safari druckt CSS-Spalten
  // einspaltig), gleich hoch und in der Reihenfolge des Plans.

  let printEl: HTMLElement | null = null;
  let pageStyle: HTMLStyleElement | null = null;

  /** Kopf (Titel, Beschreibung) und die Bausteine: Schichten (die erste eines Tages mit Überschrift), Umfragen. */
  function printParts(): { head: HTMLElement; items: HTMLElement[] } {
    const meta = planMeta(ydoc);
    const blocks = planBlocks(ydoc);
    const byTask = signupsByTask(ydoc);
    const head = el('div', { class: 'pp-head' }, el('h1', {}, meta.title || 'Dienstplan'));
    const info = [meta.place, meta.info.trim()].filter(Boolean).join('\n');
    if (info) head.append(richText(info, 'pp-info'));
    const items: HTMLElement[] = [];
    const freeLines = (s: PlanShift, t: PlanTask) => {
      const names = el('td', { class: 'pp-names' });
      const list = byTask.get(`${s.id}|${t.id}`) || [];
      list.forEach((x, i) => names.append(...(i ? [', '] : []), el('span', { class: 'pp-name' }, x.name)));
      for (let i = list.length; i < t.need; i++) names.append(el('span', { class: 'pp-free' }));
      return names;
    };
    if (meta.group === 'task') {
      // Nach Aufgabe: Überschrift Aufgabe, darunter je Zeit eine Zeile (zusammen eine Tabelle).
      for (const g of taskGroups(ydoc)) {
        g.slots.forEach(({ shift, task }, i) => {
          const item = el('div', { class: `pp-keep pp-row${i ? ' cont' : ''}${i === g.slots.length - 1 ? ' last' : ''}` });
          item.dataset.head = g.name || 'Ohne Aufgabe';
          if (!i) item.append(el('h2', {}, item.dataset.head));
          // Tag und Uhrzeit nicht mitten durchbrechen.
          const bits = [shortDay(shift.date), timeRange(shift), isNight(shift.start) ? 'nachts' : '', shift.title ? `· ${shift.title}` : ''].filter(Boolean);
          const when = el('td', { class: 'pp-task pp-when' });
          bits.forEach((b, k) => when.append(...(k ? [' '] : []), el('span', { class: 'pp-nw' }, b)));
          if (!bits.length) when.append('Ohne Zeit');
          item.append(el('table', { class: 'pp-shift' }, el('tbody', {}, el('tr', {}, when, freeLines(shift, task)))));
          items.push(item);
        });
      }
    }
    const shifts = meta.group === 'task' ? [] : blocks.filter((b): b is PlanShift => b.type === 'shift');
    // Mehrere Tage: Wochentag auch an jeder Schicht (oben in einer Spalte fehlt sonst der Tag).
    const multiDay = new Set(shifts.map(s => s.date)).size > 1;
    const short = (d: string) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' }) : '');
    let day: string | null = null;
    for (const s of shifts) {
      const item = el('div', { class: 'pp-keep' });
      item.dataset.head = dayLabel(s.date);
      if (s.date !== day) { day = s.date; item.append(el('h2', {}, item.dataset.head)); }
      const table = el('table', { class: 'pp-shift' });
      // Zeit kräftig, der Name der Schicht leiser daneben.
      const when = [multiDay ? short(s.date) : '', timeRange(s), isNight(s.start) ? 'nachts' : ''].filter(Boolean).join(' ');
      const th = el('th', { colspan: '2' }, el('span', { class: 'pp-th-when' }, when || s.title || 'Schicht'));
      if (when && s.title) th.append(el('span', { class: 'pp-th-title' }, s.title));
      table.append(el('thead', {}, el('tr', {}, th)));
      const tb = el('tbody');
      const single = s.tasks.length === 1 && !s.tasks[0].name;
      for (const t of s.tasks) tb.append(el('tr', {}, el('td', { class: 'pp-task' }, single ? '' : t.name || 'Aufgabe'), freeLines(s, t)));
      table.append(tb);
      item.append(table);
      items.push(item);
    }
    const polls = blocks.filter((b): b is PlanPoll => b.type === 'poll');
    polls.forEach((p, n) => {
      const votes = votesOf(ydoc, p.id);
      const item = el('div', { class: 'pp-keep' });
      item.dataset.head = polls.length === 1 ? 'Umfrage' : 'Umfragen';
      if (!n) item.append(el('h2', {}, item.dataset.head));
      const ul = el('ul');
      for (const opt of p.options) {
        const yes = votes.filter(v => v.picks[opt.id] === 1).map(v => v.name);
        const maybe = votes.filter(v => v.picks[opt.id] === 2).map(v => `${v.name} (?)`);
        ul.append(el('li', {}, el('span', { class: 'pp-opt' }, `${opt.label || 'Antwort'}: ${yes.length}`), [...yes, ...maybe].length ? ` – ${[...yes, ...maybe].join(', ')}` : ''));
      }
      item.append(el('h3', {}, p.title || 'Umfrage'), ul);
      items.push(item);
    });
    return { head, items };
  }

  /** Bausteine der Reihe nach auf n Spalten, so dass die höchste Spalte möglichst niedrig ist. */
  function split(heights: number[], n: number): number[][] {
    const groups = (limit: number) => {
      const out: number[][] = [[]];
      let sum = 0;
      heights.forEach((h, i) => {
        if (sum + h > limit && out[out.length - 1].length) { out.push([]); sum = 0; }
        out[out.length - 1].push(i);
        sum += h;
      });
      return out;
    };
    let lo = Math.max(0, ...heights), hi = heights.reduce((a, b) => a + b, 0);
    for (let k = 0; k < 30 && hi - lo > 0.5; k++) {
      const mid = (lo + hi) / 2;
      if (groups(mid).length <= n) hi = mid; else lo = mid;
    }
    return groups(hi);
  }

  /**
   * Eine fertige Fassung für eine Seite (Maße des bedruckbaren Bereichs in
   * mm). Probiert die Spaltenzahlen, nimmt die größte Schrift, die passt;
   * mehr Spalten nur, wenn die Schrift dadurch spürbar größer wird.
   */
  function layout(host: HTMLElement, wmm: number, hmm: number, options: number[], cls: string): HTMLElement {
    const mm = 96 / 25.4, gap = 7;
    host.style.width = `${wmm * mm}px`;
    const measure = (n: number, size: number) => {
      const { head, items } = printParts();
      const col = el('div', { class: 'pp-col' });
      col.style.width = `${((wmm - gap * (n - 1)) / n) * mm}px`;
      col.append(...items);
      // Höhe einer Überschrift oben in einer Spalte (dort wiederholt, wo ein Tag weitergeht).
      const probe = el('div', { class: 'pp-headprobe' }, el('h2', {}, 'Xg'));
      const inner = el('div', { class: 'pp-inner' }, head, col, probe);
      inner.style.fontSize = `${size}pt`;
      host.replaceChildren(inner);
      const heights = items.map(x => x.getBoundingClientRect().height);
      const hh = probe.getBoundingClientRect().height;
      const groups = split(heights, n);
      const tallest = Math.max(0, ...groups.map(g => g.reduce((a, i) => a + heights[i], 0) + (g.length && !items[g[0]].querySelector('h2') ? hh : 0)));
      // Überschriften, die umbrechen, machen die Spalten unruhig.
      const line = (probe.firstChild as HTMLElement).getBoundingClientRect().height;
      const wraps = items.some(x => (x.querySelector('h2')?.getBoundingClientRect().height || 0) > line * 1.4);
      return { fits: head.getBoundingClientRect().height + tallest <= hmm * mm, wraps, groups, head, items };
    };
    let pick: { n: number; size: number; wraps: boolean } | null = null;
    for (const n of options) {
      // Größte passende Schrift in halben Punkten, per Halbierung gesucht.
      let lo = 11, hi = 32; // 5,5 pt … 16 pt
      if (!measure(n, lo / 2).fits) continue;
      while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (measure(n, mid / 2).fits) lo = mid; else hi = mid - 1; }
      const size = lo / 2;
      const wraps = n > 1 && measure(n, size).wraps;
      // Umbrechende Überschriften zählen wie 1,5 pt weniger Schrift.
      const score = (x: { size: number; wraps: boolean }) => x.size - (x.wraps ? 1.5 : 0);
      if (!pick || score({ size, wraps }) > score(pick) + 0.75) pick = { n, size, wraps };
    }
    if (!pick) {
      // Zu viel für eine Seite: einspaltig in lesbarer Größe über mehrere
      // Seiten (Spalten über Seiten hinweg bringt Safari durcheinander).
      const { head, items } = printParts();
      const inner = el('div', { class: `pp-inner pp-flow ${cls}` }, head, ...items);
      inner.style.fontSize = '10pt';
      host.replaceChildren();
      return inner;
    }
    const { n, size } = pick;
    const { groups, head, items } = measure(n, size);
    const grid = el('div', { class: 'pp-grid' });
    grid.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
    for (let c = 0; c < n; c++) {
      // Jede Spalte beginnt mit einer Überschrift, so stehen alle Tabellen oben auf einer Höhe.
      const first = items[groups[c]?.[0]];
      if (first && !first.querySelector('h2')) { first.prepend(el('h2', {}, first.dataset.head || '')); first.classList.remove('cont'); }
      grid.append(el('div', { class: 'pp-col' }, ...(groups[c] || []).map(i => items[i])));
    }
    const inner = el('div', { class: `pp-inner ${cls}` }, head, grid);
    inner.style.fontSize = `${size}pt`;
    host.replaceChildren();
    return inner;
  }

  function buildPrint(): HTMLElement {
    const outer = el('div', { class: 'pl-print' });
    Object.assign(outer.style, { position: 'absolute', left: '-10000px', top: '0', display: 'block' });
    document.body.append(outer);
    // Gemessen in Safari (WebKit): Es legt die Druckseite schmaler an als das
    // Papier und verkleinert dann (A4 hochkant etwa 160 mm breit, quer etwa
    // 240 mm). Mit diesen Maßen passt es dort; Chrome nimmt das ganze Blatt,
    // da wird es nur breiter und damit kürzer.
    const portrait = layout(outer, 156, 228, [1, 2], 'pp-p');
    const landscape = layout(outer, 234, 152, [2, 3, 4], 'pp-l');
    outer.replaceChildren(portrait, landscape);
    for (const k of ['position', 'left', 'top', 'display', 'width'] as const) outer.style[k] = '';
    return outer;
  }

  function beforePrint() {
    afterPrint();
    printEl = buildPrint();
    // Kein fester Seitentyp: sonst bietet der Druckdialog kein Querformat an.
    pageStyle = el('style', {}, '@page { margin: 10mm; }');
    document.head.append(pageStyle);
    document.body.classList.add('plan-printing');
  }

  function afterPrint() {
    printEl?.remove();
    pageStyle?.remove();
    printEl = pageStyle = null;
    document.body.classList.remove('plan-printing');
  }

  addEventListener('beforeprint', beforePrint);
  addEventListener('afterprint', afterPrint);

  render();
  local.then(() => { if (!o.exists && canEdit) focusLater('meta:title'); });

  // ── Griff für main.ts ─────────────────────────────────────────────────────

  return {
    markdown: () => planMarkdown(ydoc),
    title: () => planMeta(ydoc).title,
    setEditable(on) {
      canEdit = on;
      setAwareness();
      render();
    },
    setName() {
      myName = settingsName();
      setAwareness();
      render();
    },
    reconnect() {
      provider?.disconnect();
      provider?.connect();
    },
    markCreated() {
      created = true;
      local.then(() => provider?.connect());
    },
    menuItems() {
      const items: MenuItem[] = [['Drucken (.pdf)', () => print()]];
      if (canEdit && created) {
        const { closed, group } = planMeta(ydoc);
        items.push([group === 'task' ? 'Nach Zeit ordnen' : 'Nach Aufgaben ordnen', () => change(() => setMeta(ydoc, { group: group === 'task' ? 'time' : 'task' }))]);
        items.push([closed ? 'Eintragen öffnen' : 'Eintragen schließen', () => change(() => setMeta(ydoc, { closed: !closed }))]);
      }
      if (canEdit) items.push([planBlocks(ydoc).length ? 'Mit KI bearbeiten' : 'Mit KI erstellen', () => openAi(!planBlocks(ydoc).length)]);
      return items;
    },
    destroy() {
      destroyed = true;
      openPop?.close();
      afterPrint();
      removeEventListener('beforeprint', beforePrint);
      removeEventListener('afterprint', afterPrint);
      removeEventListener('pointerup', release, true);
      removeEventListener('pointercancel', release, true);
      provider?.disconnect();
      awareness.destroy();
      idb.destroy();
      ydoc.destroy();
      root.remove();
    },
  };
}

// ── /plan: eigene Pläne ─────────────────────────────────────────────────────

export function startPlanStart() {
  const app = $('#app')!;
  document.body.classList.add('is-plan');
  document.body.dataset.mode = 'view';
  const brand = el('button', { type: 'button', class: 'brand', title: 'Menü', 'aria-haspopup': 'dialog' }, 'md');
  brand.addEventListener('click', () => menu('left', toolMenu('plan')));
  const right = el('nav', { class: 'bar-right' });
  document.body.prepend(el('header', { id: 'bar' }, el('div', { class: 'bar-left' }, brand), right));
  if (!account.user && account.enabled) {
    const b = el('button', { type: 'button', class: 't', title: 'Mit Google anmelden' }, 'Anmelden');
    b.addEventListener('click', () => account.login('/plan'));
    right.append(b);
  } else if (account.user) {
    const b = el('button', { type: 'button', class: 't', title: 'Konto' }, account.user.name.split(' ')[0]);
    b.addEventListener('click', () => menu('right', accountItems()));
    right.append(b);
  }

  const main = el('div', { class: 'plan pl-start' });
  app.append(main);
  const draw = () => {
    const list = recent.list().filter(r => r.kind === 'plan' && !r.trashed);
    const own = list.filter(r => r.own), other = list.filter(r => !r.own);
    const newBtn = el('button', { type: 'button', class: 't boxed' }, NEW.plan[0]);
    newBtn.addEventListener('click', NEW.plan[1]);
    const aiBtn = el('button', { type: 'button', class: 't' }, 'Mit KI erstellen');
    aiBtn.addEventListener('click', () => aiPrompt());
    main.replaceChildren(el('header', { class: 'pl-head' }, el('h1', { class: 'pl-title' }, 'Dienstpläne'), el('div', { class: 'pl-start-actions' }, aiBtn, newBtn)));
    const section = (title: string, items: typeof list) => {
      if (!items.length) return;
      main.append(el('h2', { class: 'pl-day' }, title));
      const ul = el('div', { class: 'pl-list' });
      for (const r of items) {
        const link = el('a', { href: `/plan/${encodeURIComponent(r.id)}`, class: 'pl-list-row' }, el('span', {}, r.title || r.id), el('span', { class: 'pl-list-meta' }, ago(r.at)));
        if (r.own) { ul.append(link); continue; }
        // Pläne von anderen: aus der eigenen Liste nehmen (der Plan selbst bleibt).
        const remove = iconButton(ICON.x, 'Aus der Liste entfernen', async () => {
          if (!(await ask('Aus der Liste entfernen?', `„${r.title || r.id}“ verschwindet aus deiner Liste. Der Plan und deine Eintragungen bleiben, über den Link kommst du wieder hin.`, 'Entfernen'))) return;
          recent.remove(r.id);
        }, 'quiet pl-list-remove');
        ul.append(el('div', { class: 'pl-list-item' }, link, remove));
      }
      main.append(ul);
    };
    section('Meine Pläne', own);
    section('Eingetragen', other);
    if (!list.length) main.append(el('div', { class: 'pl-start-empty' }, svgIcon(ICON.calendar), el('p', {}, 'Noch keine Dienstpläne.')));
  };
  draw();
  recent.onChange(draw);
  account.sync().then(changed => { if (changed) draw(); });
}

