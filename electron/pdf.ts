import { BrowserWindow } from 'electron'
import { rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DayEntry, Language, PdfLayout, Profile, WeekEntry } from '../shared/types'
import { PDF_LABELS, PDF_LOCALE, type PdfLabels } from '../shared/pdfLabels'
import { formatDateRange, fromISODate, startOfISOWeek } from '../shared/dates'

/**
 * Das PDF entsteht, indem eine unsichtbare Fenster-Instanz das Berichts-HTML
 * rendert und Chromium es direkt als PDF ausgibt. Vorteil gegenüber einer
 * PDF-Bibliothek: volle Unicode-Unterstützung (ä/ö/ü/ß und ş/ğ/ı) ohne
 * eingebettete Schriftdateien, und das Layout ist ganz normales CSS.
 *
 * Jede Woche beginnt auf einer eigenen A4-Seite — wie beim gedruckten Vordruck.
 * Die Kopfangaben folgen dem Muster der Kammern (BBiG § 13 Satz 2 Nr. 7,
 * Empfehlung Nr. 156 des BIBB-Hauptausschusses): Name, Ausbildungsberuf,
 * Ausbildungsjahr, Ausbildungsabteilung, Ausbildungswoche vom … bis …, die
 * drei Abschnitte, Stunden und die Unterschriften beider Seiten.
 */

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Zeilenumbrüche des Nutzers erhalten, alles andere neutralisieren. */
function text(value: string): string {
  return esc(value).replace(/\r?\n/g, '<br>')
}

function hoursText(value: number, locale: string): string {
  if (!value) return ''
  return value.toLocaleString(locale, { maximumFractionDigits: 2 })
}

/** Die Erfassungsart steht an der Woche selbst. */
function isDaily(e: WeekEntry): boolean {
  return e.mode === 'daily'
}

/** Die Stunden stehen ausschliesslich bei den Tagen. */
function dayHours(e: WeekEntry): number {
  return (e.days ?? []).reduce((sum, d) => sum + (d.hours || 0), 0)
}

function isAbsent(kind: string): boolean {
  return kind !== 'company' && kind !== 'school'
}

function formatDate(iso: string, locale: string): string {
  if (!iso) return ''
  return fromISODate(iso).toLocaleDateString(locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

const WEEK_MS = 7 * 86_400_000

/**
 * Laufende Nummer des Nachweises: die wievielte Ausbildungswoche das ist.
 * Ohne Ausbildungsbeginn — oder für Wochen davor — bleibt das Feld leer und
 * lässt sich von Hand eintragen.
 */
function reportNumber(e: WeekEntry, p: Profile): number | null {
  if (!p.startDate || !e.startDate) return null
  const first = startOfISOWeek(fromISODate(p.startDate))
  const monday = startOfISOWeek(fromISODate(e.startDate))
  const n = Math.round((monday.getTime() - first.getTime()) / WEEK_MS) + 1
  return n >= 1 ? n : null
}

function weekLabel(e: WeekEntry): string {
  return `${String(e.isoWeek).padStart(2, '0')} / ${e.isoYear}`
}

/** „vom 16.03.2026 bis 22.03.2026“ — die Wortwahl des Vordrucks. */
function periodText(e: WeekEntry, L: PdfLabels, locale: string): string {
  return [L.weekFrom, formatDate(e.startDate, locale), L.until, formatDate(e.endDate, locale)]
    .filter(Boolean)
    .join(' ')
}

/** Die drei Textabschnitte des Wochenvordrucks, in der Reihenfolge des Musters. */
function weeklyBlocks(e: WeekEntry, L: PdfLabels) {
  return [
    { heading: L.blockCompany, value: e.company, weight: 3 },
    { heading: L.blockUnits, value: e.instruction, weight: 1 },
    { heading: L.blockSchool, value: e.school, weight: 1.4 },
  ]
}

/** Wochentexte aus einer früheren Wochenerfassung, die im Tagesblatt mitgedruckt werden. */
function carriedOver(e: WeekEntry, L: PdfLabels) {
  return weeklyBlocks(e, L).filter((s) => s.value.trim().length > 0)
}

/*
 * Seitenaufbau, für beide Layouts gleich: Jedes Blatt ist mindestens so hoch
 * wie die bedruckbare Fläche einer A4-Seite und ein senkrechter Flex-Stapel.
 * Der Inhalt wächst in den freien Raum, die Unterschriften stehen dadurch
 * immer unten — wie auf dem Papiervordruck. Reicht eine Seite nicht, läuft
 * das Blatt auf die nächste weiter, statt Text abzuschneiden; der
 * Tabellenkopf wiederholt sich dort.
 */

/** Seitenränder oben/unten in mm. */
const MARGIN_TOP = 14
const MARGIN_BOTTOM = 15

/** Bedruckbare Höhe, mit etwas Luft gegen Rundung — sonst entstünden Leerseiten. */
const PAGE_MM = 297 - MARGIN_TOP - MARGIN_BOTTOM - 3

/** Grobe Höhe von Kopf, Kopfangaben, Bestätigung und Unterschriften. */
const CLASSIC_FRAME_MM = 90
const MODERN_FRAME_MM = 84

/** Kopf einer Tabelle bzw. eines Abschnitts. */
const HEAD_MM = 8

/** Ein mitgedruckter Wochentext im Tagesblatt braucht mindestens so viel Platz. */
const EXTRA_MM = 30

/** Wie eng ein Layout setzt: Zeichen je Zeile in der Textspalte und Zeilenhöhe. */
interface TextMetrics {
  charsPerLine: number
  lineMm: number
  paddingMm: number
}

const CLASSIC_TEXT: TextMetrics = { charsPerLine: 58, lineMm: 5.0, paddingMm: 4.5 }
const MODERN_TEXT: TextMetrics = { charsPerLine: 70, lineMm: 4.7, paddingMm: 5 }

/** Grob geschätzte Höhe, die der Text eines Tages braucht. */
function naturalRowMm(value: string, m: TextMetrics): number {
  const lines = value
    .split(/\r?\n/)
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / m.charsPerLine)), 0)
  // Die Tageszelle selbst hat zwei Zeilen: Wochentag und Datum.
  return Math.max(2, lines) * m.lineMm + m.paddingMm
}

/**
 * Höhen der Tageszeilen. Feste, gleich hohe Zeilen sahen ordentlich aus,
 * aber ein einziger langer Tag schob dann die Unterschriften allein auf eine
 * zweite Seite. Jetzt bekommt jede Zeile mindestens, was ihr Text braucht,
 * und der Rest der Seite wird gleichmäßig auf die kürzeren verteilt —
 * höchstens bis zu einer vernünftigen Obergrenze.
 */
function dayRowHeights(days: DayEntry[], extras: number, frameMm: number, m: TextMetrics): number[] {
  const natural = days.map((d) => Math.max(13, naturalRowMm(d.text, m)))
  const available = PAGE_MM - frameMm - 2 * HEAD_MM - extras * EXTRA_MM
  const used = (h: number) => natural.reduce((sum, n) => sum + Math.max(n, h), 0)
  if (used(13) >= available) return natural

  // Die größte gemeinsame Mindesthöhe suchen, die noch auf die Seite passt.
  let low = 13
  let high = 34
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2
    if (used(mid) <= available) low = mid
    else high = mid
  }
  return natural.map((n) => Math.max(n, low))
}

/** Grob geschätzte Höhe der drei Wochenabschnitte bei voller Seitenbreite. */
function weeklyHeightMm(e: WeekEntry, L: PdfLabels, m: TextMetrics): number {
  const wide = { ...m, charsPerLine: Math.round(m.charsPerLine * 1.75) }
  return weeklyBlocks(e, L).reduce(
    (sum, b) => sum + HEAD_MM + 4 + Math.max(14, naturalRowMm(b.value, wide)),
    0,
  )
}

/**
 * Passt der Inhalt nicht auf eine Seite, fließt der Rumpf als gewöhnlicher
 * Block. Als Flex-Container füllt er zwar die Seite schön aus, Chromium
 * bricht ihn aber nicht sauber um: ein langer Abschnitt sprang dann komplett
 * auf die Folgeseite und ließ die erste leer.
 */
function bodyClass(estimatedMm: number, frameMm: number): string {
  return estimatedMm > PAGE_MM - frameMm ? 'body flow' : 'body'
}

/** Bestätigung und die beiden Unterschriften, die der Nachweis braucht. */
function signatures(L: PdfLabels): string {
  return `
    <div class="foot">
      <p class="confirm">${esc(L.confirm)}</p>
      <div class="sign">
        <div class="line">${esc(L.signTrainee)}</div>
        <div class="line">${esc(L.signTrainer)}</div>
      </div>
    </div>`
}

/* -------------------------------------------------------------- Klassisch -- */

function classicStyles(): string {
  return `
    @page { size: A4; margin: ${MARGIN_TOP}mm 15mm ${MARGIN_BOTTOM}mm; }
    * { box-sizing: border-box; }
    html, body { margin: 0; }
    body {
      font-family: Arial, Helvetica, sans-serif;
      font-size: 10pt;
      color: #1a1a1a;
      line-height: 1.42;
      -webkit-print-color-adjust: exact;
    }
    .sheet {
      display: flex; flex-direction: column;
      min-height: ${PAGE_MM}mm;
      break-after: page;
    }
    .sheet:last-child { break-after: auto; }

    .head { display: flex; justify-content: space-between; align-items: flex-end; gap: 8mm;
            border-bottom: 0.6mm solid #1a1a1a; padding-bottom: 2mm; margin-bottom: 4mm; }
    h1 { font-size: 14pt; margin: 0; letter-spacing: .2px; }
    .head .sub { font-size: 9pt; color: #555; margin-top: 0.6mm; }
    .head .firm { font-size: 8pt; color: #444; text-align: right; max-width: 75mm; line-height: 1.3; }
    .head .firm strong { font-size: 9pt; color: #1a1a1a; }

    table { border-collapse: collapse; table-layout: fixed; width: 100%; }

    .meta { margin-bottom: 5mm; }
    .meta td { border: 0.3mm solid #8a8a8a; padding: 1.4mm 2.2mm; height: 7.5mm;
               vertical-align: middle; overflow-wrap: anywhere; }
    .meta .k { background: #f1f1f1; font-size: 7.5pt; color: #3a3a3a; line-height: 1.2; }
    .meta .v { font-size: 9.5pt; }

    .body { flex: 1 0 auto; display: flex; flex-direction: column; }
    .body.flow { display: block; }

    .sec { display: flex; flex-direction: column; margin-bottom: 3.5mm; }
    .sec:last-child { margin-bottom: 0; }
    .sec-head { background: #e9e9e9; border: 0.3mm solid #8a8a8a; border-bottom: none;
                padding: 1.6mm 2.2mm; font-size: 8pt; font-weight: bold;
                text-transform: uppercase; letter-spacing: .3px; break-after: avoid; }
    .sec-body { flex: 1 0 auto; border: 0.3mm solid #8a8a8a; padding: 2.2mm 2.5mm;
                overflow-wrap: anywhere; }

    .days { margin-bottom: 3.5mm; }
    .days:last-child { margin-bottom: 0; }
    .days th, .days td { border: 0.3mm solid #8a8a8a; padding: 1.8mm 2.2mm;
                         vertical-align: top; text-align: left; overflow-wrap: anywhere; }
    .days thead { display: table-header-group; }
    .days tr { break-inside: avoid; }
    .days th { background: #e9e9e9; font-size: 8pt; font-weight: bold;
               text-transform: uppercase; letter-spacing: .2px; height: ${HEAD_MM}mm;
               vertical-align: middle; white-space: nowrap; }
    .days .c-day { font-weight: bold; font-size: 9pt; }
    .days .c-day .d { display: block; font-weight: normal; font-size: 8pt;
                      color: #555; margin-top: 0.5mm; }
    .days .c-kind { font-size: 9pt; color: #444; }
    .days td.c-h, .days th.c-h { text-align: right; }
    .days .absent td { background: #f7f7f7; }
    .days .total td { background: #f1f1f1; font-weight: bold; height: ${HEAD_MM}mm;
                      vertical-align: middle; }

    .foot { break-inside: avoid; }
    .confirm { font-size: 8pt; color: #333; margin: 6mm 0 0; }
    .sign { display: flex; gap: 16mm; margin-top: 14mm; }
    .sign .line { flex: 1; border-top: 0.3mm solid #1a1a1a; padding-top: 1.4mm;
                  font-size: 8pt; color: #333; }
  `
}

/** Kopfangaben nach dem Muster der Kammern. Leere Felder bleiben zum Ausfüllen frei. */
function metaTable(e: WeekEntry, p: Profile, L: PdfLabels, locale: string): string {
  const total = dayHours(e)
  const no = reportNumber(e, p)
  const row = (k1: string, v1: string, k2: string, v2: string) => `
      <tr>
        <td class="k">${esc(k1)}</td><td class="v">${v1}</td>
        <td class="k">${esc(k2)}</td><td class="v">${v2}</td>
      </tr>`
  return `
    <table class="meta">
      <colgroup><col style="width:43mm"><col><col style="width:29mm"><col style="width:27mm"></colgroup>
      ${row(L.traineeName, esc(p.fullName), L.trainingYear, String(e.trainingYear))}
      ${row(L.occupation, esc(p.occupation), L.calendarWeek, esc(weekLabel(e)))}
      ${row(L.trainingArea, esc(p.department), L.totalHours, total ? esc(hoursText(total, locale)) : '')}
      ${row(L.period, esc(periodText(e, L, locale)), L.reportNo, no ? String(no) : '')}
    </table>`
}

function sheetHead(p: Profile, L: PdfLabels, daily: boolean): string {
  const firm = p.company
    ? `<div class="firm">${esc(L.company)}<br><strong>${esc(p.company)}</strong></div>`
    : ''
  return `
    <div class="head">
      <div>
        <h1>${esc(L.title)}</h1>
        <div class="sub">${esc(daily ? L.subtitleDaily : L.subtitleWeekly)}</div>
      </div>
      ${firm}
    </div>`
}

/** Ein Abschnitt mit Überschrift und Text; `grow` verteilt den freien Platz. */
function section(heading: string, value: string, minMm: number, grow: number): string {
  return `
    <div class="sec" style="flex:${grow} 0 auto">
      <div class="sec-head">${esc(heading)}</div>
      <div class="sec-body" style="min-height:${minMm.toFixed(1)}mm">${text(value)}</div>
    </div>`
}

/**
 * Wochenblatt: immer alle drei Abschnitte des Musters, auch leere — so sieht
 * jedes Blatt gleich aus, und ein leerer Kasten zeigt dem Prüfer, dass in
 * dieser Woche etwa keine Berufsschule war.
 */
function classicWeekly(e: WeekEntry, p: Profile, L: PdfLabels, locale: string): string {
  const cls = bodyClass(weeklyHeightMm(e, L, CLASSIC_TEXT), CLASSIC_FRAME_MM)
  return `
  <section class="sheet">
    ${sheetHead(p, L, false)}
    ${metaTable(e, p, L, locale)}
    <div class="${cls}">
      ${weeklyBlocks(e, L)
        .map((b) => section(b.heading, b.value, b.value.trim() ? 24 : 14, b.weight))
        .join('')}
    </div>
    ${signatures(L)}
  </section>`
}

/** Tagesblatt: eine Zeile je Arbeitstag, Zusatzabschnitte nur wenn gefüllt. */
function classicDaily(e: WeekEntry, p: Profile, L: PdfLabels, locale: string): string {
  const days = e.days ?? []
  const extras = carriedOver(e, L)
  const heights = dayRowHeights(days, extras.length, CLASSIC_FRAME_MM, CLASSIC_TEXT)
  const cls = bodyClass(
    heights.reduce((a, b) => a + b, 0) + 2 * HEAD_MM + extras.length * EXTRA_MM,
    CLASSIC_FRAME_MM,
  )

  const rows = days
    .map((d, i) => {
      const date = fromISODate(d.date)
      return `
        <tr style="height:${heights[i].toFixed(2)}mm"${isAbsent(d.kind) ? ' class="absent"' : ''}>
          <td class="c-day">
            ${esc(date.toLocaleDateString(locale, { weekday: 'long' }))}
            <span class="d">${esc(formatDate(d.date, locale))}</span>
          </td>
          <td class="c-kind">${esc(L.dayKinds[d.kind] ?? '')}</td>
          <td class="c-text">${text(d.text)}</td>
          <td class="c-h">${esc(hoursText(d.hours, locale))}</td>
        </tr>`
    })
    .join('')

  return `
  <section class="sheet">
    ${sheetHead(p, L, true)}
    ${metaTable(e, p, L, locale)}
    <div class="${cls}">
      <table class="days">
        <colgroup><col style="width:30mm"><col style="width:26mm"><col><col style="width:21mm"></colgroup>
        <thead>
          <tr>
            <th class="c-day">${esc(L.day)}</th>
            <th class="c-kind">${esc(L.kind)}</th>
            <th class="c-text">${esc(L.activity)}</th>
            <th class="c-h">${esc(L.hours)}</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
          <tr class="total">
            <td colspan="3">${esc(L.total)}</td>
            <td class="c-h">${esc(hoursText(dayHours(e), locale))}</td>
          </tr>
        </tbody>
      </table>
      ${extras.map((s) => section(s.heading, s.value, EXTRA_MM - HEAD_MM - 4, 0)).join('')}
    </div>
    ${signatures(L)}
  </section>`
}

/* ----------------------------------------------------------------- Modern -- */

/** Ein ruhiges Grün, passend zur App — gedruckt auch in Graustufen gut lesbar. */
const ACCENT = '#0b7a5a'

function modernStyles(): string {
  return `
    @page { size: A4; margin: ${MARGIN_TOP}mm 14mm ${MARGIN_BOTTOM}mm; }
    * { box-sizing: border-box; }
    html, body { margin: 0; }
    body {
      font-family: "Segoe UI", Inter, system-ui, sans-serif;
      font-size: 9.5pt;
      color: #18181b;
      line-height: 1.48;
      -webkit-print-color-adjust: exact;
    }
    .sheet {
      display: flex; flex-direction: column;
      min-height: ${PAGE_MM}mm;
      break-after: page;
    }
    .sheet:last-child { break-after: auto; }
    .head { display: flex; justify-content: space-between; align-items: flex-end; gap: 8mm;
            border-bottom: 2px solid ${ACCENT}; padding-bottom: 3mm; margin-bottom: 4.5mm; }
    h1 { font-size: 15pt; margin: 0; color: #18181b; letter-spacing: -.2px; }
    .sub { font-size: 8.5pt; color: #52525b; margin-top: 1mm; }
    .kw { text-align: right; white-space: nowrap; }
    .kw .big { font-size: 19pt; font-weight: 600; line-height: 1; color: ${ACCENT}; }
    .kw .big small { font-size: 10pt; font-weight: 500; color: #71717a; }
    .kw .small { font-size: 8pt; color: #52525b; margin-top: 1.2mm; }
    .meta { display: grid; grid-template-columns: repeat(4, 1fr); gap: 2.5mm 5mm; margin-bottom: 5mm;
            padding: 3mm 3.5mm; background: #f5f6f6; border-radius: 2.5mm; }
    .meta .k { font-size: 6.8pt; text-transform: uppercase; letter-spacing: .6px; color: #71717a; }
    .meta .v { font-size: 9.5pt; font-weight: 500; overflow-wrap: anywhere; }

    .body { flex: 1 0 auto; display: flex; flex-direction: column; }
    .body.flow { display: block; }
    /* Bewusst kein Flex-Container: den bricht Chromium nicht über Seiten um,
       ein langer Abschnitt sprang sonst komplett auf die nächste Seite. */
    .block { display: block; border: 1px solid #e4e4e7; border-radius: 2.5mm;
             padding: 3mm 3.5mm; margin-bottom: 3mm; }
    .block:last-child { margin-bottom: 0; }
    .block h2 { font-size: 8pt; margin: 0 0 1.5mm; text-transform: uppercase; letter-spacing: .6px;
                color: ${ACCENT}; break-after: avoid; }
    .block .content { overflow-wrap: anywhere; }
    .empty { color: #a1a1aa; }

    table.days { width: 100%; border-collapse: collapse; table-layout: fixed; margin-bottom: 3mm; }
    table.days:last-child { margin-bottom: 0; }
    table.days thead { display: table-header-group; }
    table.days tr { break-inside: avoid; }
    table.days th { background: #f4f4f5; color: #52525b; font-size: 7.2pt; text-transform: uppercase;
                    letter-spacing: .5px; text-align: left; padding: 2mm 3mm; white-space: nowrap; }
    table.days td { border-top: 1px solid #e4e4e7; padding: 2.2mm 3mm; vertical-align: top;
                    font-size: 9pt; overflow-wrap: anywhere; }
    table.days .hours-col { text-align: right; }
    table.days .kind-col { color: #52525b; }
    table.days .absent td { background: #fafafa; }
    table.days .total-row td { border-top: 2px solid #d4d4d8; font-weight: 600; }
    .muted { color: #a1a1aa; font-weight: normal; }

    .foot { break-inside: avoid; }
    .confirm { font-size: 7.8pt; color: #52525b; margin: 6mm 0 0; }
    .sign { display: flex; gap: 16mm; margin-top: 13mm; }
    .sign .line { flex: 1; border-top: 1px solid #71717a; padding-top: 1.5mm;
                  font-size: 8pt; color: #52525b; }
  `
}

function modernDayTable(e: WeekEntry, L: PdfLabels, locale: string, heights: number[]): string {
  const rows = (e.days ?? [])
    .map((d, i) => {
      const date = fromISODate(d.date)
      const weekday = date.toLocaleDateString(locale, { weekday: 'short' })
      const short = date.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' })
      return `
        <tr style="height:${heights[i].toFixed(1)}mm"${isAbsent(d.kind) ? ' class="absent"' : ''}>
          <td><strong>${esc(weekday)}</strong><br><span class="muted">${esc(short)}</span></td>
          <td class="kind-col">${esc(L.dayKinds[d.kind] ?? '')}</td>
          <td>${d.text.trim() ? text(d.text) : '<span class="muted">—</span>'}</td>
          <td class="hours-col">${esc(hoursText(d.hours, locale)) || '<span class="muted">—</span>'}</td>
        </tr>`
    })
    .join('')

  return `
    <table class="days">
      <colgroup><col style="width:20mm"><col style="width:26mm"><col><col style="width:18mm"></colgroup>
      <thead>
        <tr>
          <th>${esc(L.day)}</th>
          <th>${esc(L.kind)}</th>
          <th>${esc(L.activity)}</th>
          <th class="hours-col">${esc(L.hours)}</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
        <tr class="total-row">
          <td colspan="3">${esc(L.total)}</td>
          <td class="hours-col">${esc(hoursText(dayHours(e), locale)) || '—'}</td>
        </tr>
      </tbody>
    </table>`
}

function modernSheet(e: WeekEntry, p: Profile, L: PdfLabels, locale: string): string {
  const no = reportNumber(e, p)

  const block = (heading: string, value: string, minMm: number, grow: number): string => `
    <div class="block" style="flex:${grow} 0 auto">
      <h2>${esc(heading)}</h2>
      <div class="content" style="min-height:${minMm.toFixed(1)}mm">${
        value.trim() ? text(value) : '<span class="empty">—</span>'
      }</div>
    </div>`

  let body: string
  let estimatedMm: number
  if (isDaily(e)) {
    const extras = carriedOver(e, L)
    const heights = dayRowHeights(e.days ?? [], extras.length, MODERN_FRAME_MM, MODERN_TEXT)
    estimatedMm = heights.reduce((a, b) => a + b, 0) + 2 * HEAD_MM + extras.length * EXTRA_MM
    body = `${modernDayTable(e, L, locale, heights)}
       ${extras.map((s) => block(s.heading, s.value, EXTRA_MM - HEAD_MM - 6, 0)).join('')}`
  } else {
    estimatedMm = weeklyHeightMm(e, L, MODERN_TEXT)
    body = weeklyBlocks(e, L)
      .map((b) => block(b.heading, b.value, b.value.trim() ? 22 : 10, b.weight))
      .join('')
  }

  const subtitle = [p.fullName || L.traineeName, p.occupation].filter(Boolean).join(' · ')
  const range = formatDateRange(e.startDate, e.endDate, locale)

  return `
  <section class="sheet">
    <div class="head">
      <div>
        <h1>${esc(L.title)}</h1>
        <div class="sub">${esc(subtitle)}</div>
      </div>
      <div class="kw">
        <div class="big">KW ${String(e.isoWeek).padStart(2, '0')} <small>${e.isoYear}</small></div>
        <div class="small">${esc(range)}${no ? ` · ${esc(L.reportNo)} ${no}` : ''}</div>
      </div>
    </div>

    <div class="meta">
      <div><div class="k">${esc(L.trainingYear)}</div><div class="v">${e.trainingYear}</div></div>
      <div><div class="k">${esc(L.trainingArea)}</div><div class="v">${esc(p.department || p.company) || '—'}</div></div>
      <div><div class="k">${esc(L.trainer)}</div><div class="v">${esc(p.trainer) || '—'}</div></div>
      <div><div class="k">${esc(L.totalHours)}</div><div class="v">${esc(hoursText(dayHours(e), locale)) || '—'}</div></div>
    </div>

    <div class="${bodyClass(estimatedMm, MODERN_FRAME_MM)}">${body}</div>
    ${signatures(L)}
  </section>`
}

/* ----------------------------------------------------------------- Ausgabe */

export function buildReportHtml(
  entries: WeekEntry[],
  profile: Profile,
  layout: PdfLayout,
  lang: Language,
): string {
  const L = PDF_LABELS[lang] ?? PDF_LABELS.de
  const locale = PDF_LOCALE[lang] ?? PDF_LOCALE.de
  const styles = layout === 'modern' ? modernStyles() : classicStyles()

  const sheets = entries.length
    ? entries
        .map((e) => {
          if (layout === 'modern') return modernSheet(e, profile, L, locale)
          return isDaily(e)
            ? classicDaily(e, profile, L, locale)
            : classicWeekly(e, profile, L, locale)
        })
        .join('\n')
    : `<section class="sheet"><p>${esc(L.noEntries)}</p></section>`

  return `<!doctype html>
<html lang="${lang}">
<head><meta charset="utf-8"><title>${esc(L.title)}</title><style>${styles}</style></head>
<body>${sheets}</body>
</html>`
}

/**
 * Rendert das HTML in einem unsichtbaren Fenster und schreibt das PDF auf die Platte.
 *
 * Die Vorlage geht bewusst über eine temporäre Datei statt über eine `data:`-URL:
 * Letztere stößt bei langen Berichten an Längengrenzen.
 */
/**
 * Fußzeile auf jeder Seite: Name und Seitenzahl. Läuft ein langer Bericht auf
 * eine zweite Seite, bleibt so erkennbar, wem das lose Blatt gehört.
 * Chromium füllt pageNumber und totalPages selbst ein.
 */
export function footerTemplate(profile: Profile, lang: Language): string {
  const L = PDF_LABELS[lang] ?? PDF_LABELS.de
  const who = [profile.fullName, L.title].filter(Boolean).join(' · ')
  return `<div style="width:100%;font-family:Arial,sans-serif;font-size:6.5pt;color:#777;
    padding:0 15mm 4mm;display:flex;justify-content:space-between;">
    <span>${esc(who)}</span>
    <span><span class="pageNumber"></span> / <span class="totalPages"></span></span>
  </div>`
}

export async function renderPdfToFile(
  html: string,
  targetPath: string,
  footer?: string,
): Promise<void> {
  const tempFile = join(tmpdir(), `berichtsheft-${randomUUID()}.html`)
  await writeFile(tempFile, html, 'utf-8')

  const win = new BrowserWindow({
    show: false,
    webPreferences: { javascript: false, sandbox: true },
  })

  try {
    await win.loadFile(tempFile)
    const buffer = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      // Ränder und Seitengröße kommen aus @page im Stylesheet.
      preferCSSPageSize: true,
      margins: { marginType: 'none' },
      displayHeaderFooter: Boolean(footer),
      headerTemplate: '<span></span>',
      footerTemplate: footer ?? '<span></span>',
    })
    // Erst daneben schreiben, dann umbenennen: ein abgebrochener Export
    // hinterlässt so kein halbes PDF anstelle eines vorhandenen.
    const partial = `${targetPath}.${process.pid}.tmp`
    try {
      await writeFile(partial, buffer)
      await rename(partial, targetPath)
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined)
      throw error
    }
  } finally {
    win.destroy()
    await rm(tempFile, { force: true })
  }
}
