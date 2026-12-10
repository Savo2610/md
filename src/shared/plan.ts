// Dienstplan: Datenmodell, Änderungen, Markdown und JSON (Server und Browser).
//
// Ein Dienstplan ist ein Dokument mit `kind = plan`. Das Yjs-Dokument hält:
//   meta     Y.Map             title, info (Beschreibung), place, closed (Eintragen gesperrt)
//   blocks   Y.Map<id, Y.Map>  Schichten und Umfragen:
//              alle:     type ('shift' | 'poll'), title, note, at (angelegt)
//              shift:    date (JJJJ-MM-TT), start, end (HH:MM),
//                        tasks Y.Map<id, Y.Map> name, need (Plätze), at
//              poll:     multi (mehrere Antworten), maybe („vielleicht“ erlaubt),
//                        options Y.Map<id, Y.Map> label, at
//   signups  Y.Map<id, Signup>      wer sich für welche Aufgabe eingetragen hat
//   votes    Y.Map<block|pid, Vote> Antworten auf Umfragen, eine pro Person
//   comments Y.Map<id, PlanComment> Kommentare zu Schichten und Umfragen
//
// Wer den Plan bearbeiten darf, ändert `meta` und `blocks` direkt über Yjs
// (jedes Feld eine eigene Y.Map-Zelle, darum stören sich mehrere Planer
// nicht). `signups` und `votes` schreibt nur der Server (planAction): Er
// prüft der Reihe nach, ob noch ein Platz frei ist. Zwei, die gleichzeitig
// den letzten Platz nehmen wollen, können so nicht beide drankommen.
//
// pid: öffentliche Kennung einer Person, ohne Konto aus einem geheimen
// Schlüssel im Browser abgeleitet ('g…'), angemeldet aus dem Konto ('u…').
// Nur wer den Schlüssel hat (bzw. das Konto), kann sich wieder austragen.

import * as Y from 'yjs';

export const MAX_BLOCKS = 400;
export const MAX_TASKS = 30;
export const MAX_OPTIONS = 40;
export const MAX_NEED = 99;
export const MAX_SIGNUPS = 6000;
export const MAX_VOTES = 6000;
export const MAX_NAME = 60;
const MAX_TITLE = 120;
const MAX_NOTE = 2000;
const MAX_INFO = 8000;
export const MAX_COMMENT = 500;
const MAX_COMMENTS = 3000;

/** group: Ansicht nach Zeit (Tage, Schichten) oder nach Aufgabe (Grill mit seinen Zeiten, dann Theke …). */
export interface PlanMeta { title: string; info: string; place: string; closed: boolean; group: 'time' | 'task' }
export interface PlanTask { id: string; name: string; need: number; at: number }
export interface PlanOption { id: string; label: string; at: number }
interface BlockBase { id: string; title: string; note: string; at: number }
export interface PlanShift extends BlockBase { type: 'shift'; date: string; start: string; end: string; tasks: PlanTask[] }
export interface PlanPoll extends BlockBase { type: 'poll'; multi: boolean; maybe: boolean; options: PlanOption[] }
export type PlanBlock = PlanShift | PlanPoll;
/** `by`: wer jemand anderen eingetragen hat (pid); darf ihn auch wieder austragen. */
export interface Signup { id: string; block: string; task: string; name: string; pid: string; at: number; by?: string }
/** 1 = ja, 2 = vielleicht */
export type Pick = 1 | 2;
/** `by`: wer für jemand anderen abgestimmt hat (pid); darf diese Antwort ändern. */
export interface Vote { block: string; pid: string; name: string; at: number; picks: Record<string, Pick>; by?: string }
export interface PlanComment { id: string; block: string; name: string; text: string; pid: string; at: number }

// ── Werte prüfen ────────────────────────────────────────────────────────────

export const cleanText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : '').slice(0, max);
export const cleanLine = (v: unknown, max: number): string => cleanText(v, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);
export const cleanName = (v: unknown) => cleanLine(v, MAX_NAME);
export const cleanDate = (v: unknown): string => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : '');
export function cleanTime(v: unknown): string {
  if (typeof v !== 'string') return '';
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(v.trim());
  if (!m || +m[1] > 24 || +m[2] > 59) return '';
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}
export const cleanNeed = (v: unknown): number => Math.max(1, Math.min(MAX_NEED, Math.round(Number(v)) || 1));

export const rid = () => {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...crypto.getRandomValues(new Uint8Array(8))].map(b => abc[b % 36]).join('');
};

// ── Lesen ───────────────────────────────────────────────────────────────────

const str = (m: Y.Map<unknown>, k: string) => String(m.get(k) ?? '');

export function planMeta(doc: Y.Doc): PlanMeta {
  const m = doc.getMap<unknown>('meta');
  return { title: str(m, 'title'), info: str(m, 'info'), place: str(m, 'place'), closed: m.get('closed') === true, group: m.get('group') === 'task' ? 'task' : 'time' };
}

function readTasks(b: Y.Map<unknown>): PlanTask[] {
  const t = b.get('tasks');
  if (!(t instanceof Y.Map)) return [];
  return [...(t as Y.Map<Y.Map<unknown>>).entries()]
    .filter(([, v]) => v instanceof Y.Map)
    .map(([id, v]) => ({ id, name: str(v, 'name'), need: cleanNeed(v.get('need')), at: Number(v.get('at')) || 0 }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

function readOptions(b: Y.Map<unknown>): PlanOption[] {
  const o = b.get('options');
  if (!(o instanceof Y.Map)) return [];
  return [...(o as Y.Map<Y.Map<unknown>>).entries()]
    .filter(([, v]) => v instanceof Y.Map)
    .map(([id, v]) => ({ id, label: str(v, 'label'), at: Number(v.get('at')) || 0 }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

export function readBlock(id: string, b: Y.Map<unknown>): PlanBlock {
  const base = { id, title: str(b, 'title'), note: str(b, 'note'), at: Number(b.get('at')) || 0 };
  if (b.get('type') === 'poll') return { ...base, type: 'poll', multi: b.get('multi') === true, maybe: b.get('maybe') === true, options: readOptions(b) };
  return { ...base, type: 'shift', date: str(b, 'date'), start: str(b, 'start'), end: str(b, 'end'), tasks: readTasks(b) };
}

/**
 * Das Datum einer Schicht ist der Veranstaltungstag, nicht der Kalendertag:
 * Was vor 5 Uhr beginnt, gehört zur Nacht davor (0:30–3:00 nach 22:00–0:30).
 */
export const NIGHT_UNTIL = '05:00';
export const isNight = (start: string) => !!start && start < NIGHT_UNTIL;

/** Sortierschlüssel einer Schicht: Tag, dann Beginn (nachts nach 23:59). */
export function shiftKey(s: { date: string; start: string }): string {
  const t = !s.start ? '99:99' : isNight(s.start) ? `${Number(s.start.slice(0, 2)) + 24}${s.start.slice(2)}` : s.start;
  return `${s.date || '9999-99-99'} ${t}`;
}

/** Umfragen in der Reihenfolge des Anlegens, dann Schichten nach Datum und Uhrzeit. */
export function planBlocks(doc: Y.Doc): PlanBlock[] {
  const list = [...doc.getMap<Y.Map<unknown>>('blocks').entries()]
    .filter(([, v]) => v instanceof Y.Map)
    .map(([id, v]) => readBlock(id, v));
  return list.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'poll' ? -1 : 1;
    if (a.type === 'shift' && b.type === 'shift') {
      const ka = shiftKey(a), kb = shiftKey(b);
      if (ka !== kb) return ka < kb ? -1 : 1;
    }
    return a.at - b.at || a.id.localeCompare(b.id);
  });
}

export const planShifts = (doc: Y.Doc) => planBlocks(doc).filter((b): b is PlanShift => b.type === 'shift');

export interface TaskGroup { key: string; name: string; slots: { shift: PlanShift; task: PlanTask }[] }

/**
 * Ansicht nach Aufgabe: jede Aufgabe (gleicher Name) mit ihren Zeiten, so
 * können Kasse und Grill unterschiedlich lange Schichten haben. Reihenfolge
 * der Aufgaben: wie angelegt.
 */
export function taskGroups(doc: Y.Doc): TaskGroup[] {
  const groups = new Map<string, TaskGroup & { at: number }>();
  for (const shift of planShifts(doc)) {
    for (const task of shift.tasks) {
      const key = task.name.trim().toLowerCase();
      const g = groups.get(key) ?? { key, name: task.name.trim(), slots: [], at: task.at };
      g.slots.push({ shift, task });
      g.at = Math.min(g.at, task.at);
      groups.set(key, g);
    }
  }
  // Reihenfolge, die Planer festgelegt haben (meta.groupOrder), sonst wie angelegt.
  const order = groupOrder(doc);
  const pos = (k: string) => { const i = order.indexOf(k); return i < 0 ? Infinity : i; };
  return [...groups.values()].sort((a, b) => pos(a.key) - pos(b.key) || a.at - b.at);
}

const groupOrder = (doc: Y.Doc): string[] => {
  const v = doc.getMap<unknown>('meta').get('groupOrder');
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
};

export function commentsOf(doc: Y.Doc, block: string): PlanComment[] {
  return [...doc.getMap<PlanComment>('comments').values()].filter(c => c && c.block === block).sort((a, b) => a.at - b.at);
}
export const planPolls = (doc: Y.Doc) => planBlocks(doc).filter((b): b is PlanPoll => b.type === 'poll');

export function planSignups(doc: Y.Doc): Signup[] {
  return [...doc.getMap<Signup>('signups').entries()]
    .filter(([, v]) => v && typeof v === 'object')
    .map(([id, v]) => ({ ...v, id }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/** Eintragungen je `${Schicht}|${Aufgabe}`. */
export function signupsByTask(doc: Y.Doc): Map<string, Signup[]> {
  const out = new Map<string, Signup[]>();
  for (const s of planSignups(doc)) {
    const k = `${s.block}|${s.task}`;
    out.set(k, [...(out.get(k) || []), s]);
  }
  return out;
}

export function votesOf(doc: Y.Doc, block: string): Vote[] {
  return [...doc.getMap<Vote>('votes').values()].filter(v => v && v.block === block).sort((a, b) => a.at - b.at);
}

/** Dauer in Minuten (über Mitternacht gerechnet), 0 ohne Zeiten. */
export function minutes(start: string, end: string): number {
  if (!start || !end) return 0;
  const [h1, m1] = start.split(':').map(Number), [h2, m2] = end.split(':').map(Number);
  let d = h2 * 60 + m2 - (h1 * 60 + m1);
  if (d <= 0) d += 24 * 60;
  return d;
}

export const duration = (min: number) => (!min ? '' : min % 60 ? `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')} h` : `${min / 60} h`);

export function dayLabel(date: string, withYear = false): string {
  if (!date) return 'Ohne Datum';
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

export const timeRange = (s: { start: string; end: string }) => (s.start && s.end ? `${s.start}–${s.end}` : s.start ? `ab ${s.start}` : s.end ? `bis ${s.end}` : '');

// ── Schreiben (im Browser der Planer, auf dem Server für Agenten) ───────────

export interface ShiftInput { title?: string; date?: string; start?: string; end?: string; note?: string; need?: number; tasks?: (string | { name?: string; need?: number })[] }
export interface PollInput { title?: string; note?: string; multi?: boolean; maybe?: boolean; options?: (string | { label?: string })[] }

const blocksOf = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>('blocks');
const blockMap = (doc: Y.Doc, id: string): Y.Map<unknown> | null => {
  const b = blocksOf(doc).get(id);
  return b instanceof Y.Map ? b : null;
};

/** Zeitstempel fürs Sortieren: streng steigend, auch wenn mehreres in derselben Millisekunde entsteht. */
let lastAt = 0;
const nextAt = () => (lastAt = Math.max(Date.now(), lastAt + 1));

export function addTask(doc: Y.Doc, shift: string, name: string, need: number): string | null {
  const b = blockMap(doc, shift);
  if (!b || b.get('type') !== 'shift') return null;
  let tasks = b.get('tasks') as Y.Map<Y.Map<unknown>> | undefined;
  if (!(tasks instanceof Y.Map)) { tasks = new Y.Map(); b.set('tasks', tasks); }
  if (tasks.size >= MAX_TASKS) return null;
  const id = rid();
  const t = new Y.Map<unknown>();
  t.set('name', cleanLine(name, MAX_NAME));
  t.set('need', cleanNeed(need));
  t.set('at', nextAt());
  tasks.set(id, t);
  return id;
}

export function addOption(doc: Y.Doc, poll: string, label: string): string | null {
  const b = blockMap(doc, poll);
  if (!b || b.get('type') !== 'poll') return null;
  let opts = b.get('options') as Y.Map<Y.Map<unknown>> | undefined;
  if (!(opts instanceof Y.Map)) { opts = new Y.Map(); b.set('options', opts); }
  if (opts.size >= MAX_OPTIONS) return null;
  const id = rid();
  const o = new Y.Map<unknown>();
  o.set('label', cleanLine(label, MAX_TITLE));
  o.set('at', nextAt());
  opts.set(id, o);
  return id;
}

export function addShift(doc: Y.Doc, input: ShiftInput = {}): string | null {
  if (blocksOf(doc).size >= MAX_BLOCKS) return null;
  const id = rid();
  const b = new Y.Map<unknown>();
  b.set('type', 'shift');
  b.set('title', cleanLine(input.title, MAX_TITLE));
  b.set('note', cleanText(input.note, MAX_NOTE));
  b.set('date', cleanDate(input.date));
  b.set('start', cleanTime(input.start));
  b.set('end', cleanTime(input.end));
  b.set('at', nextAt());
  b.set('tasks', new Y.Map());
  blocksOf(doc).set(id, b);
  const tasks = input.tasks?.length ? input.tasks : [{ name: '', need: input.need ?? 1 }];
  for (const t of tasks.slice(0, MAX_TASKS)) {
    const spec = typeof t === 'string' ? { name: t } : t || {};
    addTask(doc, id, spec.name || '', spec.need ?? 1);
  }
  return id;
}

export function addPoll(doc: Y.Doc, input: PollInput = {}): string | null {
  if (blocksOf(doc).size >= MAX_BLOCKS) return null;
  const id = rid();
  const b = new Y.Map<unknown>();
  b.set('type', 'poll');
  b.set('title', cleanLine(input.title, MAX_TITLE));
  b.set('note', cleanText(input.note, MAX_NOTE));
  b.set('multi', input.multi !== false);
  b.set('maybe', input.maybe === true);
  b.set('at', nextAt());
  b.set('options', new Y.Map());
  blocksOf(doc).set(id, b);
  for (const o of (input.options || []).slice(0, MAX_OPTIONS)) addOption(doc, id, typeof o === 'string' ? o : o?.label || '');
  return id;
}

/** Felder eines Blocks setzen (nur bekannte, geprüft). */
export function updateBlock(doc: Y.Doc, id: string, fields: Record<string, unknown>): boolean {
  const b = blockMap(doc, id);
  if (!b) return false;
  const shift = b.get('type') !== 'poll';
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (k === 'title') b.set('title', cleanLine(v, MAX_TITLE));
    else if (k === 'note') b.set('note', cleanText(v, MAX_NOTE));
    else if (shift && k === 'date') b.set('date', cleanDate(v));
    else if (shift && (k === 'start' || k === 'end')) b.set(k, cleanTime(v));
    else if (!shift && (k === 'multi' || k === 'maybe')) b.set(k, v === true);
  }
  return true;
}

export function updateTask(doc: Y.Doc, shift: string, task: string, fields: { name?: unknown; need?: unknown }): boolean {
  const t = (blockMap(doc, shift)?.get('tasks') as Y.Map<Y.Map<unknown>> | undefined)?.get(task);
  if (!(t instanceof Y.Map)) return false;
  if (fields.name !== undefined) t.set('name', cleanLine(fields.name, MAX_NAME));
  if (fields.need !== undefined) t.set('need', cleanNeed(fields.need));
  return true;
}

export function updateOption(doc: Y.Doc, poll: string, option: string, label: unknown): boolean {
  const o = (blockMap(doc, poll)?.get('options') as Y.Map<Y.Map<unknown>> | undefined)?.get(option);
  if (!(o instanceof Y.Map)) return false;
  o.set('label', cleanLine(label, MAX_TITLE));
  return true;
}

/** Block samt Eintragungen bzw. Antworten entfernen. */
export function removeBlock(doc: Y.Doc, id: string): boolean {
  if (!blockMap(doc, id)) return false;
  blocksOf(doc).delete(id);
  const signups = doc.getMap<Signup>('signups');
  for (const [k, s] of [...signups.entries()]) if (s?.block === id) signups.delete(k);
  const votes = doc.getMap<Vote>('votes');
  for (const [k, v] of [...votes.entries()]) if (v?.block === id) votes.delete(k);
  const comments = doc.getMap<PlanComment>('comments');
  for (const [k, c] of [...comments.entries()]) if (c?.block === id) comments.delete(k);
  return true;
}

// ── Reihenfolge (Planer) ────────────────────────────────────────────────────

/** Tauscht die Sortierzeit mit dem Nachbarn (dir −1 nach oben, +1 nach unten). */
function swapAt(list: { id: string; at: number }[], id: string, dir: number, get: (id: string) => Y.Map<unknown> | undefined): boolean {
  const i = list.findIndex(x => x.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return false;
  const a = get(list[i].id), b = get(list[j].id);
  if (!a || !b) return false;
  // Gleiche Zeiten (gleichzeitig angelegt): erst auseinanderziehen.
  const ta = list[i].at, tb = list[j].at === ta ? ta + dir : list[j].at;
  a.set('at', tb);
  b.set('at', ta);
  return true;
}

export function moveTask(doc: Y.Doc, shift: string, task: string, dir: number): boolean {
  const b = blockMap(doc, shift);
  if (!b || b.get('type') === 'poll') return false;
  const tasks = b.get('tasks') as Y.Map<Y.Map<unknown>>;
  return swapAt(readBlock(shift, b).type === 'shift' ? (readBlock(shift, b) as PlanShift).tasks : [], task, dir, id => tasks.get(id));
}

export function moveOption(doc: Y.Doc, poll: string, option: string, dir: number): boolean {
  const b = blockMap(doc, poll);
  if (!b || b.get('type') !== 'poll') return false;
  const opts = b.get('options') as Y.Map<Y.Map<unknown>>;
  return swapAt((readBlock(poll, b) as PlanPoll).options, option, dir, id => opts.get(id));
}

/** Umfragen untereinander (Schichten stehen nach Zeit). */
export function movePoll(doc: Y.Doc, poll: string, dir: number): boolean {
  return swapAt(planPolls(doc), poll, dir, id => blockMap(doc, id) ?? undefined);
}

/** Nach Aufgabe: ganze Aufgabe nach oben bzw. unten (Reihenfolge in meta.groupOrder). */
export function moveGroup(doc: Y.Doc, key: string, dir: number): boolean {
  const keys = taskGroups(doc).map(g => g.key);
  const i = keys.indexOf(key), j = i + dir;
  if (i < 0 || j < 0 || j >= keys.length) return false;
  [keys[i], keys[j]] = [keys[j], keys[i]];
  doc.getMap<unknown>('meta').set('groupOrder', keys);
  return true;
}

export function removeTask(doc: Y.Doc, shift: string, task: string): boolean {
  const tasks = blockMap(doc, shift)?.get('tasks') as Y.Map<unknown> | undefined;
  if (!(tasks instanceof Y.Map) || !tasks.has(task)) return false;
  tasks.delete(task);
  const signups = doc.getMap<Signup>('signups');
  for (const [k, s] of [...signups.entries()]) if (s?.block === shift && s.task === task) signups.delete(k);
  return true;
}

export function removeOption(doc: Y.Doc, poll: string, option: string): boolean {
  const opts = blockMap(doc, poll)?.get('options') as Y.Map<unknown> | undefined;
  if (!(opts instanceof Y.Map) || !opts.has(option)) return false;
  opts.delete(option);
  const votes = doc.getMap<Vote>('votes');
  for (const [k, v] of [...votes.entries()]) {
    if (v?.block === poll && v.picks?.[option]) {
      const picks = { ...v.picks };
      delete picks[option];
      votes.set(k, { ...v, picks });
    }
  }
  return true;
}

/** Schicht kopieren (ohne Eintragungen), z. B. für denselben Dienst am nächsten Tag. */
export function duplicateShift(doc: Y.Doc, id: string, fields: Partial<ShiftInput> = {}): string | null {
  const b = blockMap(doc, id);
  if (!b || b.get('type') === 'poll') return null;
  const s = readBlock(id, b) as PlanShift;
  return addShift(doc, { title: s.title, date: s.date, start: s.start, end: s.end, note: s.note, tasks: s.tasks.map(t => ({ name: t.name, need: t.need })), ...fields });
}

/**
 * Nach Aufgabe geplant: Teilen sich mehrere Aufgaben eine Schicht (etwa aus
 * der Ordnung nach Zeit), bekommen alle außer `keep` eine eigene Schicht mit
 * denselben Angaben (samt Eintragungen). Danach lässt sich die Zeit von
 * `keep` ändern, ohne dass sich die der anderen mitändert.
 */
export function detachTasks(doc: Y.Doc, shift: string, keep: string): string | null {
  const b = blockMap(doc, shift);
  if (!b || b.get('type') === 'poll') return null;
  const s = readBlock(shift, b) as PlanShift;
  const others = s.tasks.filter(t => t.id !== keep);
  if (!others.length || others.length === s.tasks.length) return null;
  const id = addShift(doc, { title: s.title, date: s.date, start: s.start, end: s.end, note: s.note, tasks: others.map(t => ({ name: t.name, need: t.need })) });
  if (!id) return null;
  const nb = blockMap(doc, id)!;
  const moved = (readBlock(id, nb) as PlanShift).tasks;
  const signups = doc.getMap<Signup>('signups');
  others.forEach((t, i) => {
    // Gleiche Sortierzeit: Die Aufgabe bleibt, wo sie war.
    (nb.get('tasks') as Y.Map<Y.Map<unknown>>).get(moved[i].id)?.set('at', t.at);
    for (const [k, x] of [...signups.entries()]) if (x?.block === shift && x.task === t.id) signups.set(k, { ...x, block: id, task: moved[i].id });
    (b.get('tasks') as Y.Map<unknown>).delete(t.id);
  });
  return id;
}

export function setMeta(doc: Y.Doc, fields: Record<string, unknown>) {
  const m = doc.getMap<unknown>('meta');
  if (fields.title !== undefined) m.set('title', cleanLine(fields.title, MAX_TITLE));
  if (fields.info !== undefined) m.set('info', cleanText(fields.info, MAX_INFO));
  if (fields.place !== undefined) m.set('place', cleanLine(fields.place, MAX_TITLE));
  if (fields.closed !== undefined) m.set('closed', fields.closed === true);
  if (fields.group !== undefined) m.set('group', fields.group === 'task' ? 'task' : 'time');
}

// ── Eintragen und Abstimmen (nur auf dem Server) ────────────────────────────

export type PlanActionInput =
  | { type: 'signup'; block: string; task: string; name: string; other?: boolean }
  | { type: 'unsign'; signup: string }
  | { type: 'rename'; name: string }
  | { type: 'comment'; block: string; name: string; text: string }
  | { type: 'uncomment'; comment: string }
  | { type: 'vote'; block: string; name: string; picks: Record<string, unknown>; other?: boolean; target?: string };

/**
 * Prüft und führt eine Aktion aus. `pids`: Kennungen, die die Person
 * nachweislich hat (die erste trägt sie ein). `editor`: darf den Plan
 * bearbeiten (trägt andere ein und aus, auch wenn das Eintragen gesperrt ist).
 * `other`: jemand anderen eintragen (eigene Kennung, `by` merkt, von wem).
 */
export function applyAction(doc: Y.Doc, a: PlanActionInput, pids: string[], editor: boolean): { ok: true; id?: string } | { ok: false; error: string } {
  const pid = pids[0];
  const closed = planMeta(doc).closed && !editor;
  if (a.type === 'unsign') {
    const signups = doc.getMap<Signup>('signups');
    const s = signups.get(String(a.signup));
    if (!s) return { ok: true };
    if (!editor && !pids.includes(s.pid) && !(s.by && pids.includes(s.by))) return { ok: false, error: 'Austragen kann nur, wer eingetragen hat.' };
    if (closed) return { ok: false, error: 'Der Plan ist geschlossen. Austragen geht nur noch über die Planung.' };
    signups.delete(String(a.signup));
    return { ok: true };
  }
  if (a.type === 'uncomment') {
    const comments = doc.getMap<PlanComment>('comments');
    const c = comments.get(String(a.comment));
    if (!c) return { ok: true };
    if (!editor && !pids.includes(c.pid)) return { ok: false, error: 'Löschen kann nur, wer kommentiert hat.' };
    comments.delete(String(a.comment));
    return { ok: true };
  }
  if (a.type === 'rename') {
    // Eigenen Namen nachträglich ändern: an allen eigenen Eintragungen und Antworten.
    const name = cleanName(a.name);
    if (!name) return { ok: false, error: 'Bitte einen Namen angeben.' };
    const signups = doc.getMap<Signup>('signups');
    for (const [k, x] of [...signups.entries()]) if (x && pids.includes(x.pid) && x.name !== name) signups.set(k, { ...x, name });
    const votes = doc.getMap<Vote>('votes');
    for (const [k, v] of [...votes.entries()]) if (v && pids.includes(v.pid) && v.name !== name) votes.set(k, { ...v, name });
    const comments = doc.getMap<PlanComment>('comments');
    for (const [k, c] of [...comments.entries()]) if (c && pids.includes(c.pid) && c.name !== name) comments.set(k, { ...c, name });
    return { ok: true };
  }
  const b = blockMap(doc, String(a.block));
  if (!b) return { ok: false, error: 'Diesen Eintrag gibt es nicht mehr.' };
  const block = readBlock(String(a.block), b);
  const name = cleanName(a.name);
  if (!name) return { ok: false, error: 'Bitte einen Namen angeben.' };
  if (a.type === 'comment') {
    // Kommentieren geht auch, wenn das Eintragen geschlossen ist.
    const text = cleanText(a.text, MAX_COMMENT).trim();
    if (!text) return { ok: false, error: 'Der Kommentar ist leer.' };
    const comments = doc.getMap<PlanComment>('comments');
    if (comments.size >= MAX_COMMENTS) return { ok: false, error: 'Zu viele Kommentare.' };
    const id = rid();
    comments.set(id, { id, block: block.id, name, text, pid, at: Date.now() });
    return { ok: true, id };
  }
  if (closed) return { ok: false, error: 'Eintragen ist geschlossen.' };

  if (a.type === 'signup') {
    if (block.type !== 'shift') return { ok: false, error: 'Das ist keine Schicht.' };
    const task = block.tasks.find(t => t.id === a.task);
    if (!task) return { ok: false, error: 'Diese Aufgabe gibt es nicht mehr.' };
    const all = planSignups(doc).filter(s => s.block === block.id);
    const here = all.filter(s => s.task === task.id);
    // Andere eintragen (Planer immer): eigene Kennung pro Eintrag, da zählt nur der Platz.
    const forOther = editor || a.other === true;
    const twin = all.find(s => s.name.toLowerCase() === name.toLowerCase());
    if (twin) return { ok: false, error: `${twin.name} ist in dieser Schicht schon eingetragen.` };
    const mine = forOther ? null : all.find(s => pids.includes(s.pid));
    if (mine) {
      const other = block.tasks.find(t => t.id === mine.task);
      return { ok: false, error: mine.task === task.id ? 'Du bist hier schon eingetragen.' : `Du bist in dieser Schicht schon eingetragen${other?.name ? ` (${other.name})` : ''}.` };
    }
    if (here.length >= task.need) return { ok: false, error: 'Gerade hat jemand den letzten Platz genommen.' };
    if (doc.getMap('signups').size >= MAX_SIGNUPS) return { ok: false, error: 'Der Plan ist voll.' };
    const id = rid();
    const entry: Signup = forOther && !editor
      ? { id, block: block.id, task: task.id, name, pid: `o${rid()}`, at: Date.now(), by: pid }
      : { id, block: block.id, task: task.id, name, pid, at: Date.now() };
    doc.getMap<Signup>('signups').set(id, entry);
    return { ok: true, id };
  }

  // Abstimmen: eine Antwort pro Person und Umfrage, leer = zurückziehen.
  if (block.type !== 'poll') return { ok: false, error: 'Das ist keine Umfrage.' };
  const picks: Record<string, Pick> = {};
  for (const o of block.options) {
    const v = Number(a.picks?.[o.id]);
    if (v === 1 || (v === 2 && block.maybe)) picks[o.id] = v as Pick;
  }
  if (!block.multi && Object.values(picks).filter(v => v === 1).length > 1) return { ok: false, error: 'Hier geht nur eine Antwort.' };
  const votes = doc.getMap<Vote>('votes');
  // Für jemand anderen: neue Antwort mit eigener Kennung, oder eine schon
  // angelegte (target) ändern – das darf, wer sie angelegt hat.
  if (a.target || a.other) {
    let vpid = `o${rid()}`, by = pid;
    if (a.target) {
      const old = votes.get(`${block.id}|${a.target}`);
      if (!old) return { ok: false, error: 'Diese Antwort gibt es nicht mehr.' };
      if (!editor && !pids.includes(old.pid) && !(old.by && pids.includes(old.by))) return { ok: false, error: 'Diese Antwort kann nur ändern, wer sie eingetragen hat.' };
      vpid = old.pid; by = old.by || pid;
    } else if ([...votes.values()].some(v => v?.block === block.id && v.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `${name} hat hier schon geantwortet.` };
    }
    const key = `${block.id}|${vpid}`;
    if (!Object.keys(picks).length) votes.delete(key);
    else {
      if (!votes.has(key) && votes.size >= MAX_VOTES) return { ok: false, error: 'Der Plan ist voll.' };
      votes.set(key, { block: block.id, pid: vpid, name, at: votes.get(key)?.at || Date.now(), picks, by });
    }
    return { ok: true, id: vpid };
  }
  const key = `${block.id}|${pid}`;
  // Alte Antworten derselben Person unter anderer Kennung (vor dem Anmelden) ersetzen.
  for (const p of pids.slice(1)) votes.delete(`${block.id}|${p}`);
  if (!Object.keys(picks).length) votes.delete(key);
  else {
    if (!votes.has(key) && votes.size >= MAX_VOTES) return { ok: false, error: 'Der Plan ist voll.' };
    votes.set(key, { block: block.id, pid, name, at: votes.get(key)?.at || Date.now(), picks });
  }
  return { ok: true };
}

// ── Änderungen von Agenten (API und MCP) ────────────────────────────────────

export type PlanOp = Record<string, unknown> & { op: string };

/**
 * Wendet eine Liste von Änderungen an (in einer Transaktion des Aufrufers).
 * Gibt pro Änderung das Ergebnis zurück (neue IDs) bzw. wirft bei Fehlern
 * mit einer Meldung für den Agenten.
 */
export function applyOps(doc: Y.Doc, ops: PlanOp[]): unknown[] {
  // `ref` an add_shift/add_poll: spätere Änderungen derselben Liste können ihn statt der ID nennen.
  const refs = new Map<string, string>();
  const need = (o: PlanOp, k: string) => {
    const v = o[k];
    if (typeof v !== 'string' || !v) throw new Error(`"${o.op}" needs "${k}".`);
    return refs.get(v) ?? v;
  };
  const remember = (o: PlanOp, id: string) => { if (typeof o.ref === 'string' && o.ref) refs.set(o.ref, id); };
  const check = (ok: boolean, o: PlanOp, what: string) => { if (!ok) throw new Error(`"${o.op}": ${what} not found.`); };
  if (!Array.isArray(ops)) throw new Error('"ops" must be an array.');
  if (ops.length > 500) throw new Error('At most 500 operations per call.');
  return ops.map((o, i) => {
    if (!o || typeof o !== 'object') throw new Error(`Operation ${i} is not an object.`);
    switch (o.op) {
      case 'set_plan': setMeta(doc, o); return { ok: true };
      case 'add_shift': {
        const id = addShift(doc, o as ShiftInput);
        if (!id) throw new Error('Too many shifts.');
        remember(o, id);
        const b = readBlock(id, blockMap(doc, id)!) as PlanShift;
        return { id, tasks: b.tasks.map(t => ({ id: t.id, name: t.name })) };
      }
      case 'add_poll': {
        const id = addPoll(doc, o as PollInput);
        if (!id) throw new Error('Too many blocks.');
        remember(o, id);
        const b = readBlock(id, blockMap(doc, id)!) as PlanPoll;
        return { id, options: b.options.map(x => ({ id: x.id, label: x.label })) };
      }
      case 'update': check(updateBlock(doc, need(o, 'id'), o), o, 'block'); return { ok: true };
      case 'duplicate_shift': {
        const { title, date, start, end, note } = o as ShiftInput;
        const id = duplicateShift(doc, need(o, 'id'), Object.fromEntries(Object.entries({ title, date, start, end, note }).filter(([, v]) => v !== undefined)));
        check(!!id, o, 'shift');
        remember(o, id!);
        return { id };
      }
      case 'remove': check(removeBlock(doc, need(o, 'id')), o, 'block'); return { ok: true };
      case 'add_task': {
        const id = addTask(doc, need(o, 'shift'), String(o.name ?? ''), Number(o.need ?? 1));
        check(!!id, o, 'shift');
        return { id };
      }
      case 'update_task': check(updateTask(doc, need(o, 'shift'), need(o, 'task'), { name: o.name, need: o.need }), o, 'task'); return { ok: true };
      case 'remove_task': check(removeTask(doc, need(o, 'shift'), need(o, 'task')), o, 'task'); return { ok: true };
      case 'add_option': {
        const id = addOption(doc, need(o, 'poll'), String(o.label ?? ''));
        check(!!id, o, 'poll');
        return { id };
      }
      case 'update_option': check(updateOption(doc, need(o, 'poll'), need(o, 'option'), o.label), o, 'option'); return { ok: true };
      case 'remove_option': check(removeOption(doc, need(o, 'poll'), need(o, 'option')), o, 'option'); return { ok: true };
      case 'signup': {
        const r = applyAction(doc, { type: 'signup', block: need(o, 'shift'), task: need(o, 'task'), name: String(o.name ?? '') }, [`a${rid()}`], true);
        if (!r.ok) throw new Error(r.error);
        return { id: r.id };
      }
      case 'unsign': {
        const r = applyAction(doc, { type: 'unsign', signup: need(o, 'signup') }, [], true);
        if (!r.ok) throw new Error(r.error);
        return { ok: true };
      }
      default: throw new Error(`Unknown op "${o.op}".`);
    }
  });
}

/** Anlegen aus einer Beschreibung (Agenten): Titel, Text, Schichten, Umfragen. */
export interface PlanSpec { title?: string; info?: string; place?: string; shifts?: ShiftInput[]; polls?: PollInput[] }

export function buildPlan(spec: PlanSpec): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    setMeta(doc, { title: spec.title ?? '', info: spec.info ?? '', place: spec.place ?? '' });
    for (const p of (Array.isArray(spec.polls) ? spec.polls : []).slice(0, MAX_BLOCKS)) addPoll(doc, p);
    for (const s of (Array.isArray(spec.shifts) ? spec.shifts : []).slice(0, MAX_BLOCKS)) addShift(doc, s);
  });
  return doc;
}

// ── Ausgabe ─────────────────────────────────────────────────────────────────

/** Für Agenten und die API: alles mit IDs, ohne pid. */
export function planJson(doc: Y.Doc) {
  const meta = planMeta(doc);
  const byTask = signupsByTask(doc);
  return {
    ...meta,
    polls: planPolls(doc).map(p => {
      const votes = votesOf(doc, p.id);
      return {
        id: p.id, title: p.title, note: p.note, multi: p.multi, maybe: p.maybe,
        options: p.options.map(o => ({
          id: o.id, label: o.label,
          yes: votes.filter(v => v.picks[o.id] === 1).map(v => v.name),
          ...(p.maybe ? { maybe: votes.filter(v => v.picks[o.id] === 2).map(v => v.name) } : {}),
        })),
        voters: votes.length,
        comments: commentsOf(doc, p.id).map(c => ({ name: c.name, text: c.text })),
      };
    }),
    shifts: planShifts(doc).map(s => ({
      id: s.id, title: s.title, date: s.date, start: s.start, end: s.end, note: s.note,
      tasks: s.tasks.map(t => ({ id: t.id, name: t.name, need: t.need, signups: (byTask.get(`${s.id}|${t.id}`) || []).map(x => ({ id: x.id, name: x.name })) })),
      comments: commentsOf(doc, s.id).map(c => ({ name: c.name, text: c.text })),
    })),
  };
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ');

export function planMarkdown(doc: Y.Doc): string {
  const meta = planMeta(doc);
  const lines = [`# ${oneLine(meta.title) || 'Dienstplan'}`];
  const quoteComments = (block: string) => {
    const list = commentsOf(doc, block);
    if (list.length) lines.push('', ...list.map(c => `> **${oneLine(c.name)}:** ${oneLine(c.text)}  `));
  };
  if (meta.place) lines.push('', `📍 ${oneLine(meta.place)}`);
  if (meta.info.trim()) lines.push('', meta.info.trim());
  const polls = planPolls(doc);
  if (polls.length) {
    lines.push('', '## Umfragen');
    for (const p of polls) {
      const votes = votesOf(doc, p.id);
      lines.push('', `### ${oneLine(p.title) || 'Umfrage'}`);
      if (p.note.trim()) lines.push('', p.note.trim());
      lines.push('');
      for (const o of p.options) {
        const yes = votes.filter(v => v.picks[o.id] === 1).map(v => v.name);
        const maybe = votes.filter(v => v.picks[o.id] === 2).map(v => `${v.name} (vielleicht)`);
        const who = [...yes, ...maybe];
        lines.push(`- ${oneLine(o.label) || 'Antwort'}: ${yes.length}${who.length ? ` – ${who.join(', ')}` : ''}`);
      }
      quoteComments(p.id);
    }
  }
  const byTask = signupsByTask(doc);
  const people = (s: PlanShift, t: PlanTask) => {
    const who = (byTask.get(`${s.id}|${t.id}`) || []).map(x => x.name);
    return `(${who.length}/${t.need})${who.length ? `: ${who.join(', ')}` : ''}`;
  };
  const when = (s: PlanShift) => [timeRange(s), isNight(s.start) ? '(nachts)' : ''].filter(Boolean).join(' ');
  if (meta.group === 'task') {
    // Nach Aufgabe: jede Aufgabe mit ihren Zeiten.
    for (const g of taskGroups(doc)) {
      lines.push('', `## ${oneLine(g.name) || 'Ohne Aufgabe'}`, '');
      for (const { shift, task } of g.slots) {
        const label = [shift.date ? dayLabel(shift.date) : '', when(shift), shift.title ? `– ${oneLine(shift.title)}` : ''].filter(Boolean).join(' ');
        lines.push(`- ${label || 'Ohne Zeit'} ${people(shift, task)}`);
      }
    }
    return lines.join('\n') + '\n';
  }
  let day: string | null = null;
  for (const s of planShifts(doc)) {
    if (s.date !== day) { day = s.date; lines.push('', `## ${dayLabel(s.date, true)}`); }
    const time = when(s);
    lines.push('', `### ${[oneLine(s.title) || 'Schicht', time].filter(Boolean).join(' · ')}`);
    if (s.note.trim()) lines.push('', s.note.trim());
    lines.push('');
    for (const t of s.tasks) {
      const label = oneLine(t.name) || (s.tasks.length > 1 ? 'Aufgabe' : 'Plätze');
      lines.push(`- ${label} ${people(s, t)}`);
    }
    quoteComments(s.id);
  }
  return lines.join('\n') + '\n';
}
