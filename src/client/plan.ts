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
  addOption, addPoll, addShift, addTask, cleanName, dayLabel, duplicateShift, duration, minutes, planBlocks, planMarkdown, planMeta,
  removeBlock, removeOption, removeTask, setMeta, signupsByTask, timeRange, updateBlock, updateOption, updateTask, votesOf,
  MAX_NEED, type PlanPoll, type PlanShift, type Pick, type Signup,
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
  pin: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14z"/><circle cx="8" cy="6.5" r="1.5"/></svg>',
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

function nextDay(date: string): string {
  if (!date) return '';
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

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
  async function act(body: Record<string, unknown>, key: string, asPlanner = false): Promise<boolean> {
    if (!created) return false;
    if (!navigator.onLine) { o.toast('Offline. Eintragen geht nur mit Verbindung.'); return false; }
    busy.add(key);
    render();
    try {
      const res = await fetch(`/api/plans/${encodeURIComponent(o.id)}/act`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(asPlanner ? o.auth() : {}) },
        body: JSON.stringify({ ...body, token: myToken }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { o.toast(data.error || 'Ging nicht.'); return false; }
      return true;
    } catch {
      o.toast('Keine Verbindung.');
      return false;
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

  function vote(anchor: HTMLElement, p: PlanPoll, option: string) {
    withName(anchor, async name => {
      const cur = localPicks.get(p.id)?.picks ?? myVote(p)?.picks ?? {};
      const next: Record<string, Pick> = { ...cur };
      // Antippen schaltet weiter: nichts → ja → (vielleicht →) nichts.
      const now = cur[option];
      if (!now) next[option] = 1;
      else if (now === 1 && p.maybe) next[option] = 2;
      else delete next[option];
      if (!p.multi && next[option] === 1) for (const k of Object.keys(next)) if (k !== option && next[k] === 1) delete next[k];
      const entry = { picks: next, n: (localPicks.get(p.id)?.n ?? 0) + 1 };
      localPicks.set(p.id, entry);
      render();
      const ok = await act({ type: 'vote', block: p.id, name, picks: next }, `v:${p.id}`);
      const latest = localPicks.get(p.id);
      if (latest && (latest.n === entry.n || !ok)) localPicks.delete(p.id);
      render();
    });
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

  /** Neu zeichnen, ohne dem Tippenden Fokus und Cursor zu nehmen. */
  function render() {
    if (destroyed) return;
    const active = document.activeElement as HTMLInputElement | null;
    const focusKey = active && root.contains(active) ? active.dataset.f : undefined;
    const sel = focusKey && 'selectionStart' in active! ? [active!.selectionStart, active!.selectionEnd] : null;
    const scrollY = window.scrollY;

    const meta = planMeta(ydoc);
    o.onTitle(meta.title);
    root.classList.toggle('planning', planning());
    root.replaceChildren(header(meta), ...body(meta));

    if (focusKey) {
      const again = root.querySelector<HTMLInputElement>(`[data-f="${CSS.escape(focusKey)}"]`);
      if (again) {
        again.focus({ preventScroll: true });
        if (sel && again.setSelectionRange && again.type !== 'date' && again.type !== 'time' && again.type !== 'number') {
          try { again.setSelectionRange(sel[0], sel[1]); } catch { /* egal */ }
        }
      }
    }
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

    // Schichten nach Tagen.
    let day: string | null = null;
    let shown = 0;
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

    if (planning()) {
      const add = el('div', { class: 'pl-add' });
      const addS = el('button', { type: 'button', class: 't boxed' }, '+ Schicht');
      addS.addEventListener('click', () => newShift(shifts[shifts.length - 1]));
      const addP = el('button', { type: 'button', class: 't boxed' }, '+ Umfrage');
      addP.addEventListener('click', () => change(() => { const id = addPoll(ydoc, { options: ['', ''] }); focusLater(`${id}:title`); }));
      add.append(addS, addP);
      if (!blocks.length) {
        const ai = el('button', { type: 'button', class: 't pl-ai-btn' }, 'Mit KI erstellen');
        ai.addEventListener('click', () => openAi(true));
        add.append(ai);
      }
      out.push(add);
    } else if (!shown && !(polls.length && filter === 'all')) {
      out.push(el('p', { class: 'pl-empty' }, filter === 'mine' ? 'Du hast dich noch nirgends eingetragen.' : filter === 'free' ? 'Alles belegt.' : 'Noch keine Schichten.'));
    }
    return out;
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
      if (t.type === 'time') { try { t.showPicker?.(); } catch { /* nicht überall erlaubt */ } }
    }));
  }

  /** Neue Schicht: schließt an die letzte an (gleicher Tag, gleiche Länge, gleiche Aufgaben). */
  function newShift(last?: PlanShift) {
    change(() => {
      let id: string | null;
      if (last) {
        const len = minutes(last.start, last.end);
        const start = last.end || last.start;
        id = duplicateShift(ydoc, last.id, { title: last.title ? nextTitle(last.title) : '', start, end: len && start ? addMinutes(start, len) : '', note: '' });
      } else {
        id = addShift(ydoc, { title: 'Schicht 1', date: today(), need: 1 });
      }
      if (id) focusLater(`${id}:title`);
    });
  }

  // ── Schicht: Ansicht zum Eintragen ────────────────────────────────────────

  function shiftCard(s: PlanShift, byTask: Map<string, Signup[]>, past: boolean): HTMLElement {
    const closed = planMeta(ydoc).closed;
    let need = 0, have = 0;
    for (const t of s.tasks) { need += t.need; have += Math.min(t.need, byTask.get(`${s.id}|${t.id}`)?.length || 0); }
    const mineHere = s.tasks.some(t => byTask.get(`${s.id}|${t.id}`)?.some(x => isMine(x.pid)));
    const card = el('section', { class: `pl-card pl-shift${have >= need ? ' full' : ''}${mineHere ? ' mine' : ''}${past ? ' past' : ''}` });
    const len = duration(minutes(s.start, s.end));
    card.append(el('div', { class: 'pl-card-head' },
      el('div', { class: 'pl-when' }, el('span', { class: 'pl-time' }, timeRange(s) || 'Ganztägig'), len ? el('span', { class: 'pl-len' }, len) : ''),
      el('h3', {}, s.title || 'Schicht'),
      el('span', { class: 'pl-count', title: `${have} von ${need} Plätzen belegt` }, `${have}/${need}`),
    ));
    if (s.note.trim()) card.append(richText(s.note.trim(), 'pl-note'));
    const single = s.tasks.length === 1 && !s.tasks[0].name;
    const rows = el('div', { class: 'pl-tasks' });
    for (const t of s.tasks) {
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
            b.addEventListener('click', () => signup(b, s.id, t.id, mineHere));
          }
          people.append(b);
        }
      }
      rows.append(el('div', { class: single ? 'pl-task single' : 'pl-task' }, single ? '' : el('span', { class: 'pl-task-name' }, t.name || 'Aufgabe'), people));
    }
    card.append(rows);
    return card;
  }

  // ── Schicht: Planen ───────────────────────────────────────────────────────

  /** Uhrzeitfeld, oder solange leer ein „+ Uhrzeit“ (ein leeres Feld sähe in Safari schon ausgefüllt aus). */
  function timeField(s: PlanShift, k: 'start' | 'end'): HTMLElement {
    const key = `${s.id}:${k}`;
    if (!s[k] && !opened.has(key)) {
      const b = el('button', { type: 'button', class: 't pl-add-time' }, k === 'start' ? '+ Uhrzeit' : '+ Ende');
      b.addEventListener('click', () => { opened.add(key); render(); focusLater(key, false); });
      return b;
    }
    const i = el('input', { type: 'time', value: s[k], 'aria-label': k === 'start' ? 'Beginn' : 'Ende', step: '300' }) as HTMLInputElement;
    i.dataset.f = key;
    i.addEventListener('change', () => change(() => updateBlock(ydoc, s.id, k === 'start' && !i.value ? { start: '', end: '' } : { [k]: i.value })));
    i.addEventListener('blur', () => { if (!i.value && opened.delete(key)) scheduleRender(); });
    return i;
  }

  function noteField(id: string, note: string): HTMLElement | null {
    if (!note && !opened.has(`${id}:note`)) return null;
    const f = field(`${id}:note`, note, v => updateBlock(ydoc, id, { note: v }), { class: 'pl-note-input', placeholder: 'Notiz', 'aria-label': 'Notiz' }, true);
    f.addEventListener('blur', () => { if (!f.value.trim() && opened.delete(`${id}:note`)) scheduleRender(); });
    return f;
  }

  const noteItem = (id: string, note: string): [string, () => void] | null =>
    note || opened.has(`${id}:note`) ? null : ['Notiz', () => { opened.add(`${id}:note`); render(); focusLater(`${id}:note`, false); }];

  function shiftEditor(s: PlanShift, byTask: Map<string, Signup[]>): HTMLElement {
    const card = el('section', { class: 'pl-card pl-shift editing' });
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      const note = noteItem(s.id, s.note);
      if (note) items.push(note);
      items.push(
        ['Duplizieren', () => change(() => { const id = duplicateShift(ydoc, s.id, { title: s.title ? nextTitle(s.title) : '', start: s.end || s.start, end: s.end ? addMinutes(s.end, minutes(s.start, s.end)) : '' }); if (id) focusLater(`${id}:title`); })],
        ['Am nächsten Tag', () => change(() => { const id = duplicateShift(ydoc, s.id, { date: nextDay(s.date) }); if (id) focusLater(`${id}:title`); })],
        ['Löschen', async () => {
          const n = s.tasks.reduce((sum, t) => sum + (byTask.get(`${s.id}|${t.id}`)?.length || 0), 0);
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
    const date = el('input', { type: 'date', value: s.date, 'aria-label': 'Datum' }) as HTMLInputElement;
    date.dataset.f = `${s.id}:date`;
    date.addEventListener('change', () => change(() => updateBlock(ydoc, s.id, { date: date.value })));
    const when = el('div', { class: 'pl-edit-row pl-when-edit' }, date, timeField(s, 'start'));
    if (s.start) when.append(...(s.end || opened.has(`${s.id}:end`) ? [el('span', { class: 'pl-dash' }, '–')] : []), timeField(s, 'end'));
    card.append(when);
    const note = noteField(s.id, s.note);
    if (note) card.append(note);

    const rows = el('div', { class: 'pl-tasks' });
    for (const t of s.tasks) {
      const list = byTask.get(`${s.id}|${t.id}`) || [];
      const stepper = el('div', { class: 'pl-stepper', title: 'Plätze' },
        iconButton(ICON.minus, 'Ein Platz weniger', () => change(() => updateTask(ydoc, s.id, t.id, { need: t.need - 1 })), t.need <= 1 ? 'off' : ''),
        el('span', { class: 'pl-need' }, String(t.need)),
        iconButton(ICON.plus, 'Ein Platz mehr', () => change(() => updateTask(ydoc, s.id, t.id, { need: t.need + 1 })), t.need >= MAX_NEED ? 'off' : ''),
      );
      const remove = s.tasks.length > 1
        ? iconButton(ICON.x, 'Aufgabe entfernen', async () => {
          if (list.length && !(await ask('Aufgabe entfernen?', `${list.length === 1 ? 'Eine Person ist' : `${list.length} Personen sind`} dafür eingetragen.`, 'Entfernen'))) return;
          change(() => removeTask(ydoc, s.id, t.id));
        }, 'quiet')
        : el('span', { class: 'pl-icon-space' });
      const people = el('div', { class: 'pl-people' });
      for (const x of list) {
        people.append(el('span', { class: 'pl-slot' }, x.name, iconButton(ICON.x, `${x.name} austragen`, () => unsign(x, true), 'quiet')));
      }
      if (list.length < t.need) {
        const add = el('input', { type: 'text', class: 'pl-add-person', placeholder: '+ Person', 'aria-label': 'Person eintragen', maxlength: '60' }) as HTMLInputElement;
        add.dataset.f = `${s.id}:${t.id}:add`;
        add.addEventListener('keydown', async e => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const name = cleanName(add.value);
          if (!name) return;
          add.value = '';
          await act({ type: 'signup', block: s.id, task: t.id, name }, `t:${s.id}|${t.id}`, true);
        });
        people.append(add);
      }
      rows.append(el('div', { class: 'pl-task editing' },
        el('div', { class: 'pl-task-line' },
          field(`${s.id}:${t.id}:name`, t.name, v => updateTask(ydoc, s.id, t.id, { name: v }), { placeholder: s.tasks.length === 1 ? 'Aufgabe (optional)' : 'Aufgabe', 'aria-label': 'Aufgabe', maxlength: '60' }),
          stepper, remove),
        people,
      ));
    }
    const addTaskBtn = el('button', { type: 'button', class: 't pl-add-task' }, '+ Aufgabe');
    addTaskBtn.addEventListener('click', () => change(() => { const id = addTask(ydoc, s.id, '', 1); if (id) focusLater(`${s.id}:${id}:name`); }));
    rows.append(addTaskBtn);
    card.append(rows);
    return card;
  }

  // ── Umfrage ───────────────────────────────────────────────────────────────

  function pollCard(p: PlanPoll): HTMLElement {
    const closed = planMeta(ydoc).closed;
    const votes = votesOf(ydoc, p.id);
    const mine = localPicks.get(p.id)?.picks ?? myVote(p)?.picks ?? {};
    const card = el('section', { class: 'pl-card pl-poll' });
    card.append(el('div', { class: 'pl-card-head' },
      el('h3', {}, p.title || 'Umfrage'),
      el('span', { class: 'pl-count' }, votes.length === 1 ? '1 Antwort' : `${votes.length} Antworten`),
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
    if (p.maybe && !closed) card.append(el('p', { class: 'pl-legend' }, svgIcon(ICON.check), 'ja', svgIcon(ICON.maybe), 'vielleicht'));
    return card;
  }

  function pollEditor(p: PlanPoll): HTMLElement {
    const votes = votesOf(ydoc, p.id);
    const card = el('section', { class: 'pl-card pl-poll editing' });
    const more = iconButton(ICON.more, 'Mehr', () => {
      const items: [string, () => void, string?][] = [];
      const note = noteItem(p.id, p.note);
      if (note) items.push(note);
      items.push(['Löschen', async () => {
        if (votes.length && !(await ask('Umfrage löschen?', `${votes.length === 1 ? 'Eine Antwort geht' : `${votes.length} Antworten gehen`} verloren.`, 'Löschen'))) return;
        change(() => removeBlock(ydoc, p.id));
      }, 'danger']);
      popMenu(more, items);
    });
    card.append(el('div', { class: 'pl-edit-row' },
      field(`${p.id}:title`, p.title, v => updateBlock(ydoc, p.id, { title: v }), { class: 'pl-h3-input', placeholder: 'Frage', 'aria-label': 'Frage', maxlength: '120' }),
      more,
    ));
    const note = noteField(p.id, p.note);
    if (note) card.append(note);
    const list = el('div', { class: 'pl-options' });
    for (const opt of p.options) {
      const n = votes.filter(v => v.picks[opt.id]).length;
      list.append(el('div', { class: 'pl-task-line' },
        field(`${p.id}:${opt.id}`, opt.label, v => updateOption(ydoc, p.id, opt.id, v), { placeholder: 'Antwort', 'aria-label': 'Antwort', maxlength: '120' }),
        el('span', { class: 'pl-opt-count' }, n ? String(n) : ''),
        iconButton(ICON.x, 'Antwort entfernen', () => change(() => removeOption(ydoc, p.id, opt.id)), 'quiet'),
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
    ));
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
    const shifts = blocks.filter((b): b is PlanShift => b.type === 'shift');
    // Mehrere Tage: Wochentag auch an jeder Schicht (oben in einer Spalte fehlt sonst der Tag).
    const multiDay = new Set(shifts.map(s => s.date)).size > 1;
    const short = (d: string) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' }) : '');
    let day: string | null = null;
    for (const s of shifts) {
      const item = el('div', { class: 'pp-keep' });
      if (s.date !== day) { day = s.date; item.append(el('h2', {}, dayLabel(s.date))); }
      const table = el('table', { class: 'pp-shift' });
      const title = [[multiDay ? short(s.date) : '', timeRange(s)].filter(Boolean).join(' '), s.title].filter(Boolean).join('  ·  ') || 'Schicht';
      table.append(el('thead', {}, el('tr', {}, el('th', { colspan: '2' }, title))));
      const tb = el('tbody');
      const single = s.tasks.length === 1 && !s.tasks[0].name;
      for (const t of s.tasks) {
        const names = el('td', { class: 'pp-names' });
        const list = byTask.get(`${s.id}|${t.id}`) || [];
        list.forEach((x, i) => names.append(...(i ? [', '] : []), el('span', { class: 'pp-name' }, x.name)));
        for (let i = list.length; i < t.need; i++) names.append(el('span', { class: 'pp-free' }));
        tb.append(el('tr', {}, el('td', { class: 'pp-task' }, single ? '' : t.name || 'Aufgabe'), names));
      }
      table.append(tb);
      item.append(table);
      items.push(item);
    }
    const polls = blocks.filter((b): b is PlanPoll => b.type === 'poll');
    polls.forEach((p, n) => {
      const votes = votesOf(ydoc, p.id);
      const item = el('div', { class: 'pp-keep' });
      if (!n) item.append(el('h2', {}, polls.length === 1 ? 'Umfrage' : 'Umfragen'));
      const ul = el('ul');
      for (const opt of p.options) {
        const yes = votes.filter(v => v.picks[opt.id] === 1).map(v => v.name);
        const maybe = votes.filter(v => v.picks[opt.id] === 2).map(v => `${v.name} (?)`);
        ul.append(el('li', {}, el('b', {}, `${opt.label || 'Antwort'}: ${yes.length}`), [...yes, ...maybe].length ? ` – ${[...yes, ...maybe].join(', ')}` : ''));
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
      const inner = el('div', { class: 'pp-inner' }, head, col);
      inner.style.fontSize = `${size}pt`;
      host.replaceChildren(inner);
      const heights = items.map(x => x.getBoundingClientRect().height);
      const groups = split(heights, n);
      const tallest = Math.max(0, ...groups.map(g => g.reduce((a, i) => a + heights[i], 0)));
      return { fits: head.getBoundingClientRect().height + tallest <= hmm * mm, groups, head, items };
    };
    let pick: { n: number; size: number } | null = null;
    for (const n of options) {
      // Größte passende Schrift in halben Punkten, per Halbierung gesucht.
      let lo = 11, hi = 32; // 5,5 pt … 16 pt
      if (!measure(n, lo / 2).fits) continue;
      while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (measure(n, mid / 2).fits) lo = mid; else hi = mid - 1; }
      const size = lo / 2;
      if (!pick || size > pick.size + 0.75) pick = { n, size };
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
    for (let c = 0; c < n; c++) grid.append(el('div', { class: 'pp-col' }, ...(groups[c] || []).map(i => items[i])));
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
        const closed = planMeta(ydoc).closed;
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
      for (const r of items) ul.append(el('a', { href: `/plan/${encodeURIComponent(r.id)}`, class: 'pl-list-row' }, el('span', {}, r.title || r.id), el('span', { class: 'pl-list-meta' }, ago(r.at))));
      main.append(ul);
    };
    section('Meine Pläne', own);
    section('Eingetragen', other);
    if (!list.length) main.append(el('p', { class: 'pl-empty' }, 'Noch keine Dienstpläne.'));
  };
  draw();
  recent.onChange(draw);
  account.sync().then(changed => { if (changed) draw(); });
}

