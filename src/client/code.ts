// Code eingeben (/code): Ein Code aus „Teilen“ öffnet das Dokument dazu,
// gleich mit Bearbeitungsrecht. Zum Vorlesen gedacht: „md.veerka.mp/code,
// dann 482913“. ?c=<code> füllt das Feld vor und schickt es gleich ab.

import { $, el, menu, codeForm, openWithCode, goToUnlocked } from './ui';
import { toolMenu } from './nav';

export function start() {
  document.body.dataset.mode = 'home';
  const brand = el('button', { type: 'button', class: 'brand', title: 'Menü', 'aria-haspopup': 'dialog' }, 'md');
  brand.addEventListener('click', () => menu('left', toolMenu('home')));
  document.body.prepend(el('header', { id: 'bar' }, el('div', { class: 'bar-left' }, brand)));

  const form = codeForm(async code => {
    const r = await openWithCode(code);
    if (!r.ok) return r.error;
    goToUnlocked(r);
    return null;
  }, 'Öffnen');
  $('#app')!.append(el('div', { class: 'code-page' }, el('h1', {}, 'Code eingeben'), form));

  const given = new URLSearchParams(location.search).get('c')?.replace(/\D/g, '');
  if (given?.length === 6) {
    const input = form.querySelector<HTMLInputElement>('input')!;
    input.value = given;
    form.requestSubmit();
  }
}
