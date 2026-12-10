// Ein Durable Object pro Dokument.
//
// Speicher (SQLite im Objekt):
//   meta     Schlüssel/Wert: id, created, updated, accessed, editKey, ownerKey,
//            pinned, imageBytes, markdown (letzter Stand als Text), title,
//            flushedSeq, trashed (Zeitpunkt, wenn im Papierkorb),
//            kind ('board' für Whiteboards, 'pack' für Packlisten, 'plan' für
//            Dienstpläne, 'form' für Formulare, sonst leer: Markdown),
//            agent ('1': von einem Agenten ohne API-Schlüssel angelegt),
//            (früher shareCode, shareUntil; die Codes vergibt jetzt die Registry)
//
// Whiteboards (src/shared/board.ts) und Packlisten (src/shared/pack.ts)
// liegen im selben Objekt, nur mit anderen Yjs-Typen. Der Schnappschuss
// `markdown` ist dann daraus erzeugt, damit Titel, Übersicht und /<id>.md wie
// bei Dokumenten funktionieren.
//
// Papierkorb: Wer das Dokument angelegt hat (ownerKey), kann es löschen. Es
// ist dann sofort für alle weg, bleibt aber TRASH_DAYS lang erhalten und
// lässt sich wiederherstellen; danach löscht der Alarm es samt Bildern.
//   updates  Yjs-Änderungen, eine Zeile pro Nachricht. Werden regelmäßig zu
//            einer einzigen Zeile zusammengefasst.
//   responses  Antworten auf Formulare (n laufende Nummer, at, data als JSON).
//            Absichtlich nicht im Yjs-Dokument: Das bekommt jeder, der das
//            Formular öffnet, die Antworten nur, wer bearbeiten darf.
//
// Solange niemand ein Dokument anlegt, wird nichts gespeichert: Wer nur eine
// URL aufruft, erzeugt keine Daten. Die Tabellen entstehen erst in create().
//
// Gemeinsames Bearbeiten läuft über WebSockets mit dem y-websocket-Protokoll
// (Sync + Awareness). Die Sockets nutzen die Hibernation-API: Ist es still,
// wird das Objekt aus dem Speicher geräumt und kostet nichts, die
// Verbindungen bleiben trotzdem offen.

import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { titleOf } from '../shared/render';
import { boardMarkdown, MAX_ITEMS } from '../shared/board';
import { applyPackOps, packJson, packMarkdown, MAX_PACK_ITEMS, type PackOp } from '../shared/pack';
import { applyAction, applyOps, MAX_BLOCKS, planJson, planMarkdown, type PlanActionInput, type PlanOp } from '../shared/plan';
import { applyFormOps, checkAnswers, formJson, formMarkdown, formMeta, formQuestions, MAX_QUESTIONS, MAX_RESPONSES, type FormOp, type FormResponse } from '../shared/form';
import { isRandomId, randomKey, randomToken, timingSafeEqual } from './crypto';
import { registry, type Env } from './env';

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_QUERY_AWARENESS = 3;
export const MSG_NOTICE = 9;

const DAY = 24 * 3600_000;
/** Nicht angepinnte Dokumente verschwinden nach so langer Zeit ohne Aufruf. */
export const EXPIRE_AFTER = 365 * DAY;
/** Leere Dokumente (z. B. nur für den Bearbeiten-Link angelegt) verschwinden nach so langer Zeit ohne Inhalt. */
export const EMPTY_FOR = 30 * DAY;
/** So lange bleibt ein gelöschtes Dokument im Papierkorb. */
export const TRASH_FOR = 30 * DAY;
const FLUSH_DELAY = 4000;
const COMPACT_AFTER = 200;
export const MAX_CHARS = 1_000_000;
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_AWARENESS_IDS = 16;
const MAX_RESPONSE_BYTES = 256 * 1024;
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
/** So lange gilt ein Code zum Freischalten nach dem letzten Abruf (vergeben von der Registry). */
export const SHARE_FOR = 15 * 60_000;

interface Attachment {
  edit: boolean;
  /** Awareness-Client-IDs dieses Sockets → letzte Uhr. Zum Aufräumen beim Schließen. */
  aw: Record<string, number>;
}

/** Ergebnis von Eintragen/Abstimmen bzw. Änderungen am Dienstplan (flach, damit es über RPC typisiert bleibt). */
export interface PlanOpResult { ok?: boolean; id?: string; tasks?: { id: string; name: string }[]; options?: { id: string; label: string }[] }
export interface PlanResult { ok: boolean; id?: string; results?: PlanOpResult[]; error?: string; status?: number }

export type DocKind = 'md' | 'board' | 'pack' | 'plan' | 'form';
const KINDS: DocKind[] = ['board', 'pack', 'plan', 'form'];

/** Ergebnis beim Absenden eines Formulars. */
export interface FormSubmitResult { ok: boolean; n?: number; error?: string; errors?: Record<string, string>; status?: number }
export const docKind = (v: unknown): DocKind => (KINDS.includes(v as DocKind) ? (v as DocKind) : 'md');

export interface DocInfo {
  exists: boolean;
  kind?: DocKind;
  markdown: string;
  title: string;
  updated: number;
  pinned: boolean;
  movedTo?: string;
  /** Im Papierkorb seit (ms). Dann sind markdown und title leer. */
  trashed?: number;
}

export interface MoveData {
  markdown: string;
  editKey: string;
  ownerKey: string | null;
  created: number;
  pinned: boolean;
  imageBytes: number;
  imgPrefix: string;
  kind?: DocKind;
  /** Boards: kompletter Yjs-Stand (Markdown wäre verlustbehaftet). */
  state?: Uint8Array;
  /** Formulare: alle Antworten. */
  responses?: FormResponse[];
}

const bytes = (u: Uint8Array) => u.slice().buffer;

export class Doc extends DurableObject<Env> {
  sql: SqlStorage;
  ydoc: Y.Doc | null = null;
  flushPending = false;
  /** Sperre während eines laufenden Umbenennens (verhindert parallele Kopien mit gleichem imgPrefix). */
  moving = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  // ── Grundlagen ────────────────────────────────────────────────────────────

  exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
  }

  private get(k: string): string | null {
    const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray();
    return r.length ? (r[0].v as string) : null;
  }

  private set(k: string, v: string | number) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  private num(k: string): number {
    return Number(this.get(k) || 0);
  }

  private maxSeq(): number {
    return (this.sql.exec('SELECT COALESCE(MAX(id), 0) AS m FROM updates').one().m as number) || 0;
  }

  private load(): Y.Doc {
    if (this.ydoc) return this.ydoc;
    const doc = new Y.Doc({ gc: true });
    const rows = this.sql.exec('SELECT data FROM updates ORDER BY id').toArray();
    if (rows.length) {
      Y.applyUpdate(doc, Y.mergeUpdates(rows.map(r => new Uint8Array(r.data as ArrayBuffer))));
    }
    doc.on('update', (update: Uint8Array, origin: unknown) => this.onUpdate(update, origin));
    this.ydoc = doc;
    return doc;
  }

  private text(): Y.Text {
    return this.load().getText('md');
  }

  private kind(): DocKind {
    return docKind(this.get('kind'));
  }

  /** Text bzw. aus Board oder Packliste erzeugtes Markdown. */
  private current(doc: Y.Doc): string {
    const kind = this.kind();
    return kind === 'board' ? boardMarkdown(doc) : kind === 'pack' ? packMarkdown(doc) : kind === 'plan' ? planMarkdown(doc) : kind === 'form' ? formMarkdown(doc) : doc.getText('md').toString();
  }

  /** Aktueller Text, ohne das Yjs-Dokument zu laden, wenn der Schnappschuss aktuell ist. */
  private markdown(): string {
    if (this.ydoc || this.maxSeq() !== this.num('flushedSeq')) return this.current(this.load());
    return this.get('markdown') || '';
  }

  /** Ohne Inhalt: Text bzw. Board/Packliste wie frisch angelegt, keine Bilder. */
  private empty(): boolean {
    if (!this.live() || this.num('imageBytes')) return false;
    return this.markdown().trim() === this.current(new Y.Doc()).trim();
  }

  /** Existiert, ist nicht umgezogen und nicht im Papierkorb. */
  live(): boolean {
    return this.exists() && !this.get('movedTo') && !this.get('trashed');
  }

  /** Existiert und ist nicht umgezogen (auch im Papierkorb). */
  private present(): boolean {
    return this.exists() && !this.get('movedTo');
  }

  /** Präfix der Bilder in R2. Bleibt beim Umbenennen gleich, damit Bild-Links weiter stimmen. */
  private imagePrefix(): string {
    return this.get('imgPrefix') || this.get('id')!;
  }

  // ── Öffentliche Methoden (RPC aus dem Worker) ─────────────────────────────

  async info(touch = false): Promise<DocInfo> {
    const none = { exists: false, markdown: '', title: '', updated: 0, pinned: false };
    if (!this.exists()) return none;
    if (touch) await this.touch();
    const movedTo = this.get('movedTo');
    if (movedTo) return { ...none, movedTo };
    const trashed = this.num('trashed');
    if (trashed) return { ...none, exists: true, trashed };
    const markdown = this.markdown();
    return {
      exists: true,
      kind: this.kind(),
      markdown,
      title: titleOf(markdown),
      updated: this.num('updated'),
      pinned: this.get('pinned') === '1',
    };
  }

  /**
   * Legt das Dokument an. `from` übernimmt Schlüssel, Bilder und Metadaten
   * eines umbenannten Dokuments.
   */
  async create(id: string, initial = '', from?: MoveData, kind: DocKind = 'md', state?: Uint8Array, agent = false): Promise<string | null> {
    if (this.exists()) return null;
    this.sql.exec(`
      CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE updates (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB);
    `);
    const now = Date.now();
    const editKey = from?.editKey ?? randomKey();
    const ownerKey = from ? from.ownerKey : randomToken(18);
    const meta = {
      id, created: from?.created ?? now, updated: now, accessed: now, editKey, ...(ownerKey ? { ownerKey } : {}),
      pinned: from?.pinned ? 1 : 0, imageBytes: from?.imageBytes ?? 0, imgPrefix: from?.imgPrefix ?? id,
      flushedSeq: 0, markdown: '',
      ...((from?.kind ?? kind) !== 'md' ? { kind: from?.kind ?? kind } : {}),
      ...(agent ? { agent: 1 } : {}),
    };
    for (const [k, v] of Object.entries(meta)) this.set(k, v);
    if (from?.state) Y.applyUpdate(this.load(), from.state);
    else if (state) Y.applyUpdate(this.load(), state);
    else if (this.kind() === 'md' && (from?.markdown || initial)) this.text().insert(0, (from?.markdown ?? initial).slice(0, MAX_CHARS));
    if (from?.responses?.length) {
      this.responsesTable();
      for (const r of from.responses) this.sql.exec('INSERT INTO responses (id, n, at, data) VALUES (?, ?, ?, ?)', r.id, r.n, r.at, JSON.stringify(r.answers));
    }
    await this.flush(true);
    await this.scheduleAlarm();
    return editKey;
  }

  /** Besitzer-Schlüssel (nur direkt nach create() an den Ersteller). */
  ownerKey(): string | null {
    return this.present() ? this.get('ownerKey') : null;
  }

  /** Ist das der Schlüssel des Erstellers? Gilt auch im Papierkorb. */
  checkOwner(key: string | null): boolean {
    const own = this.present() ? this.get('ownerKey') : null;
    return !!key && !!own && timingSafeEqual(key, own);
  }

  /** Nur nach geprüfter 2FA: Besitzer-Schlüssel, bei alten Dokumenten neu angelegt. */
  ensureOwnerKey(): string | null {
    if (!this.live()) return null;
    let key = this.get('ownerKey');
    if (!key) { key = randomToken(18); this.set('ownerKey', key); }
    return key;
  }

  // ── Papierkorb ────────────────────────────────────────────────────────────

  /** Inhalt auch im Papierkorb (nur nach geprüftem Besitzer bzw. Admin). */
  peek(): { markdown: string; title: string; trashed: number } | null {
    if (!this.present()) return null;
    const markdown = this.markdown();
    return { markdown, title: titleOf(markdown), trashed: this.num('trashed') };
  }

  async trash(): Promise<number | null> {
    if (!this.live()) return null;
    await this.flush(true);
    const id = this.get('id');
    const at = Date.now();
    this.set('trashed', at);
    this.ydoc?.destroy();
    this.ydoc = null;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4410, 'Im Papierkorb'); } catch { /* schon zu */ }
    }
    if (id) await registry(this.env).clearShareCodes(id);
    await this.report();
    await this.scheduleAlarm();
    return at;
  }

  async restore(): Promise<boolean> {
    if (!this.present() || !this.get('trashed')) return false;
    this.sql.exec("DELETE FROM meta WHERE k = 'trashed'");
    this.set('accessed', Date.now());
    await this.report();
    await this.scheduleAlarm();
    return true;
  }

  checkKey(key: string | null): boolean {
    return !!key && this.live() && timingSafeEqual(key, this.get('editKey'));
  }

  /** Nur nach geprüfter 2FA aufrufen. Schaltet genau dieses Dokument frei. */
  getEditKey(): string | null {
    return this.live() ? this.get('editKey') : null;
  }

  async setPinned(pinned: boolean) {
    if (!this.live()) return;
    this.set('pinned', pinned ? 1 : 0);
    await this.report();
    await this.scheduleAlarm();
  }

  async replace(markdown: string): Promise<boolean> {
    if (!this.live() || this.kind() !== 'md') return false;
    const t = this.text();
    this.load().transact(() => {
      t.delete(0, t.length);
      t.insert(0, markdown.slice(0, MAX_CHARS));
    }, 'api');
    await this.flush(true);
    return true;
  }

  /**
   * Gezielte Änderungen für Agenten (MCP edit_doc): Suchen/Ersetzen (die
   * Stelle muss genau einmal vorkommen) und Anhängen. Ganz oder gar nicht.
   * Anders als replace() bleibt der Rest unangetastet, so gehen gleichzeitige
   * Änderungen anderer an anderen Stellen nicht verloren.
   */
  async editText(editsJson: string): Promise<{ ok: boolean; error?: string; status?: number; markdown?: string }> {
    if (!this.live()) return { ok: false, status: 404, error: 'Document not found.' };
    if (this.kind() !== 'md') return { ok: false, status: 409, error: 'Only Markdown documents can be edited as text.' };
    let edits: unknown;
    try { edits = JSON.parse(editsJson); } catch { edits = null; }
    if (!Array.isArray(edits) || !edits.length) return { ok: false, status: 400, error: 'No edits.' };
    const t = this.text();
    // Erst am Text durchspielen, dann dieselben Schritte aufs Yjs-Dokument.
    let s = t.toString();
    const steps: { at: number; del: number; ins: string }[] = [];
    for (const [i, e] of edits.entries()) {
      const edit = (e && typeof e === 'object' ? e : {}) as { find?: unknown; replace?: unknown; append?: unknown };
      if (typeof edit.append === 'string') {
        const sep = !s || s.endsWith('\n\n') || edit.append.startsWith('\n') ? '' : s.endsWith('\n') ? '\n' : '\n\n';
        steps.push({ at: s.length, del: 0, ins: sep + edit.append });
        s += sep + edit.append;
        continue;
      }
      if (typeof edit.find !== 'string' || !edit.find || typeof edit.replace !== 'string') return { ok: false, status: 400, error: `Edit ${i + 1}: needs "find" and "replace" (or "append").` };
      const at = s.indexOf(edit.find);
      if (at < 0) return { ok: false, status: 409, error: `Edit ${i + 1}: "find" text not found. Read the document again (get_doc).` };
      if (s.indexOf(edit.find, at + 1) >= 0) return { ok: false, status: 409, error: `Edit ${i + 1}: "find" text occurs more than once. Include more surrounding text.` };
      steps.push({ at, del: edit.find.length, ins: edit.replace });
      s = s.slice(0, at) + edit.replace + s.slice(at + edit.find.length);
    }
    if (s.length > MAX_CHARS) return { ok: false, status: 413, error: 'Text too long.' };
    this.load().transact(() => {
      for (const st of steps) {
        if (st.del) t.delete(st.at, st.del);
        if (st.ins) t.insert(st.at, st.ins);
      }
    }, 'api');
    await this.flush(true);
    return { ok: true, markdown: s };
  }

  /** Bucht Speicher für ein Bild und gibt den R2-Präfix zurück; null, wenn voll. */
  async reserveImage(size: number): Promise<string | null> {
    if (!this.live() || size <= 0) return null;
    const used = this.num('imageBytes');
    if (used + size > MAX_IMAGE_BYTES) return null;
    this.set('imageBytes', used + size);
    this.scheduleFlush();
    return this.imagePrefix();
  }

  /** Gibt reservierten Bildspeicher wieder frei, falls der R2-Upload scheitert. */
  releaseImage(size: number) {
    if (!this.live() || size <= 0) return;
    this.set('imageBytes', Math.max(0, this.num('imageBytes') - size));
    this.scheduleFlush();
  }

  // ── Dienstplan ────────────────────────────────────────────────────────────
  // Eintragen und Abstimmen laufen hier durch, nicht über den WebSocket: Das
  // Objekt arbeitet eine Anfrage nach der anderen ab, so prüft es freie
  // Plätze verlässlich. Wer den Plan offen hat, sieht die Änderung sofort
  // (onUpdate verteilt sie wie jede andere).

  /** `action`: PlanActionInput als JSON (RPC-Typen kennen kein unknown). */
  planAction(action: string, pids: string[], editor: boolean): PlanResult {
    const a = JSON.parse(action) as PlanActionInput;
    if (!this.live() || this.kind() !== 'plan') return { ok: false, error: 'Plan nicht gefunden.', status: 404 };
    let result: PlanResult = { ok: false, error: 'Ging nicht.' };
    this.load().transact(() => { result = applyAction(this.load(), a, pids, editor); }, 'api');
    return result;
  }

  /** Änderungen von Agenten. Erst auf einer Kopie probieren: ganz oder gar nicht. */
  planOps(opsJson: string): PlanResult {
    const ops = JSON.parse(opsJson) as PlanOp[];
    if (!this.live() || this.kind() !== 'plan') return { ok: false, error: 'Plan not found.', status: 404 };
    const doc = this.load();
    const trial = new Y.Doc();
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
    try {
      trial.transact(() => applyOps(trial, ops));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), status: 400 };
    }
    let results: PlanOpResult[] = [];
    doc.transact(() => { results = applyOps(doc, ops) as PlanOpResult[]; }, 'api');
    return { ok: true, results };
  }

  planState(): ReturnType<typeof planJson> | null {
    if (!this.live() || this.kind() !== 'plan') return null;
    return planJson(this.load());
  }

  /** Packliste für Agenten: wie bei Plänen ganz oder gar nicht. */
  packOps(opsJson: string): PlanResult {
    const ops = JSON.parse(opsJson) as PackOp[];
    if (!this.live() || this.kind() !== 'pack') return { ok: false, error: 'Packing list not found.', status: 404 };
    const doc = this.load();
    const trial = new Y.Doc();
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
    try {
      trial.transact(() => applyPackOps(trial, ops));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), status: 400 };
    }
    let results: PlanOpResult[] = [];
    doc.transact(() => { results = applyPackOps(doc, ops) as PlanOpResult[]; }, 'api');
    return { ok: true, results };
  }

  packState(): ReturnType<typeof packJson> | null {
    if (!this.live() || this.kind() !== 'pack') return null;
    return packJson(this.load());
  }

  // ── Formular ──────────────────────────────────────────────────────────────
  // Antworten gehen über die API hierher, nicht über den WebSocket (über den
  // dürfen Antwortende nichts schreiben). Wer das Formular bearbeitet, bekommt
  // über seinen Socket nur die Meldung „neue Antwort“ und holt sie dann ab.

  private responsesTable() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS responses (id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL)');
  }

  private isForm(): boolean {
    return this.live() && this.kind() === 'form';
  }

  /** `answers`: JSON vom Browser bzw. Agenten (RPC-Typen kennen kein unknown). */
  async formSubmit(answers: string): Promise<FormSubmitResult> {
    if (!this.isForm()) return { ok: false, error: 'Formular nicht gefunden.', status: 404 };
    const doc = this.load();
    if (formMeta(doc).closed) return { ok: false, error: 'Dieses Formular nimmt keine Antworten mehr an.', status: 403 };
    let raw: Record<string, unknown> = {};
    try { raw = JSON.parse(answers) ?? {}; } catch { /* leer */ }
    const r = checkAnswers(formQuestions(doc), raw);
    if (Object.keys(r.errors).length) return { ok: false, error: 'Bitte die markierten Fragen prüfen.', errors: r.errors, status: 400 };
    if (!Object.keys(r.answers).length) return { ok: false, error: 'Die Antwort ist leer.', status: 400 };
    const data = JSON.stringify(r.answers);
    if (new TextEncoder().encode(data).length > MAX_RESPONSE_BYTES) return { ok: false, error: 'Die Antwort ist zu groß.', status: 413 };
    this.responsesTable();
    const count = this.sql.exec('SELECT COUNT(*) AS c, COALESCE(MAX(n), 0) AS m FROM responses').one();
    if ((count.c as number) >= MAX_RESPONSES) return { ok: false, error: 'Dieses Formular hat die Höchstzahl an Antworten erreicht.', status: 409 };
    const n = (count.m as number) + 1;
    const at = Date.now();
    this.sql.exec('INSERT INTO responses (id, n, at, data) VALUES (?, ?, ?, ?)', randomToken(9), n, at, data);
    this.set('updated', at);
    this.notifyEditors({ type: 'responses', count: (count.c as number) + 1 });
    return { ok: true, n };
  }

  /** Alle Antworten, neueste zuletzt (nur nach geprüftem Schlüssel aufrufen). */
  formResponses(): FormResponse[] | null {
    if (!this.isForm()) return null;
    this.responsesTable();
    return this.sql.exec('SELECT id, n, at, data FROM responses ORDER BY n').toArray().map(r => ({
      id: r.id as string, n: r.n as number, at: r.at as number, answers: JSON.parse(r.data as string),
    }));
  }

  /**
   * Antworten von anderswo übernehmen (z. B. Formspree), mit ihrem Zeitpunkt.
   * Geprüft wie beim Absenden, nur Pflichtfragen dürfen fehlen. Ganz oder gar
   * nicht. Nur nach geprüftem Schlüssel aufrufen. `list`: JSON [{ at, answers }].
   */
  formImport(list: string): FormSubmitResult & { added?: number } {
    if (!this.isForm()) return { ok: false, error: 'Formular nicht gefunden.', status: 404 };
    let items: { at?: unknown; answers?: unknown }[] = [];
    try { items = JSON.parse(list); } catch { /* leer */ }
    if (!Array.isArray(items) || !items.length || items.length > 1000) return { ok: false, error: 'Erwartet { responses: [{ at, answers }] } mit 1 bis 1000 Einträgen.', status: 400 };
    const qs = formQuestions(this.load()).map(q => ({ ...q, required: false }));
    const rows: { at: number; data: string }[] = [];
    for (const [i, it] of items.entries()) {
      const at = typeof it?.at === 'number' ? it.at : Date.parse(String(it?.at ?? ''));
      if (!Number.isFinite(at) || at <= 0 || at > Date.now() + 86_400_000) return { ok: false, error: `Antwort ${i + 1}: Zeitpunkt fehlt oder stimmt nicht.`, status: 400 };
      const r = checkAnswers(qs, (it?.answers ?? {}) as Record<string, unknown>);
      if (Object.keys(r.errors).length) return { ok: false, error: `Antwort ${i + 1} passt nicht zum Formular.`, errors: r.errors, status: 400 };
      if (Object.keys(r.answers).length) {
        const data = JSON.stringify(r.answers);
        if (new TextEncoder().encode(data).length > MAX_RESPONSE_BYTES) return { ok: false, error: `Antwort ${i + 1} ist zu groß.`, status: 413 };
        rows.push({ at, data });
      }
    }
    this.responsesTable();
    const count = this.sql.exec('SELECT COUNT(*) AS c, COALESCE(MAX(n), 0) AS m FROM responses').one();
    if ((count.c as number) + rows.length > MAX_RESPONSES) return { ok: false, error: 'Zu viele Antworten.', status: 409 };
    let n = count.m as number;
    for (const row of rows.sort((a, b) => a.at - b.at)) this.sql.exec('INSERT INTO responses (id, n, at, data) VALUES (?, ?, ?, ?)', randomToken(9), ++n, row.at, row.data);
    this.notifyEditors({ type: 'responses', count: (count.c as number) + rows.length });
    return { ok: true, added: rows.length };
  }

  /** Eine Antwort löschen bzw. ohne `id` alle (nur nach geprüftem Schlüssel). */
  formDelete(id: string | null): boolean {
    if (!this.isForm()) return false;
    this.responsesTable();
    if (id) this.sql.exec('DELETE FROM responses WHERE id = ?', id);
    else this.sql.exec('DELETE FROM responses');
    const c = this.sql.exec('SELECT COUNT(*) AS c FROM responses').one().c as number;
    this.notifyEditors({ type: 'responses', count: c });
    return true;
  }

  /** Aufbau ändern (Agenten). Erst auf einer Kopie probieren: ganz oder gar nicht. */
  formOps(opsJson: string): PlanResult {
    const ops = JSON.parse(opsJson) as FormOp[];
    if (!this.isForm()) return { ok: false, error: 'Form not found.', status: 404 };
    const doc = this.load();
    const trial = new Y.Doc();
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
    try {
      trial.transact(() => applyFormOps(trial, ops));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), status: 400 };
    }
    let results: PlanOpResult[] = [];
    doc.transact(() => { results = applyFormOps(doc, ops); }, 'api');
    return { ok: true, results };
  }

  formState(): ReturnType<typeof formJson> & { responses: number } | null {
    if (!this.isForm()) return null;
    this.responsesTable();
    return { ...formJson(this.load()), responses: this.sql.exec('SELECT COUNT(*) AS c FROM responses').one().c as number };
  }

  private notifyEditors(payload: object) {
    const msg = notice(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att?.edit) continue;
      try { ws.send(msg); } catch { /* Verbindung schon weg */ }
    }
  }

  // ── Umbenennen ────────────────────────────────────────────────────────────

  /** Alles, was das neue Dokument braucht. Sperrt parallele Umbenennungen bis moveTo()/cancelMove(). */
  moveData(): MoveData | null {
    if (!this.live() || this.moving) return null;
    this.moving = true;
    return {
      markdown: this.markdown(),
      editKey: this.get('editKey')!,
      ownerKey: this.get('ownerKey'),
      created: this.num('created'),
      pinned: this.get('pinned') === '1',
      imageBytes: this.num('imageBytes'),
      imgPrefix: this.imagePrefix(),
      kind: this.kind(),
      ...(this.kind() !== 'md' ? { state: Y.encodeStateAsUpdate(this.load()) } : {}),
      ...(this.kind() === 'form' ? { responses: this.formResponses() ?? [] } : {}),
    };
  }

  /** Hebt die Umbenennen-Sperre wieder auf, falls das Ziel nicht angelegt werden konnte. */
  cancelMove() {
    this.moving = false;
  }

  /**
   * Nach dem Umbenennen. War die alte Adresse zufällig erzeugt, wird sie zur
   * Weiterleitung, damit schon geteilte Links weiter funktionieren (nach
   * 12 Monaten ohne Aufruf verschwindet auch die). Selbst gewählte Namen
   * werden einfach wieder frei – so lassen sich keine Alias-Ketten anlegen.
   * Die Bilder gehören in beiden Fällen jetzt dem neuen Dokument.
   */
  async moveTo(to: string) {
    this.moving = false;
    if (!this.live()) return;
    const id = this.get('id')!;
    this.ydoc?.destroy();
    this.ydoc = null;
    this.flushPending = false;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4301, to); } catch { /* schon zu */ }
    }
    await registry(this.env).remove(id);
    if (!isRandomId(id)) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }
    this.sql.exec('DELETE FROM updates');
    this.sql.exec('DROP TABLE IF EXISTS responses');
    this.sql.exec("DELETE FROM meta WHERE k NOT IN ('id', 'created', 'accessed')");
    this.set('movedTo', to);
    this.set('accessed', Date.now());
    await this.scheduleAlarm();
  }

  async destroy(): Promise<void> {
    const live = this.present();
    const id = this.exists() ? this.get('id') : null;
    const prefix = live ? this.imagePrefix() : null;
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4404, 'Dokument gelöscht'); } catch { /* schon zu */ }
    }
    if (prefix) {
      let cursor: string | undefined;
      do {
        const list = await this.env.IMAGES.list({ prefix: `${prefix}/`, cursor });
        if (list.objects.length) await this.env.IMAGES.delete(list.objects.map(o => o.key));
        cursor = list.truncated ? list.cursor : undefined;
      } while (cursor);
    }
    if (id && live) await registry(this.env).remove(id);
    this.ydoc?.destroy();
    this.ydoc = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ── Speichern, Zusammenfassen, Ablauf ─────────────────────────────────────

  private onUpdate(update: Uint8Array, origin: unknown) {
    this.sql.exec('INSERT INTO updates (data) VALUES (?)', bytes(update));
    const msg = encoding.createEncoder();
    encoding.writeVarUint(msg, MSG_SYNC);
    syncProtocol.writeUpdate(msg, update);
    this.broadcast(encoding.toUint8Array(msg), origin);
    this.scheduleFlush();
  }

  private scheduleFlush() {
    if (this.flushPending) return;
    this.flushPending = true;
    void this.ctx.storage.setAlarm(Date.now() + FLUSH_DELAY).catch(err => {
      this.flushPending = false;
      console.error('Alarm', err);
    });
  }

  /** Schreibt Text-Schnappschuss und Übersicht, fasst Updates zusammen. */
  private async flush(force = false) {
    if (!this.live()) return;
    const seq = this.maxSeq();
    if (!force && seq === this.num('flushedSeq') && !this.flushPending) return;
    this.flushPending = false;
    const doc = this.load();
    const markdown = this.current(doc);
    let flushed = seq;
    const count = this.sql.exec('SELECT COUNT(*) AS n FROM updates').one().n as number;
    if (count > COMPACT_AFTER) {
      const merged = Y.encodeStateAsUpdate(doc);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM updates');
        this.sql.exec('INSERT INTO updates (data) VALUES (?)', bytes(merged));
      });
      flushed = this.maxSeq();
    }
    if (markdown !== this.get('markdown')) {
      this.set('markdown', markdown);
      this.set('updated', Date.now());
    }
    await this.report(markdown);
    this.set('flushedSeq', flushed);
  }

  private async report(markdown = this.markdown()) {
    const body = markdown.replace(/^---\n[\s\S]*?\n---\n?/, '');
    await registry(this.env).upsert({
      id: this.get('id')!,
      title: titleOf(markdown),
      snippet: body.replace(/\s+/g, ' ').trim().slice(0, 240),
      created: this.num('created'),
      updated: this.num('updated'),
      size: new TextEncoder().encode(markdown).length,
      images: this.num('imageBytes'),
      pinned: this.get('pinned') === '1',
      trashed: this.num('trashed'),
      agent: this.get('agent') === '1',
    });
  }

  /** Merkt sich den letzten Aufruf (höchstens einmal am Tag ein Schreibzugriff). */
  private async touch() {
    if (Date.now() - this.num('accessed') < DAY) return;
    this.set('accessed', Date.now());
    if (!this.flushPending) await this.scheduleAlarm();
  }

  private async scheduleAlarm() {
    if (this.flushPending) return;
    const trashed = this.num('trashed');
    if (trashed) { await this.ctx.storage.setAlarm(trashed + TRASH_FOR); return; }
    if (this.get('pinned') === '1') { await this.ctx.storage.deleteAlarm(); return; }
    let at = this.num('accessed') + EXPIRE_AFTER;
    // Leer: schon EMPTY_FOR nach der letzten Änderung weg.
    if (this.empty()) at = Math.min(at, this.num('updated') + EMPTY_FOR);
    await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    if (!this.exists()) return;
    const trashed = this.num('trashed');
    if (trashed) {
      if (Date.now() >= trashed + TRASH_FOR) await this.destroy();
      else await this.scheduleAlarm();
      return;
    }
    if (this.get('pinned') !== '1' && Date.now() - this.num('accessed') >= EXPIRE_AFTER) {
      // Löscht auch Weiterleitungen umbenannter Dokumente (ohne deren Bilder).
      await this.destroy();
      return;
    }
    this.flushPending = true;
    await this.flush();
    if (this.get('pinned') !== '1' && this.empty() && Date.now() - this.num('updated') >= EMPTY_FOR) {
      // Hat es gerade jemand offen (fängt vielleicht an zu schreiben): später noch einmal.
      if (this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(Date.now() + DAY);
      else await this.destroy();
      return;
    }
    await this.scheduleAlarm();
  }

  // ── WebSockets ────────────────────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Erwartet WebSocket', { status: 426 });
    if (!this.exists()) return new Response('Nicht gefunden', { status: 404 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const movedTo = this.get('movedTo');
    if (movedTo || this.get('trashed')) {
      server.accept();
      if (movedTo) server.close(4301, movedTo);
      else server.close(4410, 'Im Papierkorb');
      return new Response(null, { status: 101, webSocket: client });
    }

    const edit = this.checkKey(request.headers.get('X-Md-Key'));
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ edit, aw: {} } satisfies Attachment);

    // Zuerst: Rolle mitteilen, dann Sync-Schritt 1 (der Client schickt, was uns fehlt).
    server.send(notice({ type: 'hello', edit }));
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, this.load());
    server.send(encoding.toUint8Array(enc));

    // Die anderen sollen ihre Cursor neu senden, damit der Neue sie sieht.
    const q = encoding.createEncoder();
    encoding.writeVarUint(q, MSG_QUERY_AWARENESS);
    this.broadcast(encoding.toUint8Array(q), server);

    await this.touch();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string) {
    if (typeof message === 'string') return;
    if (message.byteLength > MAX_MESSAGE) { ws.close(1009, 'Nachricht zu groß'); return; }
    try {
      this.handleMessage(ws, new Uint8Array(message));
    } catch (err) {
      // Kaputte Nachricht (falsches Protokoll, ungültiges Yjs-Update): Verbindung zu.
      console.error('WebSocket', err);
      try { ws.close(1007, 'Ungültige Nachricht'); } catch { /* schon zu */ }
    }
  }

  private handleMessage(ws: WebSocket, data: Uint8Array) {
    const att = ws.deserializeAttachment() as Attachment;
    const dec = decoding.createDecoder(data);
    const type = decoding.readVarUint(dec);

    if (type === MSG_SYNC) {
      const sub = decoding.readVarUint(dec);
      if (sub === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(dec);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep2(enc, this.load(), sv);
        ws.send(encoding.toUint8Array(enc));
      } else {
        const update = decoding.readVarUint8Array(dec);
        if (!att.edit) { ws.send(notice({ type: 'readonly' })); return; }
        if (this.full()) { ws.send(notice({ type: 'limit' })); return; }
        Y.applyUpdate(this.load(), update, ws);
      }
      return;
    }

    if (type === MSG_AWARENESS) {
      // Nur wer bearbeiten darf, sendet Cursor/Laser/„Alle zu mir holen“.
      if (!att.edit) return;
      // Nur mitschreiben, welche Client-IDs zu diesem Socket gehören, und weiterreichen.
      const inner = decoding.createDecoder(decoding.readVarUint8Array(dec));
      const n = decoding.readVarUint(inner);
      for (let i = 0; i < n; i++) {
        const id = decoding.readVarUint(inner);
        const clock = decoding.readVarUint(inner);
        const state = decoding.readVarString(inner);
        if (state === 'null') delete att.aw[id];
        else if (id in att.aw || Object.keys(att.aw).length < MAX_AWARENESS_IDS) att.aw[id] = clock;
      }
      ws.serializeAttachment(att);
      this.broadcast(data, ws);
      return;
    }

    if (type === MSG_QUERY_AWARENESS) {
      if (data.byteLength > 2) return;
      this.broadcast(new Uint8Array([MSG_QUERY_AWARENESS]), ws);
    }
  }

  /** Maximalgröße erreicht: Text zu lang bzw. zu viele Elemente auf dem Board. */
  private full(): boolean {
    if (this.kind() === 'board') return this.load().getMap('items').size > MAX_ITEMS;
    if (this.kind() === 'pack') return this.load().getMap('items').size > MAX_PACK_ITEMS;
    if (this.kind() === 'plan') return this.load().getMap('blocks').size > MAX_BLOCKS;
    if (this.kind() === 'form') return this.load().getMap('questions').size > MAX_QUESTIONS;
    return this.text().length > MAX_CHARS;
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.dropAwareness(ws);
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch { /* schon zu */ }
  }

  async webSocketError(ws: WebSocket) {
    this.dropAwareness(ws);
  }

  /** Meldet den anderen, dass die Cursor dieses Sockets weg sind. */
  private dropAwareness(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment | null;
    const ids = Object.entries(att?.aw || {});
    if (!ids.length) return;
    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, ids.length);
    for (const [id, clock] of ids) {
      encoding.writeVarUint(inner, Number(id));
      encoding.writeVarUint(inner, clock + 1);
      encoding.writeVarString(inner, 'null');
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
    this.broadcast(encoding.toUint8Array(enc), ws);
  }

  private broadcast(data: Uint8Array, except?: unknown) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(data); } catch { /* Verbindung schon weg */ }
    }
  }
}

function notice(payload: object): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_NOTICE);
  encoding.writeVarString(enc, JSON.stringify(payload));
  return encoding.toUint8Array(enc);
}
