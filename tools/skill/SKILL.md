---
name: md-docs
description: Markdown-Dokumente auf md.veerka.mp anlegen, lesen und aktualisieren. Verwenden, wenn Julian sagt "leg dazu ein Doc an", "stell das auf md", "teil das als Link", oder einen Link zu md.veerka.mp schickt, der gelesen werden soll.
---

# md.veerka.mp

Markdown-Dokumente ohne Login. Jedes Dokument hat eine Adresse `https://md.veerka.mp/<id>`.

**Nur für fertige Ergebnisse.** Planung, Varianten und Rückfragen laufen im Chat. Ein Dokument wird erst angelegt bzw. aktualisiert, wenn Julian darum bittet oder ein Ergebnis abgeschlossen ist. Nicht nach jedem Zwischenschritt hochladen.

## Lesen

Ein Link auf md.veerka.mp lässt sich direkt als Markdown abrufen, ohne Schlüssel:

```bash
curl -s https://md.veerka.mp/<id>.md
```

## Anlegen

Der API-Schlüssel liegt in `~/.config/md/api-key`. Wie alle Dokumente verschwinden sie nach 12 Monaten ohne Aufruf, außer Julian setzt sie in md.veerka.mp/admin auf „Behalten“.

**Jedes neue Dokument bekommt eine sprechende Adresse**, z. B. `md.veerka.mp/fuellstandsmessung-zisterne`. Die `id` immer mitschicken:

```bash
curl -s "https://md.veerka.mp/api/docs?id=fuellstandsmessung-zisterne" \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: text/markdown" \
  --data-binary @datei.md
```

So entsteht die `id`:

- Thema des Dokuments in 2–4 Wörtern, in der Sprache des Dokuments, das Wichtigste zuerst: `fuellstandsmessung-zisterne`, `umzug-checkliste`, `api-auth-konzept`.
- Erlaubt sind nur Kleinbuchstaben, Ziffern, `-` und `_`. Umlaute umschreiben (`ä`→`ae`, `ö`→`oe`, `ü`→`ue`, `ß`→`ss`), Leerzeichen und Satzzeichen durch `-` ersetzen, höchstens ca. 50 Zeichen.
- Antwortet die API mit **409**, ist die Adresse vergeben: Niemals per PUT überschreiben, sondern einen unterscheidenden Zusatz anhängen (z. B. `-2026`, `-v2` oder ein präziseres Wort) und neu anlegen.
- Sprechende Adressen sind erratbar. Bei sensiblen Inhalten (Zugangsdaten, Gesundheit, Finanzen, Adressen) trotzdem sprechend benennen, aber ein kurzes Zufallsstück anhängen, z. B. `steuer-2026-k7q3`, und Julian kurz darauf hinweisen.

Antwort: `{"id", "url", "editUrl", "raw"}`. Julian bekommt `url` zum Teilen. `editUrl` nur nennen, wenn er bearbeiten will, denn wer den Link hat, kann ändern.

## Aktualisieren

```bash
curl -s -X PUT https://md.veerka.mp/api/docs/<id> \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: text/markdown" \
  --data-binary @datei.md
```

Ersetzt den ganzen Inhalt. Wer das Dokument gerade offen hat, sieht die Änderung sofort.

## Bilder

Bilder (Screenshots, Fotos) gehören zum Dokument hochgeladen, nicht als base64 in den Text. Das Dokument muss schon existieren (erst anlegen, dann Bilder, dann per PUT verlinken):

```bash
curl -s -X POST https://md.veerka.mp/api/docs/<id>/images \
  -H "Authorization: Bearer $(cat ~/.config/md/api-key)" \
  -H "Content-Type: image/jpeg" \
  --data-binary @bild.jpg
```

Antwort: `{"url": "/i/<id>/<name>.jpg"}`. Im Markdown mit voller Adresse verlinken, dann zeigt auch eine lokale Kopie die Bilder: `![Beschreibung](https://md.veerka.mp/i/<id>/<name>.jpg)`. Typen: jpeg, png, webp, gif. Vorher auf sinnvolle Größe zuschneiden bzw. verkleinern (der Server rechnet nicht um, das macht nur der Browser-Editor). Die Bilder hängen am Dokument und werden mit ihm gelöscht.

## Was das Markdown kann

Wie HackMD: GitHub-Markdown (Tabellen, Aufgaben `- [ ]`), Hinweisboxen `:::info` / `:::success` / `:::warning` / `:::danger`, aufklappbar `:::spoiler Titel`, Formeln `$…$` und `$$…$$`, Mermaid-Diagramme (```` ```mermaid ````), `[toc]`, Fußnoten, `==markiert==`, `{%youtube ID %}`. Rohes HTML wird nicht gerendert. Der Titel kommt aus der ersten Überschrift oder `title:` im Front Matter.
