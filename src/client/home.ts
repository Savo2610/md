// Übersicht (/home), zugleich Startseite der App.
//
// Ohne Konto: die zuletzt geöffneten Dokumente, nur in diesem Browser.
// Mit Konto: alle Dokumente des Kontos auf jedem Gerät, mit eigenen Tags
// zum Filtern. So lässt sich md wie ein Notizbuch benutzen.

import { docHref, $, el, recent, ago, toast, store, menu, isAdmin, ask, adminHeaders, ownerHeaders, trashDaysLeft, docTags, recentTitle, kindIcon, ownerKey, type MenuItem, type Recent } from './ui';
import { account, accountItems, avatar } from './account';
import { tagChips, tagDialog } from './tags';
import { toolMenu } from './nav';
import { openAsNew, dropZone } from './importer';

const TAG_FILTER = 'md:tag';
const UNTAGGED = '\u0000ohne';
const TRASH = '\u0000papierkorb';

export function start() {
  document.body.dataset.mode = 'home';
  const app = $('#app')!;

  const right = el('nav', { class: 'bar-right' });
  // „md“ oben links: Einstellungen und Datenschutz, klein wie auf den Dokumentseiten.
  const brand = el('button', { type: 'button', class: 'brand', title: 'Menü', 'aria-haspopup': 'dialog' }, 'md');
  brand.addEventListener('click', () => menu('left', toolMenu('home')));
  dropZone(file => openAsNew(file));
  // Packlisten und Memos: eigene Apps, oben nur der Weg dorthin (neue legt man
  // selten an, und dann dort).
  const apps = el('nav', { class: 'home-apps', 'aria-label': 'Weitere Apps' });
  for (const [label, href] of [['Packlisten', '/pack'], ['Dienstpläne', '/plan'], ['Formulare', '/form'], ['Memos', '/memos']]) apps.append(el('a', { href, class: 'home-app' }, label));
  const bar = el('header', { id: 'bar' },
    el('div', { class: 'bar-left' }, brand),
    el('div', { class: 'bar-right' }, apps, right),
  );
  document.body.prepend(bar);

  const main = el('div', { class: 'home' });
  app.append(main);

  // Neu anlegen: jede Art. Dokument und Board groß, sie stehen in der Liste darunter.
  const create = el('nav', { class: 'home-new-row', 'aria-label': 'Neu' });
  for (const [label, href, main] of [['Dokument', '/', true], ['Board', '/#board', true], ['Packliste', '/pack/new'], ['Dienstplan', '/plan/new'], ['Formular', '/form/new']] as [string, string, boolean?][]) {
    const a = el('a', { href, class: main ? 'home-new main' : 'home-new' }, label);
    a.addEventListener('click', e => {
      if (!navigator.onLine) {
        e.preventDefault();
        toast('Offline: Neues geht nur mit Verbindung. Vorhandenes kannst du weiter bearbeiten.');
      }
    });
    create.append(a);
  }

  // Nach Art filtern (?art=md|board), z. B. „Alle Boards“ aus dem Menü.
  // Packlisten stehen hier nicht: die wechselt man in ihrer eigenen App.
  type Art = '' | 'md' | 'board';
  const ARTS: [Art, string][] = [['', 'Alle'], ['md', 'Dokumente'], ['board', 'Boards']];
  const fromUrl = new URLSearchParams(location.search).get('art');
  let art: Art = ARTS.some(([a]) => a === fromUrl) ? fromUrl as Art : '';
  const artBar = el('nav', { class: 'art-bar', role: 'tablist', 'aria-label': 'Art' });
  const setArt = (a: Art) => {
    art = a;
    const u = new URL(location.href);
    if (a) u.searchParams.set('art', a); else u.searchParams.delete('art');
    history.replaceState(null, '', u);
    render();
  };

  const search = el('input', { type: 'search', class: 'search', placeholder: 'Suchen …', 'aria-label': 'Suchen' }) as HTMLInputElement;
  const tagBar = el('div', { class: 'tag-bar', role: 'toolbar', 'aria-label': 'Nach Tag filtern' });
  const list = el('ul', { class: 'notes' });
  main.append(create, artBar, search, tagBar, list);

  let filter = store.get(TAG_FILTER) || '';
  const setFilter = (t: string) => {
    filter = filter === t ? '' : t;
    if (filter) store.set(TAG_FILTER, filter); else store.del(TAG_FILTER);
    render();
  };

  // ── Kopfleiste: Anmelden bzw. Konto ───────────────────────────────────────

  function renderBar() {
    right.replaceChildren();
    const u = account.user;
    if (u) {
      const b = el('button', { type: 'button', class: 't avatar-btn', title: u.email || u.name, 'aria-label': 'Konto' }, avatar(u));
      b.addEventListener('click', () => {
        const items: MenuItem[] = [...accountItems()];
        if (isAdmin()) items.push(['Verwaltung (alle Dokumente)', () => (location.href = '/admin')]);
        items.push(['Konto löschen', async () => {
          if (await ask('Konto löschen?', 'Deine Dokumentliste, Tags und Memos verschwinden. Die Dokumente selbst bleiben unter ihren Adressen erhalten.', 'Konto löschen')) account.deleteAccount();
        }, 'danger']);
        menu('right', items);
      });
      right.append(b);
    } else if (account.enabled) {
      const b = el('button', { type: 'button', class: 't', title: 'Mit Google anmelden' }, 'Anmelden');
      b.addEventListener('click', () => account.login('/home'));
      right.append(b);
    }
  }

  // ── Liste ─────────────────────────────────────────────────────────────────

  function render() {
    // Abgelaufenes aus dem Papierkorb ist auf dem Server schon weg.
    for (const r of recent.list()) if (r.trashed && !trashDaysLeft(r.trashed)) recent.remove(r.id);
    const everything = recent.list().filter(r => (r.kind !== 'pack' && r.kind !== 'plan' && r.kind !== 'form') || r.trashed);
    const all = everything.filter(r => !r.trashed);
    const trashed = everything.filter(r => r.trashed);
    const tags = account.user ? account.allTags() : [];
    if (filter === TRASH ? !trashed.length : filter && filter !== UNTAGGED && !tags.includes(filter)) filter = '';

    tagBar.replaceChildren();
    tagBar.hidden = !tags.length && !trashed.length;
    const chip = (label: string, value: string) => {
      const b = el('button', { type: 'button', class: `tag${filter === value ? ' on' : ''}`, 'aria-pressed': String(filter === value) }, label);
      b.addEventListener('click', () => setFilter(value));
      tagBar.append(b);
    };
    for (const t of tags) chip(t, t);
    if (tags.length && all.some(r => !docTags(r).length)) chip('ohne Tag', UNTAGGED);
    if (trashed.length) chip('Papierkorb', TRASH);
    const inTrash = filter === TRASH;

    const q = search.value.trim().toLowerCase();
    const matches = (r: Recent) => !q
      || recentTitle(r).toLowerCase().includes(q)
      || r.id.includes(q)
      || docTags(r).some(t => t.toLowerCase().includes(q));
    const inFilter = (r: Recent) => !filter || (filter === UNTAGGED ? !docTags(r).length : docTags(r).some(t => t.toLowerCase() === filter.toLowerCase()));
    // Art: nur anbieten, wenn es mehr als eine gibt.
    const kinds = new Set(all.map(r => r.kind || 'md'));
    artBar.replaceChildren();
    artBar.hidden = kinds.size < 2 && !art;
    for (const [a, label] of ARTS) {
      if (a && !kinds.has(a) && art !== a) continue;
      const b = el('button', { type: 'button', role: 'tab', class: 'art', 'aria-selected': String(art === a) }, label);
      b.addEventListener('click', () => setArt(a));
      artBar.append(b);
    }
    const inArt = (r: Recent) => !art || (r.kind || 'md') === art;
    const items = inTrash ? trashed.filter(matches) : all.filter(r => matches(r) && inFilter(r) && inArt(r));
    search.hidden = all.length < 6;

    list.replaceChildren();
    if (!items.length) {
      list.append(el('li', { class: 'notes-empty' }, q || filter ? 'Nichts gefunden.' : art === 'board' ? 'Noch keine Boards.' : 'Noch keine Dokumente.'));
    }
    for (const r of items) {
      if (inTrash) { list.append(trashRow(r)); continue; }
      const actions = el('div', { class: 'note-actions' });
      if (account.user) {
        const tag = el('button', { type: 'button', class: 'note-btn', title: 'Tags', 'aria-label': 'Tags bearbeiten' }, '#');
        tag.addEventListener('click', e => {
          e.preventDefault();
          tagDialog(r.id, r.title, r.tags || [], () => render());
        });
        actions.append(tag);
      }
      const remove = el('button', { type: 'button', class: 'note-btn note-remove', title: 'Aus der Liste entfernen', 'aria-label': 'Aus der Liste entfernen' }, '×');
      remove.addEventListener('click', e => {
        e.preventDefault();
        recent.remove(r.id);
        render();
      });
      actions.append(remove);
      // Löschen (in den Papierkorb) darf, wer es angelegt hat; × vergisst nur den Eintrag.
      if (ownerKey(r.id) || isAdmin()) {
        const trash = el('button', { type: 'button', class: 'note-btn note-trash', title: 'In den Papierkorb', 'aria-label': 'In den Papierkorb' }, trashIcon());
        trash.addEventListener('click', async e => {
          e.preventDefault();
          trash.disabled = true;
          const res = await fetch(`/api/docs/${encodeURIComponent(r.id)}/trash`, { method: 'POST', headers: { ...ownerHeaders(r.id), ...adminHeaders() } });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { trash.disabled = false; toast(data.error || 'Löschen fehlgeschlagen.'); return; }
          recent.markTrashed(r.id, data.trashed);
          toast(`„${recentTitle(r)}“ liegt 30 Tage im Papierkorb.`);
          render();
        });
        actions.append(trash);
      }

      const meta = el('span', { class: 'note-meta' }, `${ago(r.at)}${r.own ? ' · bearbeitbar' : ''}`);
      const chips = tagChips(docTags(r), setFilter);
      if (chips) meta.append(chips);
      list.append(el('li', {},
        el('a', { href: docHref(r.id, r.kind), class: 'note' },
          noteTitle(r),
          meta,
        ),
        actions,
      ));
    }

  }

  function trashIcon(): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'trash-icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M2.5 4h11 M6 4V2.5h4V4 M4 4l.7 9.5h6.6L12 4 M6.7 6.5v4.5 M9.3 6.5v4.5');
    svg.append(path);
    return svg;
  }

  /** Titel mit kleinem Zeichen für die Art; ohne Namen die Adresse, etwas leiser. */
  function noteTitle(r: Recent): HTMLElement {
    const named = recentTitle(r) !== r.id || r.title === r.id;
    return el('span', { class: `note-title${named ? '' : ' unnamed'}` }, kindIcon(r.kind), recentTitle(r));
  }

  /** Eintrag im Papierkorb: Wiederherstellen oder endgültig löschen. */
  function trashRow(r: Recent): HTMLElement {
    const days = trashDaysLeft(r.trashed!);
    const headers = { ...ownerHeaders(r.id), ...adminHeaders() };
    const restore = el('button', { type: 'button', class: 'note-btn note-text' }, 'Wiederherstellen');
    restore.addEventListener('click', async e => {
      e.preventDefault();
      const res = await fetch(`/api/docs/${encodeURIComponent(r.id)}/restore`, { method: 'POST', headers });
      if (!res.ok && res.status !== 404) { toast((await res.json().catch(() => ({}))).error || 'Ging nicht.'); return; }
      recent.markTrashed(r.id, 0);
      render();
    });
    const purge = el('button', { type: 'button', class: 'note-btn note-remove', title: 'Endgültig löschen', 'aria-label': 'Endgültig löschen' }, '×');
    purge.addEventListener('click', async e => {
      e.preventDefault();
      if (!(await ask('Endgültig löschen?', `„${recentTitle(r)}“ und alle Bilder darin verschwinden sofort. Das lässt sich nicht rückgängig machen.`, 'Endgültig löschen'))) return;
      const res = await fetch(`/api/docs/${encodeURIComponent(r.id)}`, { method: 'DELETE', headers });
      if (!res.ok && res.status !== 404) { toast((await res.json().catch(() => ({}))).error || 'Löschen fehlgeschlagen.'); return; }
      recent.remove(r.id);
      store.del(`md:key:${r.id}`);
      store.del(`md:owner:${r.id}`);
      render();
    });
    return el('li', { class: 'trashed' },
      el('a', { href: `/${encodeURIComponent(r.id)}`, class: 'note' },
        noteTitle(r),
        el('span', { class: 'note-meta' }, days === 1 ? 'wird morgen endgültig gelöscht' : `noch ${days} Tage`),
      ),
      el('div', { class: 'note-actions' }, restore, purge),
    );
  }

  search.addEventListener('input', render);
  addEventListener('pageshow', () => {
    render();
    account.sync().then(changed => changed && render());
  });
  renderBar();
  render();
  account.sync(true).then(changed => changed && render());
}
