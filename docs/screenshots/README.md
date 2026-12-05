# Bildschirmfotos / Screenshots / Ekran görüntüleri

Sechs Aufnahmen werden in den README-Dateien eingebunden. Dateinamen bitte genau so
verwenden, sonst bleiben die Bilder leer.

| Datei | Was drauf sein soll |
| --- | --- |
| `01-uebersicht.png` | Reiter **Übersicht** — ausgefülltes Profil, mehrere Wochen, sichtbarer Fortschrittsbalken und ein paar offene Wochen |
| `02-wochenliste.png` | Reiter **Wochen** — die Liste selbst, mit Suchfeld, Filtern und Status-Kennzeichen in mehreren Farben |
| `03-wochenbericht.png` | Ein geöffneter **Wochenbericht** in der täglichen Erfassung, mit gefüllten Tageszeilen und Textbausteinen |
| `04-einstellungen.png` | Reiter **Einstellungen** im **dunklen Design** — Sprache, Erfassungsart, PDF-Layout und Speicherort |
| `05-pdf-klassisch.png` | Erste Seite des **PDFs im klassischen Layout** |
| `06-pdf-modern.png` | **Dieselbe Woche im modernen Layout** — so lassen sich beide vergleichen |

## Aufnehmen

Die Bilder entstehen aus den Prüfskripten, mit erfundenen Daten: `Mustermann, Max`,
`Beispiel GmbH`, Speicherort unter `C:\Users\Beispiel`. Echte Namen, Firmen oder Pfade
gehören nicht in ein öffentliches Repository.

```powershell
npm run build
node scripts/ui-shot.mjs bilder-hell
$env:SHOT_THEME='dark'; node scripts/ui-shot.mjs bilder-dunkel
node scripts/pdf-check.mjs bilder-pdf
```

| Datei | Quelle |
| --- | --- |
| `01-uebersicht.png` | `bilder-hell/bersicht.png` |
| `02-wochenliste.png` | `bilder-hell/wochen.png` |
| `03-wochenbericht.png` | `bilder-hell/bericht.png` |
| `04-einstellungen.png` | `bilder-dunkel/einstellungen-dunkel.png` |
| `05-pdf-klassisch.png` | `bilder-pdf/classic-daily.png` |
| `06-pdf-modern.png` | `bilder-pdf/modern-daily.png` |

Die Ordner `bilder-*` danach wieder löschen, sie gehören nicht ins Repository.
