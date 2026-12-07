// „Mit KI erstellen“ / „Mit KI bearbeiten“: ein Prompt zum Kopieren für den
// eigenen KI-Assistenten. Er legt per MCP bzw. HTTP-API ein Dokument, eine
// Packliste, einen Dienstplan oder ein Formular an, oder ändert einen bestehenden. Zum
// Bearbeiten steht der Bearbeitungs-Link drin (nur wer ihn selbst hat).

import { el, dialog } from './ui';

export type AiKind = 'md' | 'pack' | 'plan' | 'form';
export interface AiEdit { id: string; key: string; empty?: boolean }

export function aiPrompt(kind: AiKind, edit?: AiEdit) {
  const origin = location.origin;
  const live = location.hostname === 'md.veerka.mp';
  // Ein MCP-Server für alles (früher je Art plan.veerka.mp/mcp bzw. forms.veerka.mp/mcp).
  const mcp = `${origin}/mcp`;
  const guide = `${origin}/llms.txt`;
  const id = edit ? encodeURIComponent(edit.id) : '';
  const link = !edit ? '' : kind === 'plan'
    ? `${live ? `https://plan.veerka.mp/${id}` : `${origin}/plan/${id}`}#edit=${edit.key}`
    : kind === 'form'
      ? `${live ? `https://forms.veerka.mp/${id}` : `${origin}/form/${id}`}#edit=${edit.key}`
      : `${origin}${kind === 'pack' ? '/pack' : ''}/${id}#edit=${edit.key}`;
  const tail = edit?.empty ? 'Lege an' : 'Ändere';
  let text: string;
  if (kind === 'form') {
    text = edit
      ? `${edit.empty ? 'Baue' : 'Ändere'} für mich dieses Formular auf md.veerka.mp:
${link}

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung). Lies es mit get_form, ändere es mit edit_form (der Link oben enthält den Schlüssel). Die Antworten liest du mit get_form_responses.
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Forms“ (GET und PATCH ${origin}/api/forms/${id}, Schlüssel im Header X-Edit-Key: ${edit.key}).

Wähle zu jeder Frage den passenden Typ (Auswahl, Skala, Sterne, Raster, Text …) und markiere nur wirklich nötige Fragen als Pflicht. ${edit.empty ? '' : 'Lass bestehende Fragen stehen, wenn ich nichts anderes sage. Antworten behalten die Beschriftung, die eine Option beim Absenden hatte: Benenne Optionen mit Antworten nur um, wenn ich das will. '}Sag mir danach kurz, was du geändert hast.

${edit.empty ? 'Das Formular' : 'Ändere'}: `
      : `Lege für mich ein Formular auf md.veerka.mp an (ausfüllen ohne Anmeldung, die Antworten sehe nur ich).

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung), Werkzeug create_form.
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Forms“ (POST ${origin}/api/forms).

Wähle zu jeder Frage den passenden Typ (Auswahl, Skala, Sterne, Text …) und markiere nur wirklich nötige Fragen als Pflicht. Gib mir danach den Bearbeiten-Link (editUrl, dort sehe ich auch die Antworten) und den Link zum Ausfüllen (url).

Das Formular: `;
  } else if (kind === 'md') {
    text = edit
      ? `Ändere für mich dieses Dokument auf md.veerka.mp:
${link}

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung). Lies es mit get_doc, ändere es mit edit_doc (der Link oben enthält den Schlüssel; kleine Änderungen als edits mit find/replace).
- Ohne MCP: Lies den Text unter ${origin}/${id}.md und ersetze ihn mit PUT ${origin}/api/docs/${id} (Header X-Edit-Key: ${edit.key}, Content-Type: text/markdown, der ganze neue Text). Anleitung: ${guide}

Lass alles stehen, was ich nicht ändern will. Sag mir danach kurz, was du geändert hast.

${edit.empty ? 'Schreib' : tail}: `
      : `Erstelle für mich ein Dokument auf md.veerka.mp (Markdown, ohne Anmeldung).

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung), Werkzeug create_doc.
- Ohne MCP: Anleitung unter ${guide}, kurz: POST ${origin}/api/docs mit dem Markdown.

Gib mir danach den Link editUrl.

Das Dokument: `;
  } else if (kind === 'pack') {
    text = edit
      ? `Ändere für mich diese Packliste auf md.veerka.mp:
${link}

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung). Lies die Liste mit get_pack, ändere sie mit edit_pack (der Link oben enthält den Schlüssel).
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Packing lists“ (GET und PATCH ${origin}/api/packs/${id}, Schlüssel im Header X-Edit-Key: ${edit.key}).

Lass bestehende Artikel stehen, wenn ich nichts anderes sage. Sag mir danach kurz, was du geändert hast.

${tail}: `
      : `Lege für mich eine Packliste auf md.veerka.mp an.

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung), Werkzeug create_pack.
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Packing lists“ (POST ${origin}/api/packs).

Gib mir danach den Link editUrl.

Die Liste: `;
  } else {
    text = edit
      ? `Ändere für mich diesen Dienstplan auf md.veerka.mp:
${link}

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung). Lies den Plan mit get_plan, ändere ihn mit edit_plan (der Link oben enthält den Schlüssel).
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Shift plans“ (GET und PATCH ${origin}/api/plans/${id}, Schlüssel im Header X-Edit-Key: ${edit.key}).

Lass bestehende Eintragungen stehen, wenn ich nichts anderes sage. Sag mir danach kurz, was du geändert hast.

${tail}: `
      : `Lege für mich einen Dienstplan auf md.veerka.mp an.

- Mit MCP: Server ${mcp} (Streamable HTTP, ohne Anmeldung), Werkzeug create_plan.
- Ohne MCP: Anleitung unter ${guide}, Abschnitt „Shift plans“ (POST ${origin}/api/plans).

Gib mir danach den Planungs-Link (editUrl) und den Link zum Eintragen (url).

Der Plan: `;
  }
  const area = el('textarea', { class: 'ai-text', rows: '12', spellcheck: 'false', 'aria-label': 'Prompt' }) as HTMLTextAreaElement;
  area.value = text;
  const copy = el('button', { type: 'button', class: 't boxed' }, 'Prompt kopieren');
  const body = el('div', { class: 'ai-prompt' }, area, el('div', { class: 'ai-foot' }, copy));
  dialog(edit && !edit.empty ? 'Mit KI bearbeiten' : 'Mit KI erstellen', body);
  copy.addEventListener('click', async () => {
    const ok = await navigator.clipboard.writeText(area.value).then(() => true, () => false);
    if (!ok) { area.select(); return; }
    copy.textContent = 'Kopiert';
    setTimeout(() => (copy.textContent = 'Prompt kopieren'), 1500);
  });
  setTimeout(() => { area.focus(); area.setSelectionRange(area.value.length, area.value.length); }, 30);
}
