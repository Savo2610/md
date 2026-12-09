// Formular: Fragen bauen, ausfüllen, Antworten auswerten. Datenmodell in
// src/shared/form.ts.
//
// Wer bearbeiten darf, sieht drei Reiter: „Fragen“ (direkt im Formular
// schreiben, mehrere gleichzeitig über Yjs), „Antworten“ (Übersicht und
// einzeln, CSV) und „Vorschau“ (so sieht es aus, Absenden schickt nichts).
// Alle anderen sehen nur das Formular zum Ausfüllen: eine Frage nach der
// anderen, groß in der Mitte.
//
// Gerätewissen (nur im Browser):
//   md:form-draft:<id>  angefangene Antworten (gehen beim Neuladen nicht verloren)
//   md:form-sent:<id>   schon abgeschickt (zeigt den Dank statt eines leeren Formulars)
//   md:form-tab:<id>    zuletzt gewählter Reiter

import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { IndexeddbPersistence } from 'y-indexeddb';
import { Provider } from './provider';
import { $, el, store, ask, recent, menu, ago, loadTurnstile, type MenuItem } from './ui';
import { account, accountItems } from './account';
import { toolMenu, NEW } from './nav';
import {
  addItem, addQuestion, answerText, checkAnswers, duplicateQuestion, formMarkdown, formMeta, formQuestions, hasOptions, isQuestion, moveItem, moveQuestion,
  removeItem, removeQuestion, setMeta, shownItems, updateItem, updateQuestion, TYPE_LABEL,
  type Answer, type FormItem, type FormResponse, type QType, type Question,
} from '../shared/form';
import type { EditorStatus, Peer } from './editor';
import { aiPrompt } from './ai';

export interface FormOptions {
  id: string;
  parent: HTMLElement;
  exists: boolean;
  editable: boolean;
  name: string;
  wsUrl(): string;
  auth(): Record<string, string>;
  ensureCreated(): Promise<boolean>;
  onStatus(s: EditorStatus): void;
  onTitle(t: string): void;
  onNotice(n: { type: string; edit?: boolean; to?: string }): void;
  share(): void;
  toast(msg: string): void;
  /** Turnstile beim Absenden (ohne Konto). */
  siteKey?: string;
}

export interface FormHandle {
  markdown(): string;
  title(): string;
  setEditable(on: boolean): void;
  setName(name: string): void;
  reconnect(): void;
  markCreated(): void;
  menuItems(): MenuItem[];
  destroy(): void;
}

type Tab = 'edit' | 'answers' | 'preview';
type ListKey = 'options' | 'rows' | 'cols';

const TYPING = 'form-typing';
const LOCAL = 'form-local';
/** „Sonstiges“ in der Auswahl (steht so nie in einer Antwort). */
const OTHER = '\u0000other';
const PEER_COLORS = ['#1a8cff', '#e5484d', '#30a46c', '#f76b15', '#8e4ec6', '#d6409f', '#0797a0', '#a18072'];
const DEFAULT_THANKS = 'Danke! Deine Antwort ist angekommen.';

const ICON = {
  x: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  check: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  more: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h.01M8 8h.01M12.5 8h.01"/></svg>',
  chevron: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.5l3 3 3-3"/></svg>',
  left: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>',
  right: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5l4.5 4.5L6 12.5"/></svg>',
  star: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/></svg>',
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10l4.5-4.5 4.5 4.5"/></svg>',
  down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6"/></svg>',
  trash: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>',
  form: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h9v13h-9z M5.5 4.5h5 M5.5 7.5h1 M8 7.5h2.5 M5.5 10.5h1 M8 10.5h2.5"/></svg>',
  sent: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M5 8.3l2 2 4-4.6"/></svg>',
};

/**
 * Mehrzeiliges Feld so hoch wie sein Text (samt Rahmen, sonst rutscht der
 * Text beim Tippen um ein paar Pixel). Das kurze Zurücksetzen der Höhe darf
 * die Seite nicht verschieben: Scrollposition halten.
 */
function autoGrow(t: HTMLTextAreaElement) {
  const y = window.scrollY;
  t.style.height = 'auto';
  const border = t.offsetHeight - t.clientHeight;
  t.style.height = `${Math.max(t.scrollHeight + border, Number(t.dataset.grow) || 0)}px`;
  if (window.scrollY !== y) window.scrollTo(0, y);
}

const ico = (svg: string, cls = 'pl-ico') => { const s = el('span', { class: cls }); s.innerHTML = svg; return s; };

function iconButton(svg: string, label: string, onClick: (e: MouseEvent) => void, cls = ''): HTMLButtonElement {
  const b = el('button', { type: 'button', class: `pl-icon ${cls}`.trim(), title: label, 'aria-label': label });
  b.innerHTML = svg;
  b.addEventListener('click', onClick);
  return b;
}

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

const fmtNum = (n: number, digits = 1) => n.toLocaleString('de-DE', { maximumFractionDigits: digits });
const fmtDate = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : iso);
const fmtWhen = (t: number) => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const plural = (n: number, one: string, many: string) => `${n.toLocaleString('de-DE')} ${n === 1 ? one : many}`;

/** Antwort fürs Lesen: Datum deutsch, Zahl mit Komma. */
function shownAnswer(q: Question, a: Answer | undefined): string {
  if (a === undefined) return '';
  if (q.type === 'date' && typeof a === 'string') return fmtDate(a);
  if (q.type === 'rating' && typeof a === 'number') return `${a} von ${q.max}`;
  return answerText(a);
}

// ── Kleines Fenster direkt am Knopf (wie beim Dienstplan) ───────────────────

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

function popMenu(anchor: HTMLElement, items: (readonly [string, () => void, string?] | HTMLElement)[], align: 'left' | 'right' = 'right') {
  if (matchMedia('(max-width: 600px)').matches) { menu('right', items as MenuItem[]); return; }
  const list = el('div', { class: 'pl-pop-menu' });
  const close = popover(anchor, list, align);
  for (const item of items) {
    if (item instanceof HTMLElement) { list.append(item); continue; }
    const [label, run, cls] = item;
    const b = el('button', { type: 'button', class: cls || '' }, label);
    b.addEventListener('click', () => { close(); run(); });
    list.append(b);
  }
  list.querySelector('button')?.focus();
}

/** Fragetypen zum Auswählen, in Gruppen. */
const TYPE_GROUPS: QType[][] = [
  ['text', 'long', 'number', 'email'],
  ['choice', 'multi', 'select', 'grid'],
  ['scale', 'rating'],
  ['date', 'time'],
  ['section'],
];

function typeMenu(anchor: HTMLElement, current: QType | null, pick: (t: QType) => void, align: 'left' | 'right' = 'left') {
  const items: (readonly [string, () => void, string?] | HTMLElement)[] = [];
  TYPE_GROUPS.forEach((group, i) => {
    if (i) items.push(el('div', { class: 'fm-menu-sep', role: 'separator' }));
    for (const t of group) items.push([TYPE_LABEL[t], () => pick(t), t === current ? 'current' : undefined]);
  });
  popMenu(anchor, items, align);
}

export function mountForm(o: FormOptions): FormHandle {
  // ── Daten ─────────────────────────────────────────────────────────────────

  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  const myColor = PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
  let myName = o.name;
  let canEdit = o.editable;
  let created = o.exists;
  let creating: Promise<boolean> | null = null;
  let peers: Peer[] = [];
  let pending = false;
  let destroyed = false;

  const tabKey = `md:form-tab:${o.id}`;
  let tab: Tab = (['edit', 'answers', 'preview'] as Tab[]).find(t => t === store.get(tabKey)) ?? 'edit';
  // Neues Formular: zuerst Fragen bauen.
  if (!o.exists) tab = 'edit';

  /** Beim Bearbeiten aufgeklappte Beschreibungen (noch leer). */
  const opened = new Set<string>();
  /** Per Enter angefügte Optionen: bleiben sie leer, verschwinden sie wieder. */
  const fresh = new Set<string>();
  let focusNext: string | null = null;

  // Ausfüllen
  const draftKey = `md:form-draft:${o.id}`;
  const sentKey = `md:form-sent:${o.id}`;
  let values: Record<string, unknown> = {};
  /** Ausfüllen: gerade gezeigte Frage (-1: Start mit Titel und Beschreibung). */
  let step = -1;
  /** Zuletzt gezeigte Frage (nur bei einem Wechsel gleitet die neue herein) und Richtung. */
  let shownStep: number | null = null;
  let dir = 1;
  let advanceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Die Ausfüll-Ansicht ist gerade zu sehen (Tasten A, B, C …, Enter). */
  let fillActive = false;
  /** Spam-Schutz, erst geladen, wenn jemand anfängt (nicht für Bearbeitende). */
  let turnstile: ReturnType<typeof loadTurnstile> | null = null;
  const protect = () => (turnstile ??= o.siteKey && !canEdit ? loadTurnstile(o.siteKey, 'Kurz unten rechts bestätigen, dann wird die Antwort gesendet.') : null);
  let others: Record<string, string> = {};
  try {
    const d = JSON.parse(store.get(draftKey) || 'null');
    if (d && typeof d === 'object') { values = d.values || {}; others = d.others || {}; step = Number.isInteger(d.step) ? d.step : -1; }
  } catch { /* kein Entwurf */ }
  let errors: Record<string, string> = {};
  let sending = false;
  let sentAt = Number(store.get(sentKey)) || 0;
  /** Vorschau abgeschickt: Dank zeigen, ohne etwas zu senden. */
  let previewSent = false;

  // Antworten (nur mit Bearbeitungsrecht)
  let responses: FormResponse[] | null = null;
  let respError = '';
  let respView: 'summary' | 'single' = 'summary';
  let single = -1;
  const expanded = new Set<string>();

  const root = el('div', { class: 'fm' });
  o.parent.append(root);

  const setAwareness = () => awareness.setLocalStateField('user', canEdit ? { name: myName || 'Jemand', color: myColor } : null);
  setAwareness();

  const idb = new IndexeddbPersistence(`md:${o.id}`, ydoc);
  let provider: Provider | null = null;
  const local = idb.whenSynced.then(() => {
    if (destroyed) return;
    provider = new Provider(ydoc, awareness, o.wsUrl, {
      status: () => report(),
      synced: () => { report(); render(); },
      notice: n => {
        if (n.type === 'responses') { loadResponsesSoon(); return; }
        o.onNotice(n);
      },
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
    if (tr.origin === TYPING) { o.onTitle(formMeta(ydoc).title); return; }
    scheduleRender();
  });

  /** Ändern beim Bearbeiten: legt das Formular beim ersten Mal an. */
  async function change(fn: () => void, origin: string = LOCAL) {
    if (!canEdit) return;
    if (!created) {
      creating ??= o.ensureCreated();
      if (!(await creating)) { creating = null; return; }
      created = true;
    }
    ydoc.transact(fn, origin);
    // Fokus wandert (Enter, neue Frage): sofort zeichnen, sonst landet schnell
    // Getipptes noch im alten Feld.
    if (focusNext) render();
  }

  // ── Antworten laden ───────────────────────────────────────────────────────

  let loadTimer: ReturnType<typeof setTimeout> | null = null;
  function loadResponsesSoon() {
    if (loadTimer) clearTimeout(loadTimer);
    loadTimer = setTimeout(loadResponses, 250);
  }

  async function loadResponses() {
    if (!canEdit || !created || destroyed) return;
    try {
      const res = await fetch(`/api/forms/${encodeURIComponent(o.id)}/responses`, { headers: o.auth() });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { respError = data.error || 'Antworten ließen sich nicht laden.'; render(); return; }
      const before = responses?.length ?? 0;
      responses = Array.isArray(data.responses) ? data.responses : [];
      respError = '';
      // Einzeln: bei neuen Antworten auf der gerade gezeigten bleiben, sonst zur neuesten.
      if (single < 0 || single >= responses!.length || (single === before - 1 && responses!.length > before && respView !== 'single')) single = responses!.length - 1;
    } catch {
      respError = 'Keine Verbindung.';
    }
    render();
  }

  // ── Zeichnen ──────────────────────────────────────────────────────────────

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  let rendering = false;

  /** Neu zeichnen, ohne dem Tippenden Fokus und Cursor zu nehmen. */
  function render() {
    if (destroyed) return;
    const active = document.activeElement as HTMLInputElement | null;
    const focusKey = active && root.contains(active) ? active.dataset.f : undefined;
    const sel = focusKey && active && 'selectionStart' in active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    const scrollY = window.scrollY;

    const meta = formMeta(ydoc);
    o.onTitle(meta.title);
    rendering = true;
    root.classList.toggle('editing', canEdit && tab === 'edit');
    fillActive = false;
    const parts: HTMLElement[] = [];
    if (canEdit) parts.push(tabs());
    if (canEdit && tab === 'edit') parts.push(...editView(meta));
    else if (canEdit && tab === 'answers') parts.push(...answersView(meta));
    else parts.push(...fillView(meta, canEdit));
    root.classList.toggle('filling', fillActive);
    root.replaceChildren(...parts);
    // Höhe gleich jetzt, nicht erst im nächsten Bild: sonst ist die Seite
    // kurz niedriger und alles darunter springt.
    for (const t of root.querySelectorAll<HTMLTextAreaElement>('textarea[data-grow]')) autoGrow(t);
    if (openPop && !openPop.anchor.isConnected) openPop.close();

    const want = focusNext ?? focusKey;
    if (want) {
      const again = root.querySelector<HTMLInputElement>(`[data-f="${CSS.escape(want)}"]`);
      if (again) {
        again.focus({ preventScroll: !focusNext });
        if ('setSelectionRange' in again && (again.type === 'text' || again.tagName === 'TEXTAREA')) {
          const end = again.value.length;
          try { again.setSelectionRange(focusNext ? end : sel?.[0] ?? end, focusNext ? end : sel?.[1] ?? end); } catch { /* egal */ }
        }
        if (focusNext) again.scrollIntoView({ block: 'nearest' });
        focusNext = null;
      }
    }
    rendering = false;
    if (!focusNext && Math.abs(window.scrollY - scrollY) > 1) window.scrollTo(0, scrollY);
  }

  function focusLater(key: string) {
    focusNext = key;
    render();
  }

  function tabs(): HTMLElement {
    const bar = el('div', { class: 'pl-tabs fm-tabs', role: 'tablist', 'aria-label': 'Ansicht' });
    const list: [Tab, string, string?][] = [['edit', 'Fragen'], ['answers', 'Antworten', responses?.length ? String(responses.length) : undefined], ['preview', 'Vorschau']];
    for (const [t, label, count] of list) {
      const b = el('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === t) }, label);
      if (count) b.append(el('span', { class: 'fm-tab-count' }, count));
      b.addEventListener('click', () => {
        if (tab === t) return;
        tab = t;
        store.set(tabKey, t);
        previewSent = false;
        if (t === 'preview') { step = -1; shownStep = null; errors = {}; }
        if (t === 'answers') loadResponses();
        render();
        window.scrollTo(0, 0);
      });
      bar.append(b);
    }
    return bar;
  }

  // ── Fragen bauen ──────────────────────────────────────────────────────────

  /** Eingabefeld, das beim Tippen direkt ins Formular schreibt. */
  function field(key: string, value: string, write: (v: string) => void, attrs: Record<string, string> = {}, multiline = false): HTMLInputElement | HTMLTextAreaElement {
    const input = multiline
      ? el('textarea', { rows: '1', ...attrs }) as HTMLTextAreaElement
      : el('input', { type: 'text', ...attrs }) as HTMLInputElement;
    input.value = value;
    input.dataset.f = key;
    if (multiline) input.dataset.grow = '0';
    input.addEventListener('input', () => { if (multiline) autoGrow(input as HTMLTextAreaElement); change(() => write(input.value), TYPING); });
    input.addEventListener('change', scheduleRender);
    return input;
  }

  function editView(meta: ReturnType<typeof formMeta>): HTMLElement[] {
    const out: HTMLElement[] = [];
    const head = el('header', { class: 'fm-head' },
      field('meta:title', meta.title, v => setMeta(ydoc, { title: v }), { class: 'fm-title-input', placeholder: 'Titel', 'aria-label': 'Titel', maxlength: '300', enterkeyhint: 'next' }, true),
      field('meta:info', meta.info, v => setMeta(ydoc, { info: v }), { class: 'fm-info-input', placeholder: 'Beschreibung', 'aria-label': 'Beschreibung' }, true),
    );
    if (meta.closed) {
      const reopen = el('button', { type: 'button', class: 'hint-link' }, 'Wieder öffnen');
      reopen.addEventListener('click', () => change(() => setMeta(ydoc, { closed: false })));
      head.append(el('p', { class: 'fm-closed' }, 'Nimmt keine Antworten an. ', reopen));
    }
    out.push(head);

    const qs = formQuestions(ydoc);
    let n = 0;
    for (const q of qs) out.push(questionEditor(q, isQuestion(q.type) ? ++n : 0, qs));

    const add = el('button', { type: 'button', class: 't boxed fm-add' }, '+ Frage');
    add.addEventListener('click', () => typeMenu(add, null, t => newQuestion(t)));
    out.push(el('div', { class: 'fm-add-row' }, add));

    out.push(el('section', { class: 'fm-after' },
      el('h2', { class: 'fm-after-label' }, 'Nach dem Absenden'),
      field('meta:thanks', meta.thanks, v => setMeta(ydoc, { thanks: v }), { class: 'fm-thanks-input', placeholder: DEFAULT_THANKS, 'aria-label': 'Text nach dem Absenden' }, true),
    ));
    return out;
  }

  function newQuestion(type: QType, after?: string) {
    change(() => {
      const id = addQuestion(ydoc, { type }, after);
      if (id) focusNext = `${id}:title`;
    });
  }

  function questionEditor(q: Question, number: number, all: Question[]): HTMLElement {
    const isSection = q.type === 'section';
    const card = el('section', { class: `fm-q editing${isSection ? ' fm-section' : ''}`, 'data-q': q.id });

    const title = field(`${q.id}:title`, q.title, v => updateQuestion(ydoc, q.id, { title: v }), {
      class: 'fm-q-title-input', placeholder: isSection ? 'Abschnitt' : 'Frage', 'aria-label': isSection ? 'Abschnitt' : 'Frage', maxlength: '300', enterkeyhint: 'next',
    }, true);
    title.addEventListener('keydown', e => {
      const k = e as KeyboardEvent;
      if (k.key !== 'Enter' || k.isComposing || k.shiftKey) return;
      e.preventDefault();
      const first = hasOptions(q.type) ? q.options[0] : q.type === 'grid' ? q.rows[0] : null;
      if (first) focusLater(`${q.id}:${q.type === 'grid' ? 'rows' : 'options'}:${first.id}`);
      else (title as HTMLElement).blur();
    });

    const typeBtn = el('button', { type: 'button', class: 'fm-type', title: 'Art der Frage', 'aria-haspopup': 'menu' }, TYPE_LABEL[q.type], ico(ICON.chevron, 'fm-chev'));
    typeBtn.addEventListener('click', () => typeMenu(typeBtn, q.type, t => change(() => updateQuestion(ydoc, q.id, { type: t })), 'right'));

    const k = all.findIndex(x => x.id === q.id);
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      if (!q.note && !opened.has(q.id)) items.push(['Beschreibung', () => { opened.add(q.id); focusLater(`${q.id}:note`); }]);
      items.push(['Duplizieren', () => change(() => { const id = duplicateQuestion(ydoc, q.id); if (id) focusNext = `${id}:title`; })]);
      if (k > 0) items.push(['Nach oben', () => change(() => moveQuestion(ydoc, q.id, -1))]);
      if (k < all.length - 1) items.push(['Nach unten', () => change(() => moveQuestion(ydoc, q.id, 1))]);
      items.push(['Löschen', () => change(() => removeQuestion(ydoc, q.id)), 'danger']);
      popMenu(more, items);
    }, 'fm-more');

    card.append(el('div', { class: 'fm-q-head' },
      number ? el('span', { class: 'fm-num' }, `${number}`) : '',
      title,
      typeBtn,
      more,
    ));

    if (q.note || opened.has(q.id)) {
      const note = field(`${q.id}:note`, q.note, v => updateQuestion(ydoc, q.id, { note: v }), { class: 'fm-note-input', placeholder: 'Beschreibung', 'aria-label': 'Beschreibung' }, true);
      note.addEventListener('blur', () => { if (!rendering && !note.value.trim()) { opened.delete(q.id); scheduleRender(); } });
      card.append(note);
    }

    const body = el('div', { class: 'fm-q-body' });
    if (hasOptions(q.type)) {
      body.append(itemsEditor(q, 'options', i => glyph(q.type, i), i => `Option ${i + 1}`));
      if (q.type !== 'select') {
        if (q.other) {
          body.append(el('div', { class: 'fm-item fm-item-other' },
            glyph(q.type, q.options.length),
            el('span', { class: 'fm-other-label' }, 'Sonstiges …'),
            iconButton(ICON.x, '„Sonstiges“ entfernen', () => change(() => updateQuestion(ydoc, q.id, { other: false })), 'quiet'),
          ));
        }
      }
      const addRow = el('div', { class: 'fm-item-add' });
      const addOpt = el('button', { type: 'button', class: 't fm-add-item' }, '+ Option');
      addOpt.addEventListener('click', () => change(() => { const id = addItem(ydoc, q.id, 'options'); if (id) focusNext = `${q.id}:options:${id}`; }));
      addRow.append(addOpt);
      if (q.type !== 'select' && !q.other) {
        const addOther = el('button', { type: 'button', class: 't fm-add-item quiet' }, '+ Sonstiges');
        addOther.addEventListener('click', () => change(() => updateQuestion(ydoc, q.id, { other: true })));
        addRow.append(addOther);
      }
      body.append(addRow);
    } else if (q.type === 'grid') {
      const rowsCol = el('div', { class: 'fm-grid-col' }, el('div', { class: 'fm-sub' }, 'Zeilen'), itemsEditor(q, 'rows', i => el('span', { class: 'fm-glyph fm-glyph-num' }, `${i + 1}.`), i => `Zeile ${i + 1}`));
      const colsCol = el('div', { class: 'fm-grid-col' }, el('div', { class: 'fm-sub' }, 'Spalten'), itemsEditor(q, 'cols', () => glyph('choice', 0), i => `Spalte ${i + 1}`));
      for (const [col, key, label] of [[rowsCol, 'rows', '+ Zeile'], [colsCol, 'cols', '+ Spalte']] as const) {
        const b = el('button', { type: 'button', class: 't fm-add-item' }, label);
        b.addEventListener('click', () => change(() => { const id = addItem(ydoc, q.id, key); if (id) focusNext = `${q.id}:${key}:${id}`; }));
        col.append(b);
      }
      body.append(el('div', { class: 'fm-grid-edit' }, rowsCol, colsCol));
    } else if (q.type === 'scale') {
      const pick = (key: 'min' | 'max', values: number[], current: number) => {
        const s = el('select', { class: 'fm-select-small', 'aria-label': key === 'min' ? 'Von' : 'Bis' }) as HTMLSelectElement;
        for (const v of values) s.append(el('option', { value: String(v), ...(v === current ? { selected: '' } : {}) }, String(v)));
        s.addEventListener('change', () => change(() => updateQuestion(ydoc, q.id, { [key]: Number(s.value) })));
        return s;
      };
      body.append(
        el('div', { class: 'fm-scale-range' }, pick('min', [0, 1], q.min), el('span', { class: 'fm-dash' }, 'bis'), pick('max', [2, 3, 4, 5, 6, 7, 8, 9, 10], q.max)),
        el('div', { class: 'fm-scale-labels' },
          el('span', { class: 'fm-scale-n' }, String(q.min)),
          field(`${q.id}:lo`, q.lo, v => updateQuestion(ydoc, q.id, { lo: v }), { placeholder: 'Beschriftung (optional)', 'aria-label': `Beschriftung für ${q.min}`, maxlength: '200' }),
          el('span', { class: 'fm-scale-n' }, String(q.max)),
          field(`${q.id}:hi`, q.hi, v => updateQuestion(ydoc, q.id, { hi: v }), { placeholder: 'Beschriftung (optional)', 'aria-label': `Beschriftung für ${q.max}`, maxlength: '200' }),
        ),
      );
    } else if (q.type === 'rating') {
      const s = el('select', { class: 'fm-select-small', 'aria-label': 'Anzahl Sterne' }) as HTMLSelectElement;
      for (let v = 3; v <= 10; v++) s.append(el('option', { value: String(v), ...(v === q.max ? { selected: '' } : {}) }, `${v} Sterne`));
      s.addEventListener('change', () => change(() => updateQuestion(ydoc, q.id, { max: Number(s.value) })));
      const stars = el('div', { class: 'fm-stars fm-stars-preview', 'aria-hidden': 'true' });
      for (let v = 1; v <= q.max; v++) stars.append(ico(ICON.star, 'fm-star'));
      body.append(el('div', { class: 'fm-rating-edit' }, stars, s), el('div', { class: 'fm-scale-labels fm-rating-labels' },
        el('span', { class: 'fm-scale-n' }, '1'),
        field(`${q.id}:lo`, q.lo, v => updateQuestion(ydoc, q.id, { lo: v }), { placeholder: 'Beschriftung (optional)', 'aria-label': 'Beschriftung für einen Stern', maxlength: '200' }),
        el('span', { class: 'fm-scale-n' }, String(q.max)),
        field(`${q.id}:hi`, q.hi, v => updateQuestion(ydoc, q.id, { hi: v }), { placeholder: 'Beschriftung (optional)', 'aria-label': `Beschriftung für ${q.max} Sterne`, maxlength: '200' }),
      ));
    } else if (!isSection) {
      const hint: Partial<Record<QType, string>> = { text: 'Kurze Antwort', long: 'Längere Antwort', number: 'Zahl', email: 'name@beispiel.de', date: 'TT.MM.JJJJ', time: 'HH:MM' };
      body.append(el('div', { class: `fm-fake${q.type === 'long' ? ' long' : ''}` }, hint[q.type] || ''));
    }
    if (body.childNodes.length) card.append(body);

    if (!isSection) {
      const box = el('input', { type: 'checkbox', ...(q.required ? { checked: '' } : {}) }) as HTMLInputElement;
      box.addEventListener('change', () => change(() => updateQuestion(ydoc, q.id, { required: box.checked })));
      card.append(el('div', { class: 'fm-q-foot' }, el('label', { class: 'pl-check' }, box, 'Pflichtfrage')));
    }
    return card;
  }

  /** Kreis, Kästchen bzw. Nummer vor einer Option. */
  function glyph(type: QType, i: number): HTMLElement {
    if (type === 'select') return el('span', { class: 'fm-glyph fm-glyph-num' }, `${i + 1}.`);
    return el('span', { class: 'fm-letter', 'aria-hidden': 'true' }, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[i] ?? '·');
  }

  /** Liste zum Bearbeiten: Enter fügt an, Rücktaste im leeren Feld entfernt, Einfügen mehrerer Zeilen legt mehrere an. */
  function itemsEditor(q: Question, key: ListKey, mark: (i: number) => HTMLElement, placeholder: (i: number) => string): HTMLElement {
    const items: FormItem[] = key === 'options' ? q.options : key === 'rows' ? q.rows : q.cols;
    const list = el('div', { class: 'fm-items' });
    items.forEach((item, i) => {
      const fkey = `${q.id}:${key}:${item.id}`;
      const input = field(fkey, item.label, v => updateItem(ydoc, q.id, key, item.id, v), { placeholder: placeholder(i), 'aria-label': placeholder(i), maxlength: '200', enterkeyhint: 'next' }) as HTMLInputElement;
      if (fresh.has(fkey)) {
        input.addEventListener('blur', () => {
          if (rendering || !input.isConnected) return;
          if (fresh.delete(fkey) && !input.value.trim()) change(() => removeItem(ydoc, q.id, key, item.id));
        });
        input.addEventListener('input', () => { if (input.value.trim()) fresh.delete(fkey); });
      }
      input.addEventListener('keydown', e => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (fresh.has(fkey) && !input.value.trim()) { input.blur(); return; }
          change(() => {
            const id = addItem(ydoc, q.id, key, '', item.id);
            if (id) { fresh.add(`${q.id}:${key}:${id}`); focusNext = `${q.id}:${key}:${id}`; }
          });
        } else if (e.key === 'Backspace' && !input.value && items.length > 1) {
          e.preventDefault();
          fresh.delete(fkey);
          const prev = items[i - 1] ?? items[i + 1];
          change(() => { removeItem(ydoc, q.id, key, item.id); focusNext = `${q.id}:${key}:${prev.id}`; });
        } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && (e.altKey || e.metaKey)) {
          e.preventDefault();
          change(() => moveItem(ydoc, q.id, key, item.id, e.key === 'ArrowUp' ? -1 : 1));
        }
      });
      // Eine Liste einfügen (z. B. aus einer Tabelle): jede Zeile eine Option.
      input.addEventListener('paste', e => {
        const text = e.clipboardData?.getData('text/plain') || '';
        const lines = text.split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean);
        if (lines.length < 2) return;
        e.preventDefault();
        fresh.delete(fkey);
        change(() => {
          const startEmpty = !input.value.trim();
          let after: string = item.id;
          if (startEmpty) updateItem(ydoc, q.id, key, item.id, lines.shift()!);
          for (const l of lines) { const id = addItem(ydoc, q.id, key, l, after); if (id) after = id; }
          focusNext = `${q.id}:${key}:${after}`;
        });
      });
      const remove = items.length > 1
        ? iconButton(ICON.x, 'Entfernen', () => { fresh.delete(fkey); change(() => removeItem(ydoc, q.id, key, item.id)); }, 'quiet fm-item-x')
        : el('span', { class: 'pl-icon-space' });
      list.append(el('div', { class: 'fm-item' }, mark(i), input, remove));
    });
    return list;
  }

  // ── Ausfüllen (auch Vorschau) ─────────────────────────────────────────────
  // Wie ein Gespräch: erst Titel und Beschreibung, dann immer genau eine Frage
  // in der Mitte. Eine Auswahl führt von selbst zur nächsten, sonst Enter bzw.
  // „Weiter“. Buchstaben wählen Antworten, Ziffern Werte auf der Skala.

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const touch = () => matchMedia('(pointer: coarse)').matches;

  /** Was nacheinander gezeigt wird: Fragen und Abschnitte (leere Fragen ohne Titel nicht). */
  const stepList = () => formQuestions(ydoc).filter(q => q.type === 'section' ? !!(q.title.trim() || q.note.trim()) : q.title.trim() || hasOptions(q.type) || q.type === 'grid');

  function saveDraft() {
    if (canEdit) return; // Vorschau: nichts merken
    if (!Object.keys(values).length && !Object.keys(others).length && step < 0) store.del(draftKey);
    else store.set(draftKey, JSON.stringify({ values, others, step }));
  }

  function setValue(q: Question, v: unknown, redraw = true) {
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) delete values[q.id];
    else values[q.id] = v;
    if (errors[q.id]) { delete errors[q.id]; redraw = true; }
    saveDraft();
    if (redraw) render();
  }

  function go(i: number) {
    if (advanceTimer) { clearTimeout(advanceTimer); advanceTimer = null; }
    const steps = stepList();
    const to = Math.max(-1, Math.min(steps.length - 1, i));
    if (to === step) return;
    dir = to > step ? 1 : -1;
    step = to;
    if (step >= 0) protect();
    saveDraft();
    render();
    window.scrollTo(0, 0);
  }

  /** Nach einer Auswahl kurz stehen lassen (man sieht, was man gewählt hat), dann weiter. Nicht auf der letzten Frage. */
  function autoAdvance() {
    const at = step;
    if (at >= stepList().length - 1) return;
    if (advanceTimer) clearTimeout(advanceTimer);
    advanceTimer = setTimeout(() => { advanceTimer = null; if (step === at && fillActive) next(); }, 420);
  }

  /** Weiter: die aktuelle Frage prüfen, auf der letzten absenden. */
  function next() {
    if (sending) return;
    const steps = stepList();
    if (step < 0) { go(0); return; }
    const q = steps[step];
    if (!q) { go(0); return; }
    if (isQuestion(q.type)) {
      const err = checkAnswers([q], collect([q])).errors[q.id];
      if (err) { errors[q.id] = err; render(); return; }
    }
    if (step >= steps.length - 1) send(formQuestions(ydoc), canEdit);
    else go(step + 1);
  }

  function pick(q: Question, label: string) {
    const v = values[q.id];
    if (q.type === 'multi') {
      const picked = Array.isArray(v) ? (v as string[]) : [];
      setValue(q, picked.includes(label) ? picked.filter(x => x !== label) : [...picked, label]);
      return;
    }
    const off = v === label;
    setValue(q, off ? undefined : label);
    if (!off && label !== OTHER) autoAdvance();
  }

  function onKey(e: KeyboardEvent) {
    if (!fillActive || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector('dialog[open]') || openPop) return;
    const t = e.target as HTMLElement;
    if (e.key === 'Enter') {
      if (t.tagName === 'TEXTAREA' && e.shiftKey) return;
      if (t.closest('.fm-stepnav, .fm-done, .fm-tabs, #bar')) return;
      e.preventDefault();
      next();
      return;
    }
    if (t.matches('input, textarea, select') || step < 0) return;
    const q = stepList()[step];
    if (!q) return;
    if ((q.type === 'choice' || q.type === 'multi') && /^[a-z]$/i.test(e.key)) {
      const i = LETTERS.indexOf(e.key.toUpperCase());
      const opts = shownItems(q.options);
      if (i < opts.length) { e.preventDefault(); pick(q, opts[i].label.trim()); }
      else if (q.other && i === opts.length) { e.preventDefault(); focusLater(`fill:${q.id}:other`); }
    } else if ((q.type === 'scale' || q.type === 'rating') && /^\d$/.test(e.key)) {
      let n = Number(e.key);
      if (n === 0 && q.min > 0) n = 10;
      if (n < q.min || n > q.max) return;
      e.preventDefault();
      setValue(q, n);
      autoAdvance();
    } else if (e.key === 'ArrowDown' || e.key === 'PageDown') {
      e.preventDefault();
      next();
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      e.preventDefault();
      go(step - 1);
    }
  }
  document.addEventListener('keydown', onKey);

  const keyHint = (label: string) => (touch() ? '' : el('span', { class: 'fm-key' }, label));

  function fillView(meta: ReturnType<typeof formMeta>, preview: boolean): HTMLElement[] {
    fillActive = true;
    const stage = (anim: string, ...children: (Node | string)[]) => el('div', { class: 'fm-stage' }, el('div', { class: `fm-step ${anim}`.trim() }, ...children));
    const title = meta.title || (created ? 'Formular' : 'Neues Formular');

    if (meta.closed && !preview) {
      fillActive = false;
      return [stage('', el('h1', { class: 'fm-welcome-title' }, title), el('p', { class: 'fm-muted' }, 'Dieses Formular nimmt keine Antworten mehr an.'))];
    }
    if (preview ? previewSent : sentAt) {
      fillActive = false;
      const again = el('button', { type: 'button', class: 't boxed' }, preview ? 'Zurück zur Vorschau' : 'Noch eine Antwort senden');
      again.addEventListener('click', () => {
        if (preview) previewSent = false;
        else { sentAt = 0; store.del(sentKey); }
        step = -1;
        shownStep = null;
        render();
        window.scrollTo(0, 0);
      });
      return [stage('in-up fm-done', ico(ICON.sent, 'fm-done-ico'), richText(meta.thanks.trim() || DEFAULT_THANKS, 'fm-thanks'), el('div', { class: 'fm-done-actions' }, again))];
    }

    const steps = stepList();
    if (!steps.length) {
      fillActive = false;
      return [stage('', el('h1', { class: 'fm-welcome-title' }, title), el('p', { class: 'fm-muted' }, preview ? 'Noch keine Fragen.' : 'Dieses Formular hat noch keine Fragen.'))];
    }
    if (step >= steps.length) step = steps.length - 1;
    const anim = shownStep !== step ? (dir > 0 ? 'in-up' : 'in-down') : '';
    const entered = shownStep !== step;
    shownStep = step;

    const nextBtn = (label: string) => {
      const b = el('button', { type: 'button', class: 'fm-next', ...(sending ? { disabled: '' } : {}) }, sending ? 'Wird gesendet …' : label);
      b.addEventListener('click', next);
      return el('div', { class: 'fm-step-actions' }, b, sending ? '' : keyHint('Enter ↵'));
    };

    if (step < 0) {
      const parts: (Node | string)[] = [el('h1', { class: 'fm-welcome-title' }, title)];
      if (meta.info.trim()) parts.push(richText(meta.info.trim(), 'fm-welcome-info'));
      parts.push(nextBtn('Starten'));
      return [stage(anim, ...parts)];
    }

    const q = steps[step];
    const last = step === steps.length - 1;
    const err = errors[q.id];
    const parts: (Node | string)[] = [];
    if (q.type === 'section') {
      parts.push(el('h2', { class: 'fm-step-title fm-step-section' }, q.title.trim()));
      if (q.note.trim()) parts.push(richText(q.note.trim(), 'fm-step-note'));
    } else {
      const n = steps.slice(0, step + 1).filter(x => isQuestion(x.type)).length;
      const h = el('h2', { class: 'fm-step-title', id: `fm-l-${q.id}` }, el('span', { class: 'fm-step-num', 'aria-hidden': 'true' }, `${n}`, ico(ICON.right, 'fm-step-arrow')), q.title.trim() || 'Frage');
      if (q.required) h.append(el('span', { class: 'fm-req', title: 'Pflichtfrage', 'aria-label': 'Pflichtfrage' }, ' *'));
      parts.push(h);
      if (q.note.trim()) parts.push(richText(q.note.trim(), 'fm-step-note'));
      if (q.type === 'multi') parts.push(el('p', { class: 'fm-hint' }, 'Mehrere möglich'));
      parts.push(el('div', { class: `fm-control${err ? ' invalid' : ''}` }, control(q)));
      if (q.type === 'long' && !touch()) parts.push(el('p', { class: 'fm-hint' }, 'Umschalt ⇧ + Enter ↵ für eine neue Zeile'));
      if (err) parts.push(el('p', { class: 'fm-error', role: 'alert' }, err));
    }
    parts.push(nextBtn(last ? 'Absenden' : 'Weiter'));

    // Neue Frage: Eingabefeld gleich bereit (am Handy nicht, sonst springt die Tastatur auf).
    if (entered && !touch() && ['text', 'long', 'email', 'number', 'date', 'time', 'select'].includes(q.type)) focusNext = `fill:${q.id}`;

    const progress = el('div', { class: 'fm-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(steps.length), 'aria-valuenow': String(step + 1) }, el('span'));
    (progress.firstChild as HTMLElement).style.width = `${((step + 1) / steps.length) * 100}%`;
    const up = iconButton(ICON.up, 'Zurück', () => go(step - 1));
    const down = iconButton(ICON.down, 'Weiter', next, last ? 'off' : '');
    const nav = el('nav', { class: 'fm-stepnav', 'aria-label': 'Fragen' }, el('span', { class: 'fm-stepnav-pos' }, `${step + 1} / ${steps.length}`), up, down);
    const box = stage(anim, ...parts);
    box.firstElementChild!.setAttribute('data-q', q.id);
    return [box, progress, nav];
  }

  function control(q: Question): HTMLElement {
    const v = values[q.id];
    const fkey = `fill:${q.id}`;
    switch (q.type) {
      case 'text': case 'email': case 'number': case 'date': case 'time': {
        const attrs: Record<string, string> = { class: 'fm-input', 'aria-labelledby': `fm-l-${q.id}` };
        if (q.type === 'text') Object.assign(attrs, { type: 'text', maxlength: '500', autocomplete: /name/i.test(q.title) ? 'name' : 'off' });
        if (q.type === 'email') Object.assign(attrs, { type: 'email', inputmode: 'email', autocomplete: 'email', autocapitalize: 'off', spellcheck: 'false', placeholder: 'name@beispiel.de' });
        if (q.type === 'number') Object.assign(attrs, { type: 'text', inputmode: 'decimal', autocomplete: 'off' });
        if (q.type === 'date') Object.assign(attrs, { type: 'date' });
        if (q.type === 'time') Object.assign(attrs, { type: 'time' });
        const input = el('input', attrs) as HTMLInputElement;
        input.value = typeof v === 'string' ? v : '';
        input.dataset.f = fkey;
        input.addEventListener('input', () => setValue(q, input.value, false));
        if (q.type === 'number') input.classList.add('fm-input-num');
        if (q.type === 'date' || q.type === 'time') input.classList.add('fm-input-auto');
        return input;
      }
      case 'long': {
        const area = el('textarea', { class: 'fm-input fm-area', rows: '3', maxlength: '10000', 'aria-labelledby': `fm-l-${q.id}` }) as HTMLTextAreaElement;
        area.value = typeof v === 'string' ? v : '';
        area.dataset.f = fkey;
        area.dataset.grow = '84';
        area.addEventListener('input', () => { autoGrow(area); setValue(q, area.value, false); });
        return area;
      }
      case 'select': {
        const s = el('select', { class: 'fm-input fm-select', 'aria-labelledby': `fm-l-${q.id}` }) as HTMLSelectElement;
        s.dataset.f = fkey;
        s.append(el('option', { value: '' }, 'Auswählen …'));
        for (const it of shownItems(q.options)) s.append(el('option', { value: it.label.trim(), ...(v === it.label.trim() ? { selected: '' } : {}) }, it.label.trim()));
        s.classList.toggle('placeholder', !v);
        s.addEventListener('change', () => { setValue(q, s.value); if (s.value) autoAdvance(); });
        return s;
      }
      case 'choice': case 'multi': {
        const multi = q.type === 'multi';
        const picked: string[] = multi ? (Array.isArray(v) ? v as string[] : []) : typeof v === 'string' ? [v] : [];
        const list = el('div', { class: 'fm-options', role: multi ? 'group' : 'radiogroup', 'aria-labelledby': `fm-l-${q.id}` });
        const opts = shownItems(q.options).map(it => it.label.trim());
        const tick = (on: boolean) => { const c = ico(ICON.check, 'fm-opt-check'); if (!on) c.style.visibility = 'hidden'; return c; };
        opts.forEach((label, i) => {
          const on = picked.includes(label);
          const b = el('button', { type: 'button', class: `fm-opt${on ? ' on' : ''}`, role: multi ? 'checkbox' : 'radio', 'aria-checked': String(on), 'aria-label': label },
            el('span', { class: 'fm-letter', 'aria-hidden': 'true' }, LETTERS[i] ?? '·'), el('span', { class: 'fm-opt-label' }, label), tick(on));
          b.dataset.f = `${fkey}:${i}`;
          b.addEventListener('click', () => pick(q, label));
          list.append(b);
        });
        if (q.other) {
          const on = picked.includes(OTHER);
          const input = el('input', { type: 'text', class: 'fm-other-input', placeholder: 'Sonstiges', 'aria-label': 'Sonstiges', maxlength: '500' }) as HTMLInputElement;
          input.value = others[q.id] || '';
          input.dataset.f = `${fkey}:other`;
          input.addEventListener('input', () => {
            others[q.id] = input.value;
            const has = input.value.trim() !== '';
            if (has !== picked.includes(OTHER)) pick(q, OTHER);
            else saveDraft();
          });
          const letter = el('span', { class: 'fm-letter', 'aria-hidden': 'true' }, LETTERS[opts.length] ?? '·');
          const row = el('label', { class: `fm-opt fm-opt-other${on ? ' on' : ''}` }, letter, input, tick(on));
          letter.addEventListener('click', e => { e.preventDefault(); pick(q, OTHER); if (!picked.includes(OTHER)) focusLater(`${fkey}:other`); });
          list.append(row);
        }
        return list;
      }
      case 'scale': {
        const wrap = el('div', { class: 'fm-scale' });
        const row = el('div', { class: 'fm-scale-row', role: 'radiogroup', 'aria-labelledby': `fm-l-${q.id}` });
        for (let x = q.min; x <= q.max; x++) {
          const on = v === x;
          const b = el('button', { type: 'button', class: `fm-scale-btn${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on) }, String(x));
          b.dataset.f = `${fkey}:${x}`;
          b.addEventListener('click', () => { setValue(q, on ? undefined : x); if (!on) autoAdvance(); });
          row.append(b);
        }
        wrap.append(row);
        if (q.lo || q.hi) wrap.append(el('div', { class: 'fm-scale-ends' }, el('span', {}, q.lo), el('span', {}, q.hi)));
        return wrap;
      }
      case 'rating': {
        const row = el('div', { class: 'fm-stars', role: 'radiogroup', 'aria-labelledby': `fm-l-${q.id}` });
        const cur = typeof v === 'number' ? v : 0;
        for (let x = 1; x <= q.max; x++) {
          const b = el('button', { type: 'button', class: `fm-star-btn${x <= cur ? ' on' : ''}`, role: 'radio', 'aria-checked': String(x === cur), 'aria-label': `${x} von ${q.max}` });
          b.innerHTML = ICON.star;
          b.dataset.f = `${fkey}:${x}`;
          b.addEventListener('click', () => { setValue(q, cur === x ? undefined : x); if (cur !== x) autoAdvance(); });
          row.append(b);
        }
        if (!q.lo && !q.hi) return row;
        return el('div', { class: 'fm-rating' }, row, el('div', { class: 'fm-scale-ends' }, el('span', {}, q.lo), el('span', {}, q.hi)));
      }
      case 'grid': {
        const cur = (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, string>;
        const cols = shownItems(q.cols).map(c => c.label.trim());
        const grid = el('div', { class: 'fm-grid', style: `--cols: ${cols.length}` });
        grid.append(el('div', { class: 'fm-grid-row fm-grid-head', 'aria-hidden': 'true' }, el('span'), ...cols.map(c => el('span', { class: 'fm-grid-col-label' }, c))));
        shownItems(q.rows).forEach((r, ri) => {
          const row = r.label.trim();
          const line = el('div', { class: 'fm-grid-row', role: 'radiogroup', 'aria-label': row }, el('span', { class: 'fm-grid-row-label' }, row));
          cols.forEach((c, ci) => {
            const on = cur[row] === c;
            const b = el('button', { type: 'button', class: `fm-grid-cell${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on), 'aria-label': `${row}: ${c}`, 'data-col': c },
              el('span', { class: 'pl-box round' }));
            b.querySelector('.pl-box')!.innerHTML = on ? ICON.check : '';
            b.dataset.f = `${fkey}:${ri}:${ci}`;
            b.addEventListener('click', () => {
              const next = { ...cur };
              if (on) delete next[row]; else next[row] = c;
              setValue(q, Object.keys(next).length ? next : undefined);
              if (!on && shownItems(q.rows).every(r => next[r.label.trim()])) autoAdvance();
            });
            line.append(b);
          });
          grid.append(line);
        });
        return grid;
      }
      default:
        return el('div');
    }
  }

  /** Was abgeschickt wird: „Sonstiges“ durch den getippten Text ersetzt. */
  function collect(qs: Question[]): Record<string, unknown> {
    const raw: Record<string, unknown> = {};
    for (const q of qs) {
      let v = values[q.id];
      if (v === undefined) continue;
      if (q.type === 'choice' && v === OTHER) v = (others[q.id] || '').trim();
      if (q.type === 'multi' && Array.isArray(v)) v = v.map(x => (x === OTHER ? (others[q.id] || '').trim() : x)).filter(Boolean);
      raw[q.id] = v;
    }
    return raw;
  }

  async function send(qs: Question[], preview: boolean) {
    if (sending) return;
    const raw = collect(qs);
    const check = checkAnswers(qs, raw);
    errors = check.errors;
    if (!Object.keys(errors).length && !Object.keys(check.answers).length) {
      o.toast('Noch nichts ausgefüllt.');
      return;
    }
    if (Object.keys(errors).length) { showFirstError(); return; }
    if (preview) {
      previewSent = true;
      o.toast('Vorschau: Es wurde nichts gesendet.');
      render();
      window.scrollTo(0, 0);
      return;
    }
    if (!navigator.onLine) { o.toast('Offline. Absenden geht nur mit Verbindung.'); return; }
    sending = true;
    render();
    try {
      const ts = protect();
      const token = ts ? await ts.token().catch(() => '') : '';
      const res = await fetch(`/api/forms/${encodeURIComponent(o.id)}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: raw, token }),
      });
      // Ein Token gilt nur einmal: für die nächste Antwort ein neues.
      ts?.reset();
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.errors) { errors = data.errors; showFirstError(); }
        o.toast(data.error || 'Absenden ging nicht.');
        return;
      }
      values = {};
      others = {};
      errors = {};
      step = -1;
      shownStep = null;
      store.del(draftKey);
      sentAt = Date.now();
      store.set(sentKey, String(sentAt));
      window.scrollTo(0, 0);
    } catch {
      o.toast('Keine Verbindung. Deine Antworten bleiben hier stehen.');
    } finally {
      sending = false;
      render();
    }
  }

  /** Zur ersten Frage mit Fehler springen. */
  function showFirstError() {
    const i = stepList().findIndex(q => errors[q.id]);
    if (i >= 0 && i !== step) go(i);
    else render();
  }

  // ── Antworten auswerten ───────────────────────────────────────────────────

  function answersView(meta: ReturnType<typeof formMeta>): HTMLElement[] {
    const out: HTMLElement[] = [el('header', { class: 'fm-head' }, el('h1', { class: 'pl-title fm-title' }, meta.title || 'Formular'))];
    if (!responses) {
      out.push(el('p', { class: 'fm-empty' }, respError || (created ? 'Lädt …' : 'Noch keine Antworten.')));
      if (!responses && created && !respError) loadResponsesSoon();
      return out;
    }
    const qs = formQuestions(ydoc).filter(q => isQuestion(q.type));
    const total = responses.length;

    const bar = el('div', { class: 'fm-bar' });
    bar.append(el('span', { class: 'fm-stats' }, plural(total, 'Antwort', 'Antworten')));
    if (total) {
      const seg = el('div', { class: 'pl-filter', role: 'radiogroup', 'aria-label': 'Darstellung' });
      for (const [v, label] of [['summary', 'Übersicht'], ['single', 'Einzeln']] as const) {
        const b = el('button', { type: 'button', role: 'radio', 'aria-checked': String(respView === v) }, label);
        b.addEventListener('click', () => { respView = v; if (v === 'single' && (single < 0 || single >= total)) single = total - 1; render(); });
        seg.append(b);
      }
      bar.append(seg);
    }
    const accept = el('input', { type: 'checkbox', ...(meta.closed ? {} : { checked: '' }) }) as HTMLInputElement;
    accept.addEventListener('change', () => change(() => setMeta(ydoc, { closed: !accept.checked })));
    bar.append(el('label', { class: 'pl-check fm-accept' }, accept, 'Antworten annehmen'));
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      if (total) items.push(['Als CSV herunterladen', () => downloadCsv(qs)]);
      items.push(['Link zum Ausfüllen kopieren', copyLink]);
      if (total) items.push(['Alle Antworten löschen', deleteAll, 'danger']);
      popMenu(more, items);
    });
    bar.append(more);
    out.push(bar);

    if (!total) {
      const copy = el('button', { type: 'button', class: 't boxed' }, 'Link zum Ausfüllen kopieren');
      copy.addEventListener('click', copyLink);
      out.push(el('div', { class: 'pl-start-empty fm-no-answers' }, ico(ICON.form), el('p', {}, meta.closed ? 'Noch keine Antworten. Das Formular ist geschlossen.' : 'Noch keine Antworten.'), copy));
      return out;
    }
    if (respView === 'single') out.push(...singleView(qs));
    else for (const q of qs) out.push(summaryCard(q));
    return out;
  }

  function copyLink() {
    const url = location.hostname === 'md.veerka.mp' ? `https://forms.veerka.mp/${encodeURIComponent(o.id)}` : `${location.origin}/form/${encodeURIComponent(o.id)}`;
    navigator.clipboard.writeText(url).then(() => o.toast('Link kopiert.'), () => o.share());
  }

  async function deleteAll() {
    if (!responses?.length) return;
    if (!(await ask('Alle Antworten löschen?', `${plural(responses.length, 'Antwort geht', 'Antworten gehen')} endgültig verloren.`, 'Löschen'))) return;
    const res = await fetch(`/api/forms/${encodeURIComponent(o.id)}/responses`, { method: 'DELETE', headers: o.auth() });
    if (!res.ok) { o.toast('Löschen ging nicht.'); return; }
    loadResponses();
  }

  async function deleteOne(r: FormResponse) {
    if (!(await ask(`Antwort ${r.n} löschen?`, 'Sie ist danach endgültig weg.', 'Löschen'))) return;
    const res = await fetch(`/api/forms/${encodeURIComponent(o.id)}/responses/${encodeURIComponent(r.id)}`, { method: 'DELETE', headers: o.auth() });
    if (!res.ok) { o.toast('Löschen ging nicht.'); return; }
    loadResponses();
  }

  /** Balken mit Anzahl und Anteil. */
  function statRow(label: string, count: number, of: number, top = false): HTMLElement {
    const pct = of ? Math.round((count / of) * 100) : 0;
    const fill = el('span', { class: 'fm-stat-fill' });
    fill.style.width = `${pct}%`;
    return el('div', { class: `fm-stat${top && count ? ' top' : ''}` }, fill,
      el('span', { class: 'fm-stat-label' }, label),
      el('span', { class: 'fm-stat-n' }, String(count)),
      el('span', { class: 'fm-stat-pct' }, `${pct} %`));
  }

  function summaryCard(q: Question): HTMLElement {
    const list = responses!.map(r => r.answers[q.id]).filter((a): a is Answer => a !== undefined);
    const card = el('section', { class: 'fm-q fm-sum' });
    card.append(el('div', { class: 'fm-sum-head' }, el('h3', {}, q.title.trim() || 'Frage'), el('span', { class: 'fm-sum-n' }, plural(list.length, 'Antwort', 'Antworten'))));
    if (!list.length) { card.append(el('p', { class: 'fm-sum-none' }, 'Keine Antworten.')); return card; }

    if (hasOptions(q.type)) {
      const labels = shownItems(q.options).map(o => o.label.trim());
      const counts = new Map(labels.map(l => [l, 0]));
      const otherTexts: string[] = [];
      for (const a of list) {
        for (const x of Array.isArray(a) ? a : [String(a)]) {
          if (counts.has(x)) counts.set(x, counts.get(x)! + 1);
          else otherTexts.push(x);
        }
      }
      const max = Math.max(0, ...counts.values(), otherTexts.length);
      const rows = el('div', { class: 'fm-stats-list' });
      for (const [l, c] of counts) rows.append(statRow(l, c, list.length, c === max));
      if (otherTexts.length) rows.append(statRow('Sonstiges', otherTexts.length, list.length, otherTexts.length === max));
      card.append(rows);
      if (otherTexts.length) card.append(textList(`${q.id}:other`, otherTexts.reverse(), 'fm-other-list'));
    } else if (q.type === 'scale' || q.type === 'rating') {
      const nums = list.filter((a): a is number => typeof a === 'number');
      const avg = nums.reduce((s, x) => s + x, 0) / (nums.length || 1);
      const head = el('div', { class: 'fm-avg' }, el('span', { class: 'fm-avg-n' }, fmtNum(avg)), el('span', { class: 'fm-avg-of' }, q.type === 'rating' ? `von ${q.max} Sternen` : `Durchschnitt (${q.min} bis ${q.max})`));
      if (q.type === 'rating') {
        const stars = el('span', { class: 'fm-stars fm-stars-avg', 'aria-hidden': 'true' });
        for (let x = 1; x <= q.max; x++) stars.append(ico(ICON.star, `fm-star${x <= Math.round(avg) ? ' on' : ''}`));
        head.prepend(stars);
      }
      card.append(head);
      const rows = el('div', { class: 'fm-stats-list' });
      const counts: number[] = [];
      for (let x = q.min; x <= q.max; x++) counts.push(nums.filter(n => n === x).length);
      const max = Math.max(...counts);
      const order = q.type === 'rating' ? [...counts.keys()].reverse() : [...counts.keys()];
      for (const k of order) {
        const x = q.min + k;
        const end = x === q.min && q.lo ? ` · ${q.lo}` : x === q.max && q.hi ? ` · ${q.hi}` : '';
        const label = q.type === 'rating' ? `${'★'.repeat(x)}${end}` : `${x}${end}`;
        rows.append(statRow(label, counts[k], nums.length, counts[k] === max));
      }
      card.append(rows);
    } else if (q.type === 'number') {
      const nums = list.filter((a): a is number => typeof a === 'number');
      const sum = nums.reduce((s, x) => s + x, 0);
      card.append(el('div', { class: 'fm-numbers' },
        ...([['Summe', sum], ['Durchschnitt', sum / (nums.length || 1)], ['Kleinste', Math.min(...nums)], ['Größte', Math.max(...nums)]] as const).map(([l, n]) =>
          el('div', { class: 'fm-number' }, el('span', { class: 'fm-number-n' }, fmtNum(n, 2)), el('span', { class: 'fm-number-l' }, l)))));
    } else if (q.type === 'grid') {
      const rows = shownItems(q.rows).map(r => r.label.trim());
      const cols = shownItems(q.cols).map(c => c.label.trim());
      const table = el('table', { class: 'fm-grid-table' });
      table.append(el('thead', {}, el('tr', {}, el('th'), ...cols.map(c => el('th', {}, c)))));
      const tbody = el('tbody');
      for (const r of rows) {
        const counts = cols.map(c => list.filter(a => typeof a === 'object' && !Array.isArray(a) && (a as Record<string, string>)[r] === c).length);
        const all = counts.reduce((s, x) => s + x, 0);
        const tr = el('tr', {}, el('th', { scope: 'row' }, r));
        counts.forEach(c => {
          const td = el('td', {}, c ? String(c) : '·');
          if (c) td.style.setProperty('--share', String(c / all));
          if (c) td.classList.add('has');
          tr.append(td);
        });
        tbody.append(tr);
      }
      table.append(tbody);
      card.append(el('div', { class: 'fm-grid-scroll' }, table));
    } else {
      const texts = [...list].reverse().map(a => shownAnswer(q, a));
      // Gleiche Antworten zusammenfassen (z. B. Datum, Uhrzeit, kurze Antworten).
      if (q.type !== 'long') {
        const counts = new Map<string, number>();
        for (const t of texts) counts.set(t, (counts.get(t) || 0) + 1);
        if (counts.size < texts.length) {
          card.append(textList(q.id, [...counts].sort((a, b) => b[1] - a[1]).map(([t, c]) => (c > 1 ? `${t}  ×${c}` : t))));
          return card;
        }
      }
      card.append(textList(q.id, texts));
    }
    return card;
  }

  function textList(key: string, texts: string[], cls = ''): HTMLElement {
    const LIMIT = 6;
    const all = expanded.has(key);
    const ul = el('ul', { class: `fm-texts ${cls}`.trim() });
    for (const t of all ? texts : texts.slice(0, LIMIT)) {
      const m = /^(.*)  ×(\d+)$/s.exec(t);
      ul.append(m ? el('li', {}, m[1], el('span', { class: 'fm-times' }, `×${m[2]}`)) : el('li', {}, t));
    }
    if (texts.length <= LIMIT) return ul;
    const b = el('button', { type: 'button', class: 't fm-more-texts' }, all ? 'Weniger zeigen' : `Alle ${texts.length} zeigen`);
    b.addEventListener('click', () => { if (all) expanded.delete(key); else expanded.add(key); render(); });
    return el('div', {}, ul, b);
  }

  function singleView(qs: Question[]): HTMLElement[] {
    const total = responses!.length;
    const r = responses![single];
    const prev = iconButton(ICON.left, 'Vorige Antwort', () => { single = Math.max(0, single - 1); render(); }, single <= 0 ? 'off' : '');
    const next = iconButton(ICON.right, 'Nächste Antwort', () => { single = Math.min(total - 1, single + 1); render(); }, single >= total - 1 ? 'off' : '');
    const del = iconButton(ICON.trash, 'Antwort löschen', () => deleteOne(r), 'quiet');
    const nav = el('div', { class: 'fm-single-nav' },
      prev,
      el('span', { class: 'fm-single-pos' }, `${single + 1} von ${total}`),
      next,
      el('span', { class: 'fm-single-when', title: fmtWhen(r.at) }, `Nr. ${r.n} · ${fmtWhen(r.at)} · ${ago(r.at)}`),
      del,
    );
    const card = el('section', { class: 'fm-q fm-single' });
    for (const q of qs) {
      const a = r.answers[q.id];
      card.append(el('div', { class: 'fm-single-row' },
        el('div', { class: 'fm-single-q' }, q.title.trim() || 'Frage'),
        a === undefined ? el('div', { class: 'fm-single-a none' }, '–') : richText(shownAnswer(q, a), 'fm-single-a')));
    }
    // Antworten auf Fragen, die es nicht mehr gibt.
    const known = new Set(qs.map(q => q.id));
    const gone = Object.entries(r.answers).filter(([k]) => !known.has(k));
    if (gone.length) {
      card.append(el('div', { class: 'fm-sub fm-gone' }, 'Gelöschte Fragen'));
      for (const [, a] of gone) card.append(el('div', { class: 'fm-single-row' }, richText(answerText(a), 'fm-single-a')));
    }
    return [nav, card];
  }

  function downloadCsv(qs: Question[]) {
    if (!responses?.length) return;
    const cols: { head: string; get: (r: FormResponse) => string; numeric?: boolean }[] = [
      { head: 'Nr.', get: r => String(r.n), numeric: true },
      { head: 'Zeitpunkt', get: r => fmtWhen(r.at) },
    ];
    for (const q of qs) {
      const title = q.title.trim() || 'Frage';
      if (q.type === 'grid') {
        for (const row of shownItems(q.rows)) {
          const rl = row.label.trim();
          cols.push({ head: `${title} [${rl}]`, get: r => { const a = r.answers[q.id]; return a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, string>)[rl] || '' : ''; } });
        }
      } else {
        cols.push({ head: title, get: r => shownAnswer(q, r.answers[q.id]), numeric: q.type === 'number' || q.type === 'scale' || q.type === 'rating' });
      }
    }
    // Excel-Formel-Schutz: fremde Antworten mit führendem =, +, -, @, Tab oder CR entschärfen.
    const safe = (s: string, numeric = false) => (!numeric && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
    const cell = (s: string, numeric = false) => {
      const v = safe(s, numeric);
      return /[";\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    };
    // Semikolon und BOM: So öffnet Excel mit deutschen Einstellungen die Datei richtig.
    const lines = [cols.map(c => cell(c.head)).join(';'), ...responses.map(r => cols.map(c => cell(c.get(r), c.numeric)).join(';'))];
    const blob = new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
    const name = (formMeta(ydoc).title.trim() || o.id).replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-').toLowerCase() || 'formular';
    const a = el('a', { href: URL.createObjectURL(blob), download: `${name}-antworten.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** KI-Prompt mit dem Bearbeiten-Link; noch nicht angelegt: erst anlegen. */
  async function openAi() {
    if (!created) {
      creating ??= o.ensureCreated();
      if (!(await creating)) { creating = null; return; }
      created = true;
    }
    const key = o.auth()['x-edit-key'];
    aiPrompt('form', key ? { id: o.id, key, empty: !formQuestions(ydoc).length } : undefined);
  }

  // ── Start ─────────────────────────────────────────────────────────────────

  render();
  local.then(() => {
    if (!o.exists && canEdit) focusLater('meta:title');
    if (canEdit && created) loadResponses();
  });

  return {
    markdown: () => formMarkdown(ydoc),
    title: () => formMeta(ydoc).title,
    setEditable(on) {
      canEdit = on;
      setAwareness();
      if (on && created) loadResponses();
      render();
    },
    setName(name) {
      myName = name;
      setAwareness();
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
      const items: MenuItem[] = [];
      if (canEdit && created) {
        const { closed } = formMeta(ydoc);
        items.push([closed ? 'Antworten wieder annehmen' : 'Keine Antworten mehr annehmen', () => change(() => setMeta(ydoc, { closed: !closed }))]);
        if (responses?.length) items.push(['Antworten als CSV', () => downloadCsv(formQuestions(ydoc).filter(q => isQuestion(q.type)))]);
      }
      if (canEdit) items.push(['Mit KI bearbeiten', () => openAi()]);
      return items;
    },
    destroy() {
      destroyed = true;
      openPop?.close();
      document.removeEventListener('keydown', onKey);
      turnstile?.remove();
      if (advanceTimer) clearTimeout(advanceTimer);
      if (loadTimer) clearTimeout(loadTimer);
      provider?.disconnect();
      awareness.destroy();
      idb.destroy();
      ydoc.destroy();
      root.remove();
    },
  };
}

// ── /form: eigene Formulare ─────────────────────────────────────────────────

export function startFormStart() {
  const app = $('#app')!;
  document.body.classList.add('is-form');
  document.body.dataset.mode = 'view';
  const brand = el('button', { type: 'button', class: 'brand', title: 'Menü', 'aria-haspopup': 'dialog' }, 'md');
  brand.addEventListener('click', () => menu('left', toolMenu('form')));
  const right = el('nav', { class: 'bar-right' });
  document.body.prepend(el('header', { id: 'bar' }, el('div', { class: 'bar-left' }, brand), right));
  if (!account.user && account.enabled) {
    const b = el('button', { type: 'button', class: 't', title: 'Mit Google anmelden' }, 'Anmelden');
    b.addEventListener('click', () => account.login('/form'));
    right.append(b);
  } else if (account.user) {
    const b = el('button', { type: 'button', class: 't', title: 'Konto' }, account.user.name.split(' ')[0]);
    b.addEventListener('click', () => menu('right', accountItems()));
    right.append(b);
  }

  const main = el('div', { class: 'fm pl-start' });
  app.append(main);
  const draw = () => {
    const list = recent.list().filter(r => r.kind === 'form' && !r.trashed);
    const own = list.filter(r => r.own), other = list.filter(r => !r.own);
    const newBtn = el('button', { type: 'button', class: 't boxed' }, NEW.form[0]);
    newBtn.addEventListener('click', NEW.form[1]);
    const aiBtn = el('button', { type: 'button', class: 't' }, 'Mit KI erstellen');
    aiBtn.addEventListener('click', () => aiPrompt('form'));
    main.replaceChildren(el('header', { class: 'pl-head' }, el('h1', { class: 'pl-title' }, 'Formulare'), el('div', { class: 'pl-start-actions' }, aiBtn, newBtn)));
    const section = (title: string, items: typeof list) => {
      if (!items.length) return;
      main.append(el('h2', { class: 'pl-day' }, title));
      const ul = el('div', { class: 'pl-list' });
      for (const r of items) {
        const link = el('a', { href: `/form/${encodeURIComponent(r.id)}`, class: 'pl-list-row' }, el('span', {}, r.title || r.id), el('span', { class: 'pl-list-meta' }, ago(r.at)));
        if (r.own) { ul.append(link); continue; }
        const remove = iconButton(ICON.x, 'Aus der Liste entfernen', async () => {
          if (!(await ask('Aus der Liste entfernen?', `„${r.title || r.id}“ verschwindet aus deiner Liste. Über den Link kommst du wieder hin.`, 'Entfernen'))) return;
          recent.remove(r.id);
        }, 'quiet pl-list-remove');
        ul.append(el('div', { class: 'pl-list-item' }, link, remove));
      }
      main.append(ul);
    };
    section('Meine Formulare', own);
    section('Ausgefüllt', other);
    if (!list.length) main.append(el('div', { class: 'pl-start-empty' }, ico(ICON.form), el('p', {}, 'Noch keine Formulare.')));
  };
  draw();
  recent.onChange(draw);
  account.sync().then(changed => { if (changed) draw(); });
}
