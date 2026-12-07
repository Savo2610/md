// Menü hinter „md“: überall gleich aufgebaut, aber passend zum Werkzeug.
//
//   1. Was man hier tun kann (Neues Dokument, Alle Dokumente …)
//   2. Zuletzt geöffnet – drei von derselben Art (nicht bei Packlisten: die
//      stehen alle als Reiter oben)
//   3. Alle Bereiche als kleines Raster, der aktuelle markiert. Neu angelegt
//      wird dort bzw. oben, nicht von außen.
//   4. Leise Fußzeile: Konto, dann Code eingeben, Einstellungen, Datenschutz
//
// Die Übersicht (/home) filtert über ?art=md|board nach Art; Packlisten stehen dort nicht.

import { aiPrompt } from './ai';
import { el, recent, ago, docTags, docHref, toast, recentTitle, codeDialog, type MenuItem, type Recent } from './ui';
import { accountLine } from './account';
import { fineRow } from './settings';
import { openAsNew } from './importer';

export type Tool = 'md' | 'board' | 'pack' | 'plan' | 'form' | 'memos' | 'home';

const kindOf = (r: Recent): 'md' | 'board' | 'pack' | 'plan' | 'form' => r.kind || 'md';

/** Neue Seite nur mit Verbindung (Spam-Schutz und Anlegen gehen über den Server). */
function go(href: string, needsNet = false) {
  if (needsNet && !navigator.onLine) { toast('Offline: Neues geht nur mit Verbindung.'); return; }
  location.href = href;
}

export const NEW: Record<'md' | 'board' | 'pack' | 'plan' | 'form', [string, () => void]> = {
  md: ['Neues Dokument', () => go('/', true)],
  board: ['Neues Board', () => go('/#board', true)],
  pack: ['Neue Packliste', () => go('/pack/new', true)],
  plan: ['Neuer Dienstplan', () => go('/plan/new', true)],
  form: ['Neues Formular', () => go('/form/new', true)],
};

const TOOLS: [Tool, string, string][] = [
  ['md', 'Dokumente', '/home?art=md'],
  ['board', 'Boards', '/home?art=board'],
  ['pack', 'Packlisten', '/pack'],
  ['plan', 'Dienstpläne', '/plan'],
  ['form', 'Formulare', '/form'],
  ['memos', 'Memos', '/memos'],
];

/** Alle Bereiche als Raster (3 × 2), der aktuelle markiert. */
function toolGrid(here: Tool): HTMLElement {
  const grid = el('nav', { class: 'menu-tools', 'aria-label': 'Bereiche' });
  for (const [t, label, href] of TOOLS) {
    const a = el('a', { href, ...(t === here ? { 'aria-current': 'page', class: 'here' } : {}) }, label);
    grid.append(a);
  }
  return grid;
}

function recentRow(r: Recent): HTMLElement {
  const tags = docTags(r);
  return el('a', { href: docHref(r.id, r.kind), class: 'recent' },
    el('span', { class: 'recent-title' }, recentTitle(r)),
    el('span', { class: 'recent-meta' }, `${ago(r.at)}${r.own ? ' · bearbeitbar' : ''}${tags.length ? ' · ' + tags.join(', ') : ''}`),
  );
}

/** Einträge fürs „md“-Menü. `current`: das gerade offene Dokument (nicht in der Liste). */
export function toolMenu(here: Tool, current = ''): MenuItem[] {
  const items: MenuItem[] = [];

  // Reihenfolge: Neu, Alle, dann Datei öffnen bzw. Mit KI erstellen (legt etwas Neues an;
  // „Mit KI bearbeiten“ fürs offene Dokument steht im ⋯-Menü).
  if (here === 'md') items.push(NEW.md, ['Alle Dokumente', () => go('/home?art=md')], ['Datei öffnen …', () => openAsNew()], ['Mit KI erstellen', () => aiPrompt('md')]);
  else if (here === 'board') items.push(NEW.board, ['Alle Boards', () => go('/home?art=board')]);
  else if (here === 'pack') items.push(NEW.pack, ['Mit KI erstellen', () => aiPrompt('pack')]);
  else if (here === 'plan') items.push(NEW.plan, ['Alle Dienstpläne', () => go('/plan')], ['Mit KI erstellen', () => aiPrompt('plan')]);
  else if (here === 'form') items.push(NEW.form, ['Alle Formulare', () => go('/form')], ['Mit KI erstellen', () => aiPrompt('form')]);
  else if (here === 'home') items.push(NEW.md, NEW.board, ['Datei öffnen …', () => openAsNew()]);

  if (here === 'md' || here === 'board' || here === 'plan' || here === 'form') {
    const same = recent.list().filter(r => kindOf(r) === here && r.id !== current && !r.trashed).slice(0, 3);
    if (same.length) {
      items.push(el('div', { class: 'menu-label' }, 'Zuletzt geöffnet'));
      for (const r of same) items.push(recentRow(r));
    }
  }

  items.push(toolGrid(here));
  // Auf /home steht das Konto oben rechts.
  const acc = here === 'home' ? null : accountLine();
  if (acc) items.push(acc);
  // Code aus „Teilen“: öffnet das Dokument dazu, egal von wo (auch über md…/code).
  items.push(fineRow([['Code eingeben', codeDialog]]));
  return items;
}
