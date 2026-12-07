// Formular: Datenmodell, Prüfen der Antworten, Markdown (Server und Browser).
//
// Ein Formular ist ein Dokument mit `kind = form`. Das Yjs-Dokument hält nur
// den Aufbau, den alle sehen dürfen:
//   meta       Y.Map             title, info (Beschreibung), closed (nimmt keine
//                                Antworten mehr an), thanks (Text nach dem Absenden)
//   questions  Y.Map<id, Y.Map>  type, title, note, required, pos (Reihenfolge)
//                choice/multi/select: options Y.Map<id, Y.Map> label, pos;
//                                     other (Feld „Sonstiges“, nicht bei select)
//                scale:  min (0|1), max (2–10), lo, hi (Beschriftung der Enden)
//                rating: max (3–10 Sterne), lo, hi wie bei scale
//                grid:   rows, cols wie options (eine Spalte pro Zeile)
//
// Die Antworten stehen NICHT im Yjs-Dokument (das bekommt jeder, der das
// Formular öffnet), sondern in einer eigenen Tabelle im Durable Object. Lesen
// darf sie nur, wer den Bearbeitungsschlüssel hat.
//
// Antworten speichern Beschriftungen statt IDs: Sie bleiben lesbar, auch wenn
// eine Option später umbenannt oder gelöscht wird, und die CSV-Datei braucht
// keine Übersetzung.

import * as Y from 'yjs';

export const QUESTION_TYPES = ['text', 'long', 'choice', 'multi', 'select', 'scale', 'rating', 'grid', 'date', 'time', 'number', 'email', 'section'] as const;
export type QType = (typeof QUESTION_TYPES)[number];

export const TYPE_LABEL: Record<QType, string> = {
  text: 'Kurze Antwort',
  long: 'Absatz',
  choice: 'Eine Auswahl',
  multi: 'Mehrfachauswahl',
  select: 'Auswahlliste',
  scale: 'Skala',
  rating: 'Sterne',
  grid: 'Raster',
  date: 'Datum',
  time: 'Uhrzeit',
  number: 'Zahl',
  email: 'E-Mail',
  section: 'Abschnitt',
};

export const MAX_QUESTIONS = 200;
export const MAX_ITEMS = 100;
export const MAX_RESPONSES = 10_000;
const MAX_TITLE = 300;
const MAX_LABEL = 200;
const MAX_NOTE = 2000;
const MAX_INFO = 8000;
export const MAX_SHORT = 500;
export const MAX_LONG = 10_000;

export const hasOptions = (t: QType) => t === 'choice' || t === 'multi' || t === 'select';
export const isQuestion = (t: QType) => t !== 'section';

export interface FormMeta { title: string; info: string; closed: boolean; thanks: string }
export interface FormItem { id: string; label: string; pos: number }
export interface Question {
  id: string;
  type: QType;
  title: string;
  note: string;
  required: boolean;
  pos: number;
  options: FormItem[];
  other: boolean;
  min: number;
  max: number;
  lo: string;
  hi: string;
  rows: FormItem[];
  cols: FormItem[];
}

/** Eine Antwort: Text, Zahl, mehrere Beschriftungen oder Zeile → Spalte (Raster). */
export type Answer = string | number | string[] | Record<string, string>;
export interface FormResponse { id: string; n: number; at: number; answers: Record<string, Answer> }

// ── Werte prüfen ────────────────────────────────────────────────────────────

const cleanText = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : '').slice(0, max);
const cleanLine = (v: unknown, max: number): string => cleanText(v, max * 2).replace(/\s+/g, ' ').trim().slice(0, max);
const clamp = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
};
const qtype = (v: unknown): QType => (QUESTION_TYPES.includes(v as QType) ? (v as QType) : 'text');

export const rid = () => {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...crypto.getRandomValues(new Uint8Array(8))].map(b => abc[b % 36]).join('');
};

// ── Lesen ───────────────────────────────────────────────────────────────────

const str = (m: Y.Map<unknown>, k: string) => String(m.get(k) ?? '');

export function formMeta(doc: Y.Doc): FormMeta {
  const m = doc.getMap<unknown>('meta');
  return { title: str(m, 'title'), info: str(m, 'info'), closed: m.get('closed') === true, thanks: str(m, 'thanks') };
}

function readItems(q: Y.Map<unknown>, key: 'options' | 'rows' | 'cols'): FormItem[] {
  const list = q.get(key);
  if (!(list instanceof Y.Map)) return [];
  return [...(list as Y.Map<Y.Map<unknown>>).entries()]
    .filter(([, v]) => v instanceof Y.Map)
    .map(([id, v]) => ({ id, label: str(v, 'label'), pos: Number(v.get('pos')) || 0 }))
    .sort((a, b) => a.pos - b.pos || a.id.localeCompare(b.id));
}

export function readQuestion(id: string, q: Y.Map<unknown>): Question {
  const type = qtype(q.get('type'));
  const scaleMin = q.get('min') === 0 ? 0 : 1;
  return {
    id,
    type,
    title: str(q, 'title'),
    note: str(q, 'note'),
    required: q.get('required') === true,
    pos: Number(q.get('pos')) || 0,
    options: readItems(q, 'options'),
    other: q.get('other') === true && type !== 'select',
    min: type === 'scale' ? scaleMin : 1,
    max: type === 'rating' ? clamp(q.get('max'), 3, 10, 5) : clamp(q.get('max'), 2, 10, 5),
    lo: str(q, 'lo'),
    hi: str(q, 'hi'),
    rows: readItems(q, 'rows'),
    cols: readItems(q, 'cols'),
  };
}

export function formQuestions(doc: Y.Doc): Question[] {
  return [...doc.getMap<Y.Map<unknown>>('questions').entries()]
    .filter(([, v]) => v instanceof Y.Map)
    .map(([id, v]) => readQuestion(id, v))
    .sort((a, b) => a.pos - b.pos || a.id.localeCompare(b.id));
}

/** Optionen, die Antwortende sehen: leere fallen weg, doppelte zählen einmal. */
export function shownItems(items: FormItem[]): FormItem[] {
  const seen = new Set<string>();
  return items.filter(i => {
    const l = i.label.trim();
    if (!l || seen.has(l)) return false;
    seen.add(l);
    return true;
  });
}

// ── Ändern ──────────────────────────────────────────────────────────────────

const qmap = (doc: Y.Doc, id: string) => {
  const q = doc.getMap<Y.Map<unknown>>('questions').get(id);
  return q instanceof Y.Map ? q : undefined;
};

export function setMeta(doc: Y.Doc, fields: Partial<Record<keyof FormMeta, unknown>>) {
  const m = doc.getMap<unknown>('meta');
  if (fields.title !== undefined) m.set('title', cleanLine(fields.title, MAX_TITLE));
  if (fields.info !== undefined) m.set('info', cleanText(fields.info, MAX_INFO));
  if (fields.closed !== undefined) m.set('closed', fields.closed === true);
  if (fields.thanks !== undefined) m.set('thanks', cleanText(fields.thanks, MAX_NOTE));
}

function itemList(q: Y.Map<unknown>, key: 'options' | 'rows' | 'cols'): Y.Map<Y.Map<unknown>> {
  let list = q.get(key) as Y.Map<Y.Map<unknown>> | undefined;
  if (!(list instanceof Y.Map)) { list = new Y.Map(); q.set(key, list); }
  return list;
}

function newItem(list: Y.Map<Y.Map<unknown>>, label: string, pos: number): string {
  const id = rid();
  const m = new Y.Map<unknown>();
  m.set('label', cleanLine(label, MAX_LABEL));
  m.set('pos', pos);
  list.set(id, m);
  return id;
}

/** Position zwischen zwei Nachbarn (oder ans Ende). */
function posAfter(list: { id: string; pos: number }[], after?: string | null): number {
  if (!list.length) return 1;
  const i = after ? list.findIndex(x => x.id === after) : -1;
  if (i < 0 || i === list.length - 1) return list[list.length - 1].pos + 1;
  return (list[i].pos + list[i + 1].pos) / 2;
}

/** Fehlende Teile für einen Typ anlegen (Optionen, Raster), Bestehendes bleibt. */
function ensureParts(q: Y.Map<unknown>, type: QType) {
  if (hasOptions(type) && !readItems(q, 'options').length) newItem(itemList(q, 'options'), '', 1);
  if (type === 'grid') {
    if (!readItems(q, 'rows').length) newItem(itemList(q, 'rows'), '', 1);
    if (!readItems(q, 'cols').length) newItem(itemList(q, 'cols'), '', 1);
  }
  if (type === 'rating' && q.get('max') === undefined) q.set('max', 5);
  if (type === 'scale' && q.get('max') === undefined) { q.set('min', 1); q.set('max', 5); }
}

export interface QuestionInput {
  type?: unknown; title?: unknown; note?: unknown; required?: unknown; other?: unknown;
  min?: unknown; max?: unknown; lo?: unknown; hi?: unknown;
  options?: unknown; rows?: unknown; cols?: unknown;
}

export function addQuestion(doc: Y.Doc, input: QuestionInput = {}, after?: string | null): string | null {
  const all = doc.getMap<Y.Map<unknown>>('questions');
  if (all.size >= MAX_QUESTIONS) return null;
  const type = qtype(input.type);
  const id = rid();
  const q = new Y.Map<unknown>();
  q.set('type', type);
  q.set('title', cleanLine(input.title, MAX_TITLE));
  q.set('pos', posAfter(formQuestions(doc), after));
  all.set(id, q);
  const lists: ['options' | 'rows' | 'cols', unknown][] = [['options', input.options], ['rows', input.rows], ['cols', input.cols]];
  for (const [key, labels] of lists) {
    if (!Array.isArray(labels)) continue;
    const list = itemList(q, key);
    labels.slice(0, MAX_ITEMS).forEach((l, k) => newItem(list, String(l ?? ''), k + 1));
  }
  updateQuestion(doc, id, { ...input, type: undefined, title: undefined });
  ensureParts(q, type);
  return id;
}

export function updateQuestion(doc: Y.Doc, id: string, f: QuestionInput): boolean {
  const q = qmap(doc, id);
  if (!q) return false;
  if (f.type !== undefined) { const t = qtype(f.type); q.set('type', t); ensureParts(q, t); }
  if (f.title !== undefined) q.set('title', cleanLine(f.title, MAX_TITLE));
  if (f.note !== undefined) q.set('note', cleanText(f.note, MAX_NOTE));
  if (f.required !== undefined) q.set('required', f.required === true);
  if (f.other !== undefined) q.set('other', f.other === true);
  if (f.min !== undefined) q.set('min', Number(f.min) === 0 ? 0 : 1);
  if (f.max !== undefined) q.set('max', clamp(f.max, 2, 10, 5));
  if (f.lo !== undefined) q.set('lo', cleanLine(f.lo, MAX_LABEL));
  if (f.hi !== undefined) q.set('hi', cleanLine(f.hi, MAX_LABEL));
  return true;
}

export function removeQuestion(doc: Y.Doc, id: string): boolean {
  const all = doc.getMap('questions');
  if (!all.has(id)) return false;
  all.delete(id);
  return true;
}

export function duplicateQuestion(doc: Y.Doc, id: string): string | null {
  const q = qmap(doc, id);
  if (!q) return null;
  const s = readQuestion(id, q);
  const copy = addQuestion(doc, {
    type: s.type, title: s.title, note: s.note, required: s.required, other: s.other,
    min: s.min, max: s.max, lo: s.lo, hi: s.hi,
    options: s.options.map(o => o.label), rows: s.rows.map(o => o.label), cols: s.cols.map(o => o.label),
  }, id);
  return copy;
}

function swap(list: { id: string; pos: number }[], id: string, dir: number, get: (id: string) => Y.Map<unknown> | undefined): boolean {
  const i = list.findIndex(x => x.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return false;
  const a = get(list[i].id), b = get(list[j].id);
  if (!a || !b) return false;
  // Gleiche Positionen (z. B. gleichzeitig angelegt): erst durchnummerieren.
  if (list.some((x, k) => k && x.pos === list[k - 1].pos)) list.forEach((x, k) => { get(x.id)?.set('pos', k + 1); x.pos = k + 1; });
  a.set('pos', list[j].pos);
  b.set('pos', list[i].pos);
  return true;
}

export function moveQuestion(doc: Y.Doc, id: string, dir: number): boolean {
  return swap(formQuestions(doc), id, dir, x => qmap(doc, x));
}

export function addItem(doc: Y.Doc, qid: string, key: 'options' | 'rows' | 'cols', label = '', after?: string | null): string | null {
  const q = qmap(doc, qid);
  if (!q) return null;
  const items = readItems(q, key);
  if (items.length >= MAX_ITEMS) return null;
  return newItem(itemList(q, key), label, posAfter(items, after));
}

export function updateItem(doc: Y.Doc, qid: string, key: 'options' | 'rows' | 'cols', item: string, label: unknown): boolean {
  const m = qmap(doc, qid)?.get(key);
  const it = m instanceof Y.Map ? (m as Y.Map<Y.Map<unknown>>).get(item) : undefined;
  if (!(it instanceof Y.Map)) return false;
  it.set('label', cleanLine(label, MAX_LABEL));
  return true;
}

export function removeItem(doc: Y.Doc, qid: string, key: 'options' | 'rows' | 'cols', item: string): boolean {
  const m = qmap(doc, qid)?.get(key);
  if (!(m instanceof Y.Map) || !m.has(item)) return false;
  m.delete(item);
  return true;
}

export function moveItem(doc: Y.Doc, qid: string, key: 'options' | 'rows' | 'cols', item: string, dir: number): boolean {
  const q = qmap(doc, qid);
  if (!q) return false;
  const list = itemList(q, key);
  return swap(readItems(q, key), item, dir, id => list.get(id));
}

// ── Antworten prüfen ────────────────────────────────────────────────────────

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** „3,5“ und „1.250“ wie im übrigen md: Komma ist das Dezimalzeichen, wenn es vorkommt. */
export function parseNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/[\s']/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const empty = (a: Answer | undefined) =>
  a === undefined || a === '' || (Array.isArray(a) && !a.length) || (typeof a === 'object' && !Array.isArray(a) && !Object.keys(a).length);

/**
 * Antworten säubern und prüfen. Unbekanntes fällt weg; Fehler stehen je Frage
 * in `errors`. Der Browser zeigt sie an den Fragen, der Server lehnt ab.
 */
export function checkAnswers(questions: Question[], raw: Record<string, unknown>): { answers: Record<string, Answer>; errors: Record<string, string> } {
  const answers: Record<string, Answer> = {};
  const errors: Record<string, string> = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const q of questions) {
    if (!isQuestion(q.type)) continue;
    const v = Object.prototype.hasOwnProperty.call(src, q.id) ? src[q.id] : undefined;
    let a: Answer | undefined;
    let err = '';
    switch (q.type) {
      case 'text':
      case 'email':
        a = cleanLine(v, MAX_SHORT);
        if (a && q.type === 'email' && !EMAIL.test(a)) err = 'Bitte eine gültige E-Mail-Adresse.';
        break;
      case 'long':
        a = cleanText(v, MAX_LONG).trim();
        break;
      case 'number': {
        if (v === '' || v === undefined || v === null) break;
        const n = parseNumber(v);
        if (n === null) err = 'Bitte eine Zahl.';
        else a = n;
        break;
      }
      case 'date':
        if (typeof v === 'string' && v) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v))) a = v;
          else err = 'Bitte ein Datum.';
        }
        break;
      case 'time':
        if (typeof v === 'string' && v) {
          const m = /^(\d{1,2}):(\d{2})$/.exec(v);
          if (m && +m[1] < 24 && +m[2] < 60) a = `${m[1].padStart(2, '0')}:${m[2]}`;
          else err = 'Bitte eine Uhrzeit.';
        }
        break;
      case 'choice':
      case 'select': {
        const s = cleanLine(v, MAX_SHORT);
        if (!s) break;
        if (shownItems(q.options).some(o => o.label.trim() === s) || q.other) a = s;
        else err = 'Diese Antwort gibt es nicht.';
        break;
      }
      case 'multi': {
        const labels = new Set(shownItems(q.options).map(o => o.label.trim()));
        const list = (Array.isArray(v) ? v : []).map(x => cleanLine(x, MAX_SHORT)).filter(Boolean);
        const picked = [...new Set(list)];
        const others = picked.filter(x => !labels.has(x));
        if (others.length > (q.other ? 1 : 0)) err = 'Diese Antwort gibt es nicht.';
        // Reihenfolge wie im Formular, „Sonstiges“ am Ende.
        else a = [...shownItems(q.options).map(o => o.label.trim()).filter(l => picked.includes(l)), ...others];
        break;
      }
      case 'scale':
      case 'rating': {
        if (v === '' || v === undefined || v === null) break;
        const n = Number(v);
        if (Number.isInteger(n) && n >= q.min && n <= q.max) a = n;
        else err = 'Bitte einen Wert wählen.';
        break;
      }
      case 'grid': {
        const rows = shownItems(q.rows).map(r => r.label.trim());
        const cols = new Set(shownItems(q.cols).map(c => c.label.trim()));
        const out: Record<string, string> = {};
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const r of rows) {
            const c = cleanLine((v as Record<string, unknown>)[r], MAX_LABEL);
            if (c && cols.has(c)) out[r] = c;
          }
        }
        a = out;
        if (q.required && Object.keys(out).length && Object.keys(out).length < rows.length) err = 'Bitte jede Zeile beantworten.';
        break;
      }
    }
    if (!err && q.required && empty(a)) err = 'Bitte beantworten.';
    if (err) errors[q.id] = err;
    else if (!empty(a)) answers[q.id] = a!;
  }
  return { answers, errors };
}

/** Antwort als Text (Übersicht, CSV, Markdown). */
export function answerText(a: Answer | undefined): string {
  if (a === undefined) return '';
  if (typeof a === 'number') return String(a).replace('.', ',');
  if (typeof a === 'string') return a;
  if (Array.isArray(a)) return a.join(', ');
  return Object.entries(a).map(([r, c]) => `${r}: ${c}`).join('; ');
}

// ── Für Agenten und Übersicht ───────────────────────────────────────────────

export interface FormSpec { title?: unknown; info?: unknown; thanks?: unknown; questions?: unknown }

export function buildForm(spec: FormSpec): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    setMeta(doc, { title: spec.title ?? '', info: spec.info ?? '', thanks: spec.thanks ?? '' });
    if (Array.isArray(spec.questions)) for (const q of spec.questions.slice(0, MAX_QUESTIONS)) if (q && typeof q === 'object') addQuestion(doc, q as QuestionInput);
  });
  return doc;
}

export function formJson(doc: Y.Doc) {
  const meta = formMeta(doc);
  return {
    ...meta,
    questions: formQuestions(doc).map(q => ({
      id: q.id, type: q.type, title: q.title, note: q.note || undefined, required: q.required || undefined,
      ...(hasOptions(q.type) ? { options: shownItems(q.options).map(o => o.label), other: q.other || undefined } : {}),
      ...(q.type === 'scale' ? { min: q.min, max: q.max, lo: q.lo || undefined, hi: q.hi || undefined } : {}),
      ...(q.type === 'rating' ? { max: q.max, lo: q.lo || undefined, hi: q.hi || undefined } : {}),
      ...(q.type === 'grid' ? { rows: shownItems(q.rows).map(o => o.label), cols: shownItems(q.cols).map(o => o.label) } : {}),
    })),
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Aufbau als Markdown (Titel, Übersicht, /<id>.md). Antworten stehen nicht drin. */
export function formMarkdown(doc: Y.Doc): string {
  const meta = formMeta(doc);
  const lines = [`# ${oneLine(meta.title) || 'Formular'}`];
  if (meta.info.trim()) lines.push('', meta.info.trim());
  let n = 0;
  for (const q of formQuestions(doc)) {
    if (q.type === 'section') {
      lines.push('', `## ${oneLine(q.title) || 'Abschnitt'}`);
      if (q.note.trim()) lines.push('', q.note.trim());
      continue;
    }
    n++;
    lines.push('', `**${n}. ${oneLine(q.title) || 'Frage'}**${q.required ? ' *' : ''}  `, `_${TYPE_LABEL[q.type]}_`);
    if (q.note.trim()) lines.push('', q.note.trim());
    if (hasOptions(q.type)) {
      const box = q.type === 'multi' ? '[ ]' : '( )';
      lines.push('', ...shownItems(q.options).map(o => `- ${box} ${oneLine(o.label)}`));
      if (q.other) lines.push(`- ${box} Sonstiges: ___`);
    } else if (q.type === 'scale') {
      lines.push('', `${q.min} ${q.lo ? `(${oneLine(q.lo)}) ` : ''}– ${q.max}${q.hi ? ` (${oneLine(q.hi)})` : ''}`);
    } else if (q.type === 'rating') {
      lines.push('', '☆'.repeat(q.max));
    } else if (q.type === 'grid') {
      const cols = shownItems(q.cols).map(c => oneLine(c.label));
      lines.push('', `| | ${cols.join(' | ')} |`, `|---|${cols.map(() => ':-:').join('|')}|`);
      for (const r of shownItems(q.rows)) lines.push(`| ${oneLine(r.label)} | ${cols.map(() => '○').join(' | ')} |`);
    }
  }
  return lines.join('\n') + '\n';
}

// ── Änderungen für Agenten ──────────────────────────────────────────────────
// Ganz oder gar nicht: Der Server probiert sie erst auf einer Kopie (doc.ts).
// Listen (options, rows, cols) werden als Ganzes gesetzt: Stelle für Stelle
// umbenannt, Neues angehängt, Überzähliges entfernt. So bleiben die IDs
// stehen, und wer das Formular gerade offen hat, sieht nur die Änderung.

export type FormOp = { op?: unknown; ref?: unknown; id?: unknown; after?: unknown } & QuestionInput & Partial<Record<'info' | 'thanks' | 'closed', unknown>>;

function setItems(doc: Y.Doc, qid: string, key: 'options' | 'rows' | 'cols', labels: unknown) {
  if (!Array.isArray(labels)) throw new Error(`"${key}" must be a list of strings.`);
  const q = qmap(doc, qid)!;
  const items = readItems(q, key);
  const want = labels.slice(0, MAX_ITEMS).map(l => String(l ?? ''));
  want.forEach((label, i) => {
    if (items[i]) updateItem(doc, qid, key, items[i].id, label);
    else addItem(doc, qid, key, label);
  });
  for (const it of items.slice(want.length)) removeItem(doc, qid, key, it.id);
}

/** Wendet die Operationen an. Liefert je Operation ein Ergebnis (bei add_question die neue ID). */
export function applyFormOps(doc: Y.Doc, ops: FormOp[]): { ok: true; id?: string }[] {
  if (!Array.isArray(ops)) throw new Error('"ops" must be a list.');
  const refs = new Map<string, string>();
  const qid = (v: unknown, field = 'id'): string => {
    const s = typeof v === 'string' ? refs.get(v) ?? v : '';
    if (!s || !qmap(doc, s)) throw new Error(`Unknown question "${String(v)}" in "${field}". Get ids with get_form.`);
    return s;
  };
  return ops.map((o, i) => {
    const at = `Operation ${i + 1} (${String(o?.op)}): `;
    try {
      switch (o?.op) {
        case 'set_form':
          setMeta(doc, { title: o.title, info: o.info, thanks: o.thanks, closed: o.closed });
          return { ok: true };
        case 'add_question': {
          const after = o.after === undefined || o.after === null ? null : qid(o.after, 'after');
          const id = addQuestion(doc, { ...o, options: undefined, rows: undefined, cols: undefined }, after);
          if (!id) throw new Error(`Too many questions (max ${MAX_QUESTIONS}).`);
          for (const key of ['options', 'rows', 'cols'] as const) if (o[key] !== undefined) setItems(doc, id, key, o[key]);
          if (typeof o.ref === 'string' && o.ref) refs.set(o.ref, id);
          return { ok: true, id };
        }
        case 'update_question': {
          const id = qid(o.id);
          updateQuestion(doc, id, { ...o, options: undefined, rows: undefined, cols: undefined });
          for (const key of ['options', 'rows', 'cols'] as const) if (o[key] !== undefined) setItems(doc, id, key, o[key]);
          return { ok: true, id };
        }
        case 'remove_question':
          removeQuestion(doc, qid(o.id));
          return { ok: true };
        case 'move_question': {
          const id = qid(o.id);
          const after = o.after === undefined || o.after === null ? null : qid(o.after, 'after');
          if (after === id) return { ok: true };
          const rest = formQuestions(doc).filter(q => q.id !== id);
          const i = after ? rest.findIndex(q => q.id === after) : -1;
          const prev = i >= 0 ? rest[i].pos : null;
          const next = rest[i + 1]?.pos ?? null;
          const pos = prev === null ? (next === null ? 1 : next - 1) : next === null ? prev + 1 : (prev + next) / 2;
          qmap(doc, id)!.set('pos', pos);
          return { ok: true };
        }
        default:
          throw new Error('unknown operation.');
      }
    } catch (e) {
      throw new Error(at + (e instanceof Error ? e.message : String(e)));
    }
  });
}
