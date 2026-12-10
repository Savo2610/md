// Registry: genau eine Instanz ("main").
//
//  - Übersicht aller Dokumente für die Admin-Seite (Titel, Anfang des Texts,
//    Größe, Zeitstempel). Die Dokumente selbst liegen in ihren Doc-Objekten;
//    hier steht nur, was man zum Aufräumen braucht.
//  - Schutz der 2FA-Freischaltung: Fehlversuche pro IP und insgesamt, und
//    bereits benutzte Codes (jeder Code gilt nur einmal).
//  - Codes zum Freischalten aus „Teilen“: welcher Code gerade zu welchem
//    Dokument gehört (eindeutig, damit man ihn überall eingeben kann), mit
//    eigener Bremse für Fehlversuche.
//  - Memos, die der Admin per API vorbereitet hat (Umzug aus einer anderen
//    App). Sie wandern beim nächsten Öffnen von /memos ins Admin-Konto.
//  - Tageskontingent für Dokumente, die Agenten ohne API-Schlüssel anlegen.
//  - Eingang: Dokumente, die Agenten dem Admin geschickt haben. Sie wandern
//    beim nächsten Abgleich (/api/me) in die Dokumentliste des Admin-Kontos.

import { DurableObject } from 'cloudflare:workers';
import { randomDigits } from './crypto';
import type { Env } from './env';

export interface DocSummary {
  id: string;
  title: string;
  snippet: string;
  created: number;
  updated: number;
  size: number;
  images: number;
  pinned: boolean;
  /** Im Papierkorb seit (ms), sonst 0. */
  trashed: number;
  /** Von einem Agenten ohne API-Schlüssel angelegt. */
  agent?: boolean;
}

export interface InboxDoc { id: string; title: string; editKey: string; ownerKey: string | null; at: number; kind?: string }

const HOUR = 3600_000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_TOTAL = 30;
/** Codes aus „Teilen“: großzügiger als die 2FA (Tippfehler), aber gedeckelt. */
const MAX_CODE_FAILS_PER_IP = 10;
const MAX_CODE_FAILS_TOTAL = 100;
/** Anlegen ohne API-Schlüssel: pro IP und insgesamt in 24 Stunden. */
export const AGENT_PER_IP = 20;
/** Höchstlänge für Dokumente von Agenten ohne API-Schlüssel. */
export const MAX_AGENT_CHARS = 200_000;
const AGENT_TOTAL = 300;

export class Registry extends DurableObject<Env> {
  sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS docs (
        id TEXT PRIMARY KEY, title TEXT, snippet TEXT,
        created INTEGER, updated INTEGER, size INTEGER, images INTEGER, pinned INTEGER
      );
      CREATE INDEX IF NOT EXISTS docs_updated ON docs(updated);
      CREATE TABLE IF NOT EXISTS fails (ip TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS used_codes (counter INTEGER PRIMARY KEY, expires INTEGER);
      CREATE TABLE IF NOT EXISTS memo_import (id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_creates (ip TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, title TEXT, edit_key TEXT, owner_key TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS share_codes (code TEXT PRIMARY KEY, doc TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS share_codes_doc ON share_codes(doc);
      CREATE TABLE IF NOT EXISTS code_fails (ip TEXT, at INTEGER);
    `);
    // Spalte kam später dazu (Papierkorb, Agenten, Inbox-Art, Code-Bindung).
    try { this.sql.exec('ALTER TABLE docs ADD COLUMN trashed INTEGER NOT NULL DEFAULT 0'); } catch { /* gibt es schon */ }
    try { this.sql.exec('ALTER TABLE docs ADD COLUMN agent INTEGER NOT NULL DEFAULT 0'); } catch { /* gibt es schon */ }
    try { this.sql.exec("ALTER TABLE inbox ADD COLUMN kind TEXT NOT NULL DEFAULT ''"); } catch { /* gibt es schon */ }
    try { this.sql.exec("ALTER TABLE share_codes ADD COLUMN key_hash TEXT NOT NULL DEFAULT ''"); } catch { /* gibt es schon */ }
  }

  upsert(d: DocSummary) {
    this.sql.exec(
      `INSERT INTO docs (id, title, snippet, created, updated, size, images, pinned, trashed, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, snippet = excluded.snippet, updated = excluded.updated,
         size = excluded.size, images = excluded.images, pinned = excluded.pinned, trashed = excluded.trashed, agent = excluded.agent`,
      d.id, d.title, d.snippet, d.created, d.updated, d.size, d.images, d.pinned ? 1 : 0, d.trashed || 0, d.agent ? 1 : 0,
    );
  }

  remove(id: string) {
    this.sql.exec('DELETE FROM docs WHERE id = ?', id);
    this.sql.exec('DELETE FROM share_codes WHERE doc = ?', id);
  }

  clearShareCodes(doc: string) {
    this.sql.exec('DELETE FROM share_codes WHERE doc = ?', doc);
  }

  list(query = '', limit = 200): { docs: DocSummary[]; total: number; bytes: number } {
    const q = `%${query.toLowerCase()}%`;
    const rows = this.sql.exec(
      `SELECT * FROM docs WHERE ? = '%%' OR lower(id) LIKE ? OR lower(title) LIKE ? OR lower(snippet) LIKE ?
       ORDER BY updated DESC LIMIT ?`,
      q, q, q, q, limit,
    ).toArray();
    const agg = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) + COALESCE(SUM(images), 0) AS b FROM docs').one();
    return {
      docs: rows.map(r => ({
        id: r.id as string, title: r.title as string, snippet: r.snippet as string,
        created: r.created as number, updated: r.updated as number,
        size: r.size as number, images: r.images as number, pinned: !!r.pinned,
        trashed: (r.trashed as number) || 0, agent: !!r.agent,
      })),
      total: agg.n as number,
      bytes: agg.b as number,
    };
  }

  // ── 2FA-Schutz ────────────────────────────────────────────────────────────

  /** Darf diese IP gerade einen Code probieren? */
  unlockAllowed(ip: string): boolean {
    const since = Date.now() - HOUR;
    this.sql.exec('DELETE FROM fails WHERE at < ?', since);
    const mine = this.sql.exec('SELECT COUNT(*) AS n FROM fails WHERE ip = ?', ip).one().n as number;
    const all = this.sql.exec('SELECT COUNT(*) AS n FROM fails').one().n as number;
    return mine < MAX_FAILS_PER_IP && all < MAX_FAILS_TOTAL;
  }

  recordFail(ip: string) {
    this.sql.exec('INSERT INTO fails (ip, at) VALUES (?, ?)', ip, Date.now());
  }

  /** Markiert ein Zeitfenster als verbraucht. false, wenn es schon benutzt wurde. */
  useCode(counter: number): boolean {
    this.sql.exec('DELETE FROM used_codes WHERE expires < ?', Date.now());
    const hit = this.sql.exec('SELECT 1 FROM used_codes WHERE counter = ?', counter).toArray();
    if (hit.length) return false;
    this.sql.exec('INSERT INTO used_codes (counter, expires) VALUES (?, ?)', counter, Date.now() + 3 * 60_000);
    return true;
  }

  // ── Codes aus „Teilen“ ────────────────────────────────────────────────────

  /**
   * Code fürs Dokument: der noch gültige (verlängert) oder ein neuer, den
   * gerade kein anderes Dokument hat. So bekommen alle, die gleichzeitig
   * teilen, denselben, und jeder Code führt zu genau einem Dokument.
   */
  shareCode(doc: string, validFor: number, keyHash = ''): { code: string; expires: number } {
    const now = Date.now();
    this.sql.exec('DELETE FROM share_codes WHERE expires < ?', now);
    const expires = now + validFor;
    const own = this.sql.exec('SELECT code, key_hash FROM share_codes WHERE doc = ?', doc).toArray()[0];
    if (own && (!keyHash || !own.key_hash || own.key_hash === keyHash)) {
      this.sql.exec("UPDATE share_codes SET expires = ?, key_hash = CASE WHEN ? <> '' THEN ? ELSE key_hash END WHERE code = ?", expires, keyHash, keyHash, own.code);
      return { code: own.code as string, expires };
    }
    if (own) this.sql.exec('DELETE FROM share_codes WHERE doc = ?', doc);
    let code = randomDigits(6);
    while (this.sql.exec('SELECT 1 FROM share_codes WHERE code = ?', code).toArray().length) code = randomDigits(6);
    this.sql.exec('INSERT INTO share_codes (code, doc, expires, key_hash) VALUES (?, ?, ?, ?)', code, doc, expires, keyHash);
    return { code, expires };
  }

  /** Dokument zu einem gültigen Code (samt Schlüssel-Hash), sonst null. */
  lookupShareCode(code: string): { doc: string; keyHash: string } | null {
    if (!/^\d{6}$/.test(code)) return null;
    const row = this.sql.exec('SELECT doc, key_hash FROM share_codes WHERE code = ? AND expires > ?', code, Date.now()).toArray()[0];
    return row ? { doc: row.doc as string, keyHash: (row.key_hash as string) || '' } : null;
  }

  /** Darf diese IP gerade einen Code aus „Teilen“ probieren? */
  codeAllowed(ip: string): boolean {
    this.sql.exec('DELETE FROM code_fails WHERE at < ?', Date.now() - HOUR);
    const mine = this.sql.exec('SELECT COUNT(*) AS n FROM code_fails WHERE ip = ?', ip).one().n as number;
    const all = this.sql.exec('SELECT COUNT(*) AS n FROM code_fails').one().n as number;
    return mine < MAX_CODE_FAILS_PER_IP && all < MAX_CODE_FAILS_TOTAL;
  }

  recordCodeFail(ip: string) {
    this.sql.exec('INSERT INTO code_fails (ip, at) VALUES (?, ?)', ip, Date.now());
  }

  // ── Agenten ohne API-Schlüssel ────────────────────────────────────────────

  /** Bucht ein Dokument aus dem Tageskontingent. false, wenn es aufgebraucht ist. */
  agentCreate(ip: string): boolean {
    this.sql.exec('DELETE FROM agent_creates WHERE at < ?', Date.now() - 24 * HOUR);
    const mine = this.sql.exec('SELECT COUNT(*) AS n FROM agent_creates WHERE ip = ?', ip).one().n as number;
    const all = this.sql.exec('SELECT COUNT(*) AS n FROM agent_creates').one().n as number;
    if (mine >= AGENT_PER_IP || all >= AGENT_TOTAL) return false;
    this.sql.exec('INSERT INTO agent_creates (ip, at) VALUES (?, ?)', ip, Date.now());
    return true;
  }

  // ── Eingang fürs Admin-Konto ────────────────────────────────────────────

  sendToAdmin(d: InboxDoc) {
    const kind = d.kind && d.kind !== 'md' ? d.kind : '';
    this.sql.exec('INSERT OR REPLACE INTO inbox (id, title, edit_key, owner_key, at, kind) VALUES (?, ?, ?, ?, ?, ?)', d.id, d.title, d.editKey, d.ownerKey, d.at, kind);
  }

  /** Alles aus dem Eingang (und leeren). */
  takeInbox(): InboxDoc[] {
    const rows = this.sql.exec('SELECT * FROM inbox ORDER BY at').toArray();
    this.sql.exec('DELETE FROM inbox');
    return rows.map(r => ({
      id: r.id as string, title: r.title as string, editKey: r.edit_key as string,
      ownerKey: (r.owner_key as string) || null, at: r.at as number, kind: (r.kind as string) || '',
    }));
  }

  // ── Memos-Umzug ───────────────────────────────────────────────────────────

  queueMemos(items: { id: string; text: string; created: number }[]): number {
    for (const m of items) {
      this.sql.exec('INSERT INTO memo_import (id, text, created) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text, created = excluded.created', m.id, m.text, m.created);
    }
    return this.sql.exec('SELECT COUNT(*) AS n FROM memo_import').one().n as number;
  }

  /** Vorbereitete Memos; erst nach dem Übernehmen mit doneMemos() wegräumen. */
  pendingMemos(): { id: string; text: string; created: number }[] {
    return this.sql.exec('SELECT * FROM memo_import ORDER BY created').toArray()
      .map(r => ({ id: r.id as string, text: r.text as string, created: r.created as number }));
  }

  doneMemos(ids: string[]) {
    for (const id of ids) this.sql.exec('DELETE FROM memo_import WHERE id = ?', id);
  }
}
