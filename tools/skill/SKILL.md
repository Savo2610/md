---
name: md-docs
description: Markdown-Dokumente auf md.veerka.mp anlegen, lesen und aktualisieren (auch Dienstpläne, Packlisten, Formulare). Verwenden, wenn Julian sagt "leg dazu ein Doc an", "stell das auf md", "teil das als Link", oder einen Link zu md.veerka.mp, plan.veerka.mp oder forms.veerka.mp schickt, der gelesen werden soll.
---

# md.veerka.mp

Markdown-Dokumente ohne Login. Jedes Dokument hat eine Adresse `https://md.veerka.mp/<id>`.

Alles läuft über den MCP-Server **`md`** (`https://md.veerka.mp/mcp`, Werkzeuge `mcp__md__…`). Die Verbindung trägt Julians API-Schlüssel: eigene Adressen sind erlaubt, es gibt kein Tageslimit, und Bearbeiten klappt ohne Bearbeitungsschlüssel. Fehlen die Werkzeuge in der Sitzung, siehe „Ohne MCP“ unten.

**Nur für fertige Ergebnisse.** Planung, Varianten und Rückfragen laufen im Chat. Ein Dokument wird erst angelegt bzw. aktualisiert, wenn Julian darum bittet oder ein Ergebnis abgeschlossen ist. Nicht nach jedem Zwischenschritt hochladen.

## Lesen

`get_doc` mit dem Link oder der ID. Liest alles auf md, egal welcher Art (`kind`: md, board, pack, plan, form), auch Links über plan.veerka.mp oder forms.veerka.mp und Bearbeiten-Links mit `#edit=`.

## Anlegen

`create_doc` mit `markdown` (das ganze Dokument) und `id`. Wie alle Dokumente verschwinden sie nach 12 Monaten ohne Aufruf, außer Julian setzt sie in md.veerka.mp/admin auf „Behalten“.

**Jedes neue Dokument bekommt eine sprechende Adresse**, z. B. `md.veerka.mp/fuellstandsmessung-zisterne`. Die `id` immer mitschicken. So entsteht sie:

- Thema des Dokuments in 2–4 Wörtern, in der Sprache des Dokuments, das Wichtigste zuerst: `fuellstandsmessung-zisterne`, `umzug-checkliste`, `api-auth-konzept`.
- Erlaubt sind nur Kleinbuchstaben, Ziffern, `-` und `_`. Umlaute umschreiben (`ä`→`ae`, `ö`→`oe`, `ü`→`ue`, `ß`→`ss`), Leerzeichen und Satzzeichen durch `-` ersetzen, höchstens ca. 50 Zeichen.
- Kommt „This id is taken.“ zurück, ist die Adresse vergeben: Niemals das bestehende Dokument überschreiben, sondern einen unterscheidenden Zusatz anhängen (z. B. `-2026`, `-v2` oder ein präziseres Wort) und neu anlegen.
- Sprechende Adressen sind erratbar. Bei sensiblen Inhalten (Zugangsdaten, Gesundheit, Finanzen, Adressen) trotzdem sprechend benennen, aber ein kurzes Zufallsstück anhängen, z. B. `steuer-2026-k7q3`, und Julian kurz darauf hinweisen.

Die Antwort enthält `url`, `editUrl` und `editKey`. Julian bekommt `url` zum Teilen. `editUrl` nur nennen, wenn er bearbeiten will, denn wer den Link hat, kann ändern.

## Aktualisieren

`edit_doc` mit `doc` (Link oder ID), ein Bearbeitungsschlüssel ist nicht nötig. Wer das Dokument gerade offen hat, sieht die Änderung sofort.

- **Kleine Änderungen** als `edits`, der Reihe nach, ganz oder gar nicht:
  - `{"find": "genauer Text", "replace": "neuer Text"}`: `find` muss genau einmal vorkommen, also genug Umgebung mitnehmen.
  - `{"append": "Text"}`: hängt einen neuen Absatz ans Ende.
  - Das ist der Normalfall: Was andere gleichzeitig an anderen Stellen ändern, bleibt erhalten.
- **Ganz neu schreiben** mit `markdown` (ersetzt alles). Nur, wenn sich der Großteil ändert.
- Vorher mit `get_doc` den aktuellen Stand lesen, wenn er nicht frisch im Kontext ist.

## Bilder

Bilder (Screenshots, Fotos) gehören zum Dokument hochgeladen, nicht als base64 in den Text. Dafür gibt es kein MCP-Werkzeug. Das Dokument muss schon existieren (erst anlegen, dann Bilder hochladen, dann per `edit_doc` verlinken):

```bash
curl -s -X POST https://md.veerka.mp/api/docs/<id>/images \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: image/jpeg" \
  --data-binary @bild.jpg
```

Antwort: `{"url": "/i/<id>/<name>.jpg"}`. Im Markdown mit voller Adresse verlinken, dann zeigt auch eine lokale Kopie die Bilder: `![Beschreibung](https://md.veerka.mp/i/<id>/<name>.jpg)`. Typen: jpeg, png, webp, gif. Vorher auf sinnvolle Größe zuschneiden bzw. verkleinern (der Server rechnet nicht um, das macht nur der Browser-Editor). Die Bilder hängen am Dokument und werden mit ihm gelöscht.

## Dienstpläne, Packlisten, Formulare

Derselbe Server, dasselbe Muster: `create_plan` / `get_plan` / `edit_plan`, `create_pack` / `get_pack` / `edit_pack`, `create_form` / `get_form` / `edit_form` und `get_form_responses`. Die Felder und Operationen stehen in den Werkzeugbeschreibungen. Auch hier eine sprechende `id` mitschicken. Julian bekommt den `editUrl` (Planen bzw. Bearbeiten) und den `url` (zum Eintragen bzw. Ausfüllen).

## Was das Markdown kann

Wie HackMD: GitHub-Markdown (Tabellen, Aufgaben `- [ ]`), Hinweisboxen `:::info` / `:::success` / `:::warning` / `:::danger`, aufklappbar `:::spoiler Titel`, Formeln `$…$` und `$$…$$`, Mermaid-Diagramme (```` ```mermaid ````), `[toc]`, Fußnoten, `==markiert==`, `{%youtube ID %}`. Rohes HTML wird nicht gerendert. Der Titel kommt aus der ersten Überschrift oder `title:` im Front Matter. Endet eine Zeile auf `=`, steht in der Ansicht das Ergebnis dahinter (`3 * 12,50 € =`, `Summe =`).

## Ohne MCP

Nur falls die `md`-Werkzeuge in der Sitzung fehlen (Einrichtung: `claude mcp add --transport http --scope user md https://md.veerka.mp/mcp --header "Authorization: Bearer $(cat ~/.config/md/api-key)"`). Bis dahin die REST-API:

```bash
# Lesen
curl -s https://md.veerka.mp/<id>.md
# Anlegen
curl -s "https://md.veerka.mp/api/docs?id=<id>" \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: text/markdown" --data-binary @datei.md
# Ganz ersetzen
curl -s -X PUT https://md.veerka.mp/api/docs/<id> \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: text/markdown" --data-binary @datei.md
```
