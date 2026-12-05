/**
 * Erzeugt Beispiel-PDFs aus erfundenen Daten — für die Sichtprüfung des Layouts,
 * ohne die App von Hand durchzuklicken.
 *
 *   node scripts/pdf-check.mjs [Zielordner]
 *
 * Bündelt electron/pdf.ts mit esbuild und lässt Electron das Ergebnis rendern.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import electron from 'electron'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(process.argv[2] ?? join(root, 'release', 'pdf-check'))
const workDir = join(root, 'node_modules', '.pdf-check')

mkdirSync(outDir, { recursive: true })
mkdirSync(workDir, { recursive: true })

const harness = `
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { buildReportHtml, footerTemplate, renderPdfToFile } from '${JSON.stringify(join(root, 'electron', 'pdf.ts')).slice(1, -1).replace(/\\\\/g, '/')}'

const OUT = ${JSON.stringify(outDir)}

const profile = {
  fullName: 'Mustermann, Max',
  occupation: 'Fachinformatiker/in für Anwendungsentwicklung',
  company: 'Beispiel GmbH',
  trainer: 'Sabine Schmidt',
  department: 'Softwareentwicklung',
  startDate: '2025-09-01',
  durationYears: 3,
}

const days = [
  { date: '2026-03-16', kind: 'company', text: 'Einführung in das Ticketsystem. Zwei Fehlerberichte nachgestellt und dokumentiert.', hours: 8 },
  { date: '2026-03-17', kind: 'company', text: 'Formular zur Kundenerfassung in React umgesetzt, Validierung ergänzt.', hours: 8 },
  { date: '2026-03-18', kind: 'school', text: 'Lernfeld 3: relationale Datenmodelle, Normalformen bis 3NF.', hours: 8 },
  { date: '2026-03-19', kind: 'company', text: 'Code-Review mit dem Team. Änderungen aus dem Review eingearbeitet.', hours: 7.5 },
  { date: '2026-03-20', kind: 'sick', text: '', hours: 0 },
]

const daily = {
  id: '2026-KW12', isoYear: 2026, isoWeek: 12,
  startDate: '2026-03-16', endDate: '2026-03-22', trainingYear: 1, mode: 'daily',
  company: '', school: '', instruction: '',
  days, notes: '', status: 'draft', createdAt: '', updatedAt: '',
}

const weekly = {
  ...daily,
  id: '2026-KW13', isoWeek: 13, startDate: '2026-03-23', endDate: '2026-03-29',
  mode: 'weekly',
  // Wochenerfassung: Stunden je Tag, aber keine Tagestexte.
  days: days.map((d, i) => ({
    ...d,
    text: '',
    date: '2026-03-' + String(23 + i).padStart(2, '0'),
  })),
  company: 'Die Kundenverwaltung um eine Suchfunktion erweitert.\\nDie Ergebnisse werden serverseitig gefiltert und seitenweise geladen.',
  school: 'Lernfeld 3: Datenbanken, Normalisierung und Fremdschlüssel.',
  instruction: 'Unterweisung Arbeitssicherheit am Bildschirmarbeitsplatz.',
}

// Von Wochen- auf Tageserfassung umgestellt: der Wochentext muss erhalten bleiben.
const switched = {
  ...daily,
  id: '2026-KW15', isoWeek: 15, startDate: '2026-04-06', endDate: '2026-04-12',
  mode: 'daily',
  days: days.map((d, i) => ({ ...d, date: '2026-04-0' + (6 + i) })),
  company: 'Zuvor als Wochentext erfasst: Die Kundenverwaltung um eine Suchfunktion erweitert.',
  school: 'Lernfeld 3: Datenbanken.',
}

// Türkische Sonderzeichen prüfen — sie scheitern bei PDF-Bibliotheken ohne
// eingebettete Schrift, mit Chromium jedoch nicht.
const turkish = {
  ...daily,
  id: '2026-KW14', isoWeek: 14, startDate: '2026-03-30', endDate: '2026-04-05',
  // Datumswerte an die Woche anpassen, sonst passt der Zeitraum nicht zu den Zeilen.
  days: days.map((d, i) => ({
    ...d,
    date: '2026-03-' + String(30 + i),
    text: d.text ? 'Müşteri kayıt formunu React ile yazdım, doğrulama ekledim. ÇĞİÖŞÜ çğıöşü' : '',
  })),
}

// Grenzfälle: sehr viel Text, sieben Tage, ein Profil ohne Angaben.
const LANG = 'Ein Satz, der die Seite fuellen soll und zeigt, was bei zu viel Text passiert. '
const longWeekly = {
  ...weekly,
  id: '2026-KW16', isoWeek: 16, startDate: '2026-04-13', endDate: '2026-04-19',
  company: LANG.repeat(60),
  school: LANG.repeat(12),
  instruction: '',
}
const sevenDays = {
  ...daily,
  id: '2026-KW17', isoWeek: 17, startDate: '2026-04-20', endDate: '2026-04-26',
  days: Array.from({ length: 7 }, (_, i) => ({
    date: '2026-04-' + String(20 + i),
    kind: i === 6 ? 'off' : 'company',
    text: i === 6 ? '' : LANG.repeat(i === 2 ? 5 : 1),
    hours: i === 6 ? 0 : 8,
  })),
}
const emptyProfile = { fullName: '', occupation: '', company: '', trainer: '', department: '', startDate: '', durationYears: 3 }

// Ohne diesen Handler beendet Electron sich, sobald das erste Renderfenster
// geschlossen wird — dann entstuende nur ein einziges PDF.
app.on('window-all-closed', () => {})

// Zusaetzlich ein PNG je Fall, damit man das Layout ohne PDF-Betrachter sieht.
async function snapshot(html, target) {
  const tmp = join(tmpdir(), 'bh-shot-' + randomUUID() + '.html')
  writeFileSync(tmp, html, 'utf-8')
  // Eine ganze A4-Seite samt Rand, ohne Scrollleiste: so sieht das Bild wie die
  // erste Seite des PDFs aus und taugt auch fuer die README.
  // Ein verstecktes Fenster darf nicht hoeher als der Bildschirm sein, daher
  // wird die Seite auf 70 % verkleinert statt das Fenster zu vergroessern.
  const ZOOM = 0.7
  const width = Math.round(794 * ZOOM)
  const height = Math.round(1123 * ZOOM)
  const win = new BrowserWindow({ show: false, width, height, useContentSize: true,
    webPreferences: { javascript: false, sandbox: true, zoomFactor: ZOOM } })
  try {
    await win.loadFile(tmp)
    await win.webContents.insertCSS(
      'html{background:#fff}body{padding:14mm 15mm 15mm}::-webkit-scrollbar{display:none}',
    )
    const image = await win.webContents.capturePage({ x: 0, y: 0, width, height })
    writeFileSync(target, image.toPNG())
  } finally {
    win.destroy()
  }
}

app.whenReady().then(async () => {
  const cases = [
    ['classic-daily', [daily], 'classic', 'de'],
    ['classic-weekly', [weekly], 'classic', 'de'],
    ['modern-daily', [daily], 'modern', 'de'],
    ['modern-weekly', [weekly], 'modern', 'de'],
    ['classic-turkish', [turkish], 'classic', 'tr'],
    ['modern-multi', [daily, weekly], 'modern', 'en'],
    ['classic-switched', [switched], 'classic', 'de'],
    ['modern-switched', [switched], 'modern', 'de'],
    ['classic-long', [longWeekly], 'classic', 'de'],
    ['modern-long', [longWeekly], 'modern', 'de'],
    ['classic-seven', [sevenDays], 'classic', 'de'],
    ['modern-seven', [sevenDays], 'modern', 'de'],
    ['classic-noprofile', [weekly], 'classic', 'de', emptyProfile],
  ]

  const log = []
  for (const [name, entries, layout, lang, who] of cases) {
    try {
      const html = buildReportHtml(entries, who ?? profile, layout, lang)
      await renderPdfToFile(html, join(OUT, name + '.pdf'), footerTemplate(who ?? profile, lang))
      await snapshot(html, join(OUT, name + '.png'))
      log.push('OK   ' + name)
    } catch (error) {
      log.push('FEHLER ' + name + ': ' + (error && error.message ? error.message : String(error)))
    }
  }
  writeFileSync(join(OUT, 'report.txt'), log.join('\\n'), 'utf-8')
  app.quit()
})
`

const harnessPath = join(workDir, 'harness.ts')
writeFileSync(harnessPath, harness, 'utf-8')

const bundlePath = join(workDir, 'harness.cjs')
await build({
  entryPoints: [harnessPath],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
})

const child = spawn(electron, [bundlePath], { stdio: 'inherit' })
child.on('exit', (code) => {
  console.log(code === 0 ? `\nFertig — PDFs liegen in ${outDir}` : `\nAbgebrochen (Code ${code})`)
  process.exit(code ?? 1)
})
