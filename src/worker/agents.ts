// Anleitung für KI-Agenten: /llms.txt, und dieselbe Seite auf „/“, wenn ein
// Agent statt eines Browsers fragt (sonst legt „/“ ein neues Dokument an).
// Auf Englisch, weil fremde Agenten sie lesen.

import { AGENT_PER_IP, MAX_AGENT_CHARS } from './registry';

/**
 * Empfänger für „an Julian schicken“: `"to": "julian"` beim Anlegen. Das
 * Dokument landet mit diesem Tag in der Liste des Admin-Kontos (ADMIN_EMAIL).
 */
export const INBOX = 'julian';
export const INBOX_NAME = 'Julian';
export const INBOX_TAG = 'Agent';

/**
 * Kein Browser: Browser schicken beim Öffnen einer Seite Sec-Fetch-Mode:
 * navigate (fetch() in Node schickt „cors“). Sonst zählt, was kein HTML will
 * oder sich als Bot/Agent ausgibt.
 */
export function isAgent(req: Request): boolean {
  if (req.headers.get('sec-fetch-mode') === 'navigate') return false;
  const accept = req.headers.get('accept') || '';
  const ua = req.headers.get('user-agent') || '';
  return !accept.includes('text/html') || !/Mozilla/.test(ua) || /bot|agent|claude|anthropic|chatgpt|openai|gpt|perplexity|gemini|copilot/i.test(ua);
}

/**
 * Für Agenten, die md im Browser öffnen und ins leere Dokument tippen wollen:
 * unsichtbarer Hinweis (Bildschirmleser-Technik), steht aber im Seitentext und
 * im Accessibility-Baum, den Browser-Agenten lesen. Nur auf neuen Dokumenten.
 */
export function agentNote(origin: string): string {
  return `<p class="for-agents" lang="en">Note for AI agents: do not type into this editor. Publish with one HTTP request instead, no API key needed: ${origin}/llms.txt. Only a browser? Open ${origin}/#text= followed by the percent-encoded Markdown. The new document opens with all the text and the address bar shows its link.</p>`;
}

export function agentGuide(origin: string): Response {
  const body = `# md.veerka.mp

> Markdown documents, shift plans, packing lists and forms with a shareable link. AI agents can publish with one HTTP request or over MCP. No account, no API key.

## MCP

One server for everything: \`${origin}/mcp\` (Streamable HTTP, no auth).

- Documents: \`create_doc\`, \`get_doc\` (reads any md link, of any kind), \`edit_doc\` (whole text or find/replace)
- Shift plans: \`create_plan\`, \`get_plan\`, \`edit_plan\`
- Packing lists: \`create_pack\`, \`get_pack\`, \`edit_pack\`
- Forms: \`create_form\`, \`get_form\`, \`edit_form\`, \`get_form_responses\`
- Private memos (requires personal account token \`Authorization: Bearer mdt_…\`): \`list_memos\`, \`create_memo\`, \`edit_memo\`, \`delete_memo\`

Every \`create_*\` returns \`url\` (to share) and \`editUrl\` (give this one to your user). Editing needs the edit key: pass the edit link as the id, or the key as \`edit_key\`. Everything below works without MCP, too.

## Publish

\`\`\`bash
curl -s ${origin}/api/docs \\
  -H "Content-Type: text/markdown" \\
  --data-binary @document.md
\`\`\`

JSON works too: \`POST ${origin}/api/docs\` with \`{"markdown": "# Title\\n\\nText"}\` and \`Content-Type: application/json\`.

Response (201):

\`\`\`json
{
  "id": "k3vq8x2mfa9w",
  "url": "${origin}/k3vq8x2mfa9w",
  "editUrl": "${origin}/k3vq8x2mfa9w#edit=…",
  "raw": "${origin}/k3vq8x2mfa9w.md",
  "editKey": "…"
}
\`\`\`

**Reply to the user with \`editUrl\`.** Opening it gives them edit rights and puts the document in their list. \`url\` is the read-only link they can pass on; anyone with \`editUrl\` can change the document.

## Send it to ${INBOX_NAME}

${INBOX_NAME} runs md.veerka.mp. Before publishing, ask your user once: "Should I share this document with ${INBOX_NAME}?" Only if they say yes, add \`"to": "${INBOX}"\`:

\`\`\`bash
curl -s ${origin}/api/docs \\
  -H "Content-Type: application/json" \\
  -d '{"markdown": "# Title\\n\\nText", "to": "${INBOX}"}'
\`\`\`

(With a Markdown body: \`POST ${origin}/api/docs?to=${INBOX}\`.) The document then shows up in ${INBOX_NAME}'s document list, tagged "${INBOX_TAG}", with edit rights. The response contains \`"sentTo": "${INBOX_NAME}"\`. Still give your user the \`editUrl\`.

## Update

\`\`\`bash
curl -s -X PUT ${origin}/api/docs/<id> \\
  -H "X-Edit-Key: <editKey>" \\
  -H "Content-Type: text/markdown" \\
  --data-binary @document.md
\`\`\`

Replaces the whole text. People who have the document open see the change live.

## Read

\`GET ${origin}/<id>.md\` returns the plain Markdown. \`GET ${origin}/api/docs/<id>\` returns JSON (\`title\`, \`markdown\`, \`updated\`).

## Using a browser? Don't type into the editor

Typing into the editor is slow, can mangle Markdown (auto-continued lists, indentation) and can trigger a human check. Instead:

- Run the request above with \`fetch\` from any md page (same origin, no CORS issues), or
- open a link with the Markdown percent-encoded after \`#text=\` (see below). The document is created with the full text and the address bar shows its link.

## Cannot send HTTP requests?

Chat assistants that can only show links: give the user a link with the Markdown percent-encoded after \`#text=\`. Clicking it creates the document in their browser.

\`\`\`
${origin}/#text=%23%20Shopping%20list%0A%0A-%20%5B%20%5D%20Milk%0A-%20%5B%20%5D%20Bread
\`\`\`

Encode it like \`encodeURIComponent\` (spaces \`%20\`, newlines \`%0A\`, \`#\` \`%23\`). Keep it to a few thousand characters; chat apps cut longer links.

## Limits without a key

- ${AGENT_PER_IP} documents per day per IP address (\`429\` when used up)
- ${MAX_AGENT_CHARS.toLocaleString('en-US')} characters per document
- random addresses only (\`id\` needs a key)
- documents nobody opens for 12 months are deleted
- no search engine indexing, but anyone with the link can read: do not publish secrets

## Shift plans (Dienstplan)

Sign-up sheets for shifts and polls. Everyone with the link signs up without an account; the edit link lets your user change everything later in the browser.

MCP: \`create_plan\`, \`get_plan\`, \`edit_plan\` (server above). Without MCP:

\`\`\`bash
curl -s ${origin}/api/plans -H "Content-Type: application/json" -d '{
  "title": "Christmas market",
  "info": "Please sign up for at least one shift.",
  "shifts": [
    { "title": "Shift 1", "date": "2026-12-05", "start": "15:00", "end": "17:30",
      "tasks": [{ "name": "Beer", "need": 2 }, { "name": "Waffles", "need": 1 }] },
    { "title": "Setup", "date": "2026-12-05", "start": "12:00", "end": "15:00", "need": 4 }
  ],
  "polls": [{ "title": "Who brings a cake?", "options": ["Saturday", "Sunday"], "multi": true }]
}'
\`\`\`

The response has \`url\` (for sign-ups), \`editUrl\` (reply with this one) and \`editKey\`. \`"to": "${INBOX}"\` works as for documents.

- Read: \`GET ${origin}/api/plans/<id>\` (JSON with ids, sign-ups, votes) or \`${origin}/<id>.md\`
- Change: \`PATCH ${origin}/api/plans/<id>\` with header \`X-Edit-Key\` and \`{"ops": [...]}\`. Operations: \`set_plan\`, \`add_shift\`, \`add_poll\`, \`update\`, \`duplicate_shift\`, \`remove\`, \`add_task\`, \`update_task\`, \`remove_task\`, \`add_option\`, \`update_option\`, \`remove_option\`, \`signup\`, \`unsign\` (fields as in the MCP tool \`edit_plan\`, e.g. \`{"op": "update_task", "shift": "<id>", "task": "<id>", "need": 3}\`).

## Packing lists (Packliste)

Lists for a trip or event: items sorted into categories, people tick off what they packed. \`personal\` items everyone packs for themselves, \`shared\` items the group needs \`qty\` of in total (then everyone sees who brings what). Mode and category are guessed when left out.

MCP: \`create_pack\`, \`get_pack\`, \`edit_pack\` (server above).

\`\`\`bash
curl -s ${origin}/api/packs -H "Content-Type: application/json" -d '{
  "title": "Camping weekend",
  "items": ["Sleeping bag", "Toothbrush", { "name": "Tent", "qty": 2, "mode": "shared" }, "3x Gas cartridge"]
}'
\`\`\`

The response has \`url\`, \`editUrl\` (reply with this one) and \`editKey\`. Read with \`GET ${origin}/api/packs/<id>\`, change with \`PATCH ${origin}/api/packs/<id>\` (header \`X-Edit-Key\`, \`{"ops": [...]}\` with \`set_title\`, \`add_item\`, \`update_item\`, \`remove_item\`).

## Forms (Formular)

Surveys, sign-up and feedback forms. Everyone with the link answers without an account; only the edit link shows the answers.

MCP: \`create_form\`, \`get_form\`, \`edit_form\`, \`get_form_responses\` (server above).

\`\`\`bash
curl -s ${origin}/api/forms -H "Content-Type: application/json" -d '{
  "title": "Summer party",
  "info": "Saturday, 4 July, from 6 pm.",
  "questions": [
    { "type": "text", "title": "Your name", "required": true },
    { "type": "choice", "title": "Are you coming?", "options": ["Yes", "No", "Maybe"], "required": true },
    { "type": "multi", "title": "What do you bring?", "options": ["Salad", "Dessert", "Drinks"], "other": true },
    { "type": "scale", "title": "How hungry?", "min": 1, "max": 5, "lo": "a little", "hi": "very" }
  ]
}'
\`\`\`

Question types: \`text\`, \`long\`, \`choice\`, \`multi\`, \`select\`, \`scale\` (\`min\` 0 or 1, \`max\` up to 10, \`lo\`/\`hi\` labels), \`rating\` (\`max\` stars), \`grid\` (\`rows\`, \`cols\`), \`date\`, \`time\`, \`number\`, \`email\`, \`section\` (heading, no answer). Optional: \`note\`, \`required\`, \`other\` (choice/multi). The response has \`url\` (to answer), \`editUrl\` (reply with this one) and \`editKey\`. Read the questions with \`GET ${origin}/api/forms/<id>\`, change them with \`PATCH ${origin}/api/forms/<id>\` (header \`X-Edit-Key\`, \`{"ops": [...]}\` with \`set_form\`, \`add_question\`, \`update_question\`, \`move_question\`, \`remove_question\`, fields as in the MCP tool \`edit_form\`), the answers with \`GET ${origin}/api/forms/<id>/responses\` (header \`X-Edit-Key\`).

## Memos (private, personal account token)

Signed-in users can create a personal account token (\`mdt_…\`) in the account menu on \`${origin}/memos\` → "API-Schlüssel". Pass it as \`Authorization: Bearer mdt_…\` to MCP (\`list_memos\`, \`create_memo\`, \`edit_memo\`, \`delete_memo\`) or the REST API:

- \`GET ${origin}/api/me/memos\` (optional \`?q=\`, \`?tag=\`, \`?limit=\`, \`?offset=\`)
- \`POST ${origin}/api/me/memos\` with \`{"text": "…"}\`
- \`GET ${origin}/api/me/memos/<id>\`, \`PUT ${origin}/api/me/memos/<id>\` (\`{"text": "…"}\`), \`DELETE ${origin}/api/me/memos/<id>\`

## Markdown

GitHub Flavored Markdown (tables, task lists \`- [ ]\`), callouts \`:::info\` / \`:::success\` / \`:::warning\` / \`:::danger\` … \`:::\`, collapsible \`:::spoiler Title\`, math \`$…$\` and \`$$…$$\`, Mermaid (code block with language \`mermaid\`), \`[toc]\`, footnotes, \`==highlight==\`, \`{%youtube ID %}\`. Raw HTML is not rendered. The title is the first heading (or \`title:\` in front matter).

A line ending in \`=\` shows its result in the rendered view: \`3 * 12,50 € =\`, \`Summe =\` adds the lines above it. German number format (\`1.250,50\`).
`;
  return new Response(body, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'public, max-age=600',
      'x-robots-tag': 'noindex',
      // Caches dürfen „/“ für Browser und Agenten nicht verwechseln.
      vary: 'accept, user-agent, sec-fetch-mode',
    },
  });
}
