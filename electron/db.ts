import { app } from 'electron'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { isoWeekStart, addDays, toISODate, weekId } from '../shared/dates'
import type {
  AppSnapshot,
  BackupInfo,
  DayEntry,
  DayKind,
  EntryMode,
  EntryStatus,
  Profile,
  Settings,
  StorageInfo,
  Template,
  WeekEntry,
} from '../shared/types'

/**
 * Alle Daten liegen in einer einzigen SQLite-Datei unter dem Benutzerprofil:
 *   %APPDATA%\Berichtsheft\data\berichtsheft.db
 * Nichts verlaesst den Rechner, es gibt keinen Server und kein Konto.
 */

const DEFAULT_PROFILE: Profile = {
  fullName: '',
  occupation: '',
  company: '',
  trainer: '',
  department: '',
  startDate: '',
  durationYears: 3,
}

const DEFAULT_SETTINGS: Settings = {
  language: 'de',
  theme: 'system',
  pdfLayout: 'classic',
  entryMode: 'daily',
  lastBackupAt: null,
  backupReminderDays: 14,
}

/** Wie viele automatische Sicherungen aufbewahrt werden. */
const KEEP_BACKUPS = 10

let db: Database.Database
let dbPath = ''
let backupDir = ''

/**
 * Was beim Start mit einer beschädigten Datenbank passiert ist. Der
 * Hauptprozess zeigt es einmal an, damit niemand stillschweigend mit einem
 * älteren Stand weiterarbeitet.
 */
export type StartupNotice =
  | { kind: 'restored'; backup: string; quarantined: string }
  | { kind: 'reset'; quarantined: string }

let startupNotice: StartupNotice | null = null

export function takeStartupNotice(): StartupNotice | null {
  const notice = startupNotice
  startupNotice = null
  return notice
}

export function initDatabase(): void {
  const dataDir = join(app.getPath('userData'), 'data')
  backupDir = join(app.getPath('userData'), 'backups')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(backupDir, { recursive: true })
  dbPath = join(dataDir, 'berichtsheft.db')
  startupNotice = null

  const isNew = !existsSync(dbPath)
  try {
    openDatabase()
  } catch (error) {
    // Nur echte Beschädigung wird repariert. Ist die Datei bloß gesperrt —
    // etwa von einem Virenscanner —, wäre das Ersetzen durch eine ältere
    // Sicherung ein Datenverlust. Dann lieber mit Fehlermeldung abbrechen.
    if (!isDamaged(error)) throw error
    recoverFromDamage(dataDir)
    return
  }
  if (isNew) seedDefaults()
  else rotateBackup()
}

/** Öffnet die Datenbank, prüft sie kurz und bringt das Schema auf den neuesten Stand. */
function openDatabase(): void {
  db = new Database(dbPath)
  try {
    // WAL ueberlebt Abstuerze und Stromausfaelle ohne beschaedigte Datei.
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    const check = db.pragma('quick_check', { simple: true })
    if (check !== 'ok') {
      throw Object.assign(new Error(`quick_check: ${String(check)}`), { code: 'SQLITE_CORRUPT' })
    }
    migrate()
    // Ohne festgehaltenen Aenderungsstand legte jeder Start eine neue,
    // inhaltsgleiche Sicherung an — bis zur ersten echten Aenderung.
    if (!Number.isFinite(lastChangeAt())) touch()
  } catch (error) {
    try {
      db.close()
    } catch {
      /* ignorieren */
    }
    throw error
  }
}

function isDamaged(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  return code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB'
}

/**
 * Die Datenbank ist beschädigt: beiseitelegen (nicht löschen — vielleicht
 * lässt sich noch etwas herausholen) und die neueste lesbare Sicherung
 * einsetzen. Gibt es keine, startet die App leer.
 */
function recoverFromDamage(dataDir: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const quarantined = join(dataDir, `berichtsheft-defekt-${stamp}.db`)
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, quarantined + suffix)
    } catch {
      /* Dann wird die Datei beim Kopieren ueberschrieben. */
    }
  }

  for (const file of backupFiles().reverse()) {
    try {
      copyFileSync(join(backupDir, file), dbPath)
      openDatabase()
      startupNotice = { kind: 'restored', backup: file, quarantined }
      return
    } catch {
      for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
    }
  }

  openDatabase()
  seedDefaults()
  startupNotice = { kind: 'reset', quarantined }
}

function migrate(): void {
  const version = (db.pragma('user_version', { simple: true }) as number) ?? 0

  if (version < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id                TEXT PRIMARY KEY,
        iso_year          INTEGER NOT NULL,
        iso_week          INTEGER NOT NULL,
        start_date        TEXT    NOT NULL,
        end_date          TEXT    NOT NULL,
        training_year     INTEGER NOT NULL DEFAULT 1,
        company           TEXT    NOT NULL DEFAULT '',
        company_hours     REAL    NOT NULL DEFAULT 0,
        school            TEXT    NOT NULL DEFAULT '',
        school_hours      REAL    NOT NULL DEFAULT 0,
        instruction       TEXT    NOT NULL DEFAULT '',
        instruction_hours REAL    NOT NULL DEFAULT 0,
        notes             TEXT    NOT NULL DEFAULT '',
        status            TEXT    NOT NULL DEFAULT 'draft',
        created_at        TEXT    NOT NULL,
        updated_at        TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entries_week ON entries (iso_year, iso_week);

      CREATE TABLE IF NOT EXISTS templates (
        id    TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        field TEXT NOT NULL,
        text  TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    db.pragma('user_version = 1')
  }

  if (version < 2) {
    // Tagesweise Aufstellung. Bestehende Wochen bekommen eine leere Liste.
    db.exec(`ALTER TABLE entries ADD COLUMN days TEXT NOT NULL DEFAULT '[]'`)
    db.pragma('user_version = 2')
  }

  if (version < 3) {
    // Die Erfassungsart gehoert zur Woche, nicht zu den Einstellungen.
    db.exec(`ALTER TABLE entries ADD COLUMN mode TEXT NOT NULL DEFAULT 'weekly'`)
    // Bestehende Wochen einordnen: wo Tagestexte stehen, war es Tageserfassung.
    const rows = db.prepare('SELECT id, days FROM entries').all() as Array<{
      id: string
      days: string
    }>
    const mark = db.prepare('UPDATE entries SET mode = ? WHERE id = ?')
    for (const row of rows) {
      const daily = parseDays(row.days).some((day) => day.text.trim().length > 0)
      mark.run(daily ? 'daily' : 'weekly', row.id)
    }
    db.pragma('user_version = 3')
  }
}

function seedDefaults(): void {
  setMeta('profile', DEFAULT_PROFILE)
  setMeta('settings', DEFAULT_SETTINGS)
}

/* ---------------------------------------------------------------- meta ---- */

function getMeta<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  if (!row) return fallback
  try {
    return { ...fallback, ...(JSON.parse(row.value) as object) } as T
  } catch {
    return fallback
  }
}

/**
 * Zeitpunkt der letzten inhaltlichen Aenderung. Die Sicherung braucht ihn,
 * weil der Zeitstempel der Datenbankdatei im WAL-Modus stehen bleibt.
 */
function touch(): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run('lastChangeAt', new Date().toISOString())
}

function lastChangeAt(): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('lastChangeAt') as
    | { value: string }
    | undefined
  return row ? Date.parse(row.value) : Number.NaN
}

/** Der Aenderungsstand, der zuletzt in eine Sicherung geflossen ist. */
function backedUpChangeAt(): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('backedUpChangeAt') as
    | { value: string }
    | undefined
  return row ? Number(row.value) : Number.NaN
}

function setMeta(key: string, value: unknown): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value))
}

export function getProfile(): Profile {
  return getMeta('profile', DEFAULT_PROFILE)
}

export function setProfile(profile: Profile): Profile {
  setMeta('profile', profile)
  touch()
  return getProfile()
}

export function getSettings(): Settings {
  return getMeta('settings', DEFAULT_SETTINGS)
}

/**
 * Einstellungen zaehlen bewusst nicht als inhaltliche Aenderung. Sonst
 * loeste schon das Umschalten des Farbschemas eine neue Sicherung aus, und
 * zehn solcher Starts verdraengten die Sicherungen mit echten Berichten.
 */
export function setSettings(settings: Settings): Settings {
  setMeta('settings', settings)
  return getSettings()
}

/* -------------------------------------------------------------- entries ---- */

interface EntryRow {
  id: string
  iso_year: number
  iso_week: number
  start_date: string
  end_date: string
  training_year: number
  mode: string
  company: string
  school: string
  instruction: string
  days: string
  notes: string
  status: string
  created_at: string
  updated_at: string
}

/** Die Tagesliste liegt als JSON in einer Spalte — defekte Daten dürfen nichts umwerfen. */
function parseDays(raw: string): DayEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? (parsed as DayEntry[]) : []
  } catch {
    return []
  }
}

const DAY_KINDS: DayKind[] = ['company', 'school', 'vacation', 'sick', 'holiday', 'off']
const STATUSES: EntryStatus[] = ['draft', 'submitted', 'signed']
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

function normalizeDays(raw: unknown): DayEntry[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
    .filter((d) => typeof d.date === 'string' && ISO_DATE.test(d.date))
    .map((d) => {
      const hours = Number(d.hours)
      return {
        date: d.date as string,
        kind: DAY_KINDS.includes(d.kind as DayKind) ? (d.kind as DayKind) : 'company',
        text: str(d.text),
        hours: Number.isFinite(hours) ? Math.min(24, Math.max(0, hours)) : 0,
      }
    })
}

/**
 * Bringt eine Woche aus fremder Quelle — Import, Sicherung, ältere Fassung —
 * in eine Form, die sicher gespeichert werden kann. Fehlt ein Feld, gilt der
 * Vorgabewert; nur ohne Jahr und Woche ist sie unbrauchbar.
 *
 * Die Kennung wird aus Jahr und Woche neu gebildet: die ganze App verlässt
 * sich darauf, dass beides zusammenpasst.
 */
export function normalizeEntry(raw: unknown): WeekEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const e = raw as Record<string, unknown>
  const isoYear = Number(e.isoYear)
  const isoWeek = Number(e.isoWeek)
  if (!Number.isInteger(isoYear) || isoYear < 1900 || isoYear > 3000) return null
  if (!Number.isInteger(isoWeek) || isoWeek < 1 || isoWeek > 53) return null

  const monday = isoWeekStart(isoYear, isoWeek)
  const trainingYear = Number(e.trainingYear)
  return {
    id: weekId(isoYear, isoWeek),
    isoYear,
    isoWeek,
    startDate: ISO_DATE.test(str(e.startDate)) ? str(e.startDate) : toISODate(monday),
    endDate: ISO_DATE.test(str(e.endDate)) ? str(e.endDate) : toISODate(addDays(monday, 6)),
    trainingYear: Number.isInteger(trainingYear) ? Math.min(4, Math.max(1, trainingYear)) : 1,
    mode: e.mode === 'daily' ? 'daily' : 'weekly',
    company: str(e.company),
    school: str(e.school),
    instruction: str(e.instruction),
    days: normalizeDays(e.days),
    notes: str(e.notes),
    status: STATUSES.includes(e.status as EntryStatus) ? (e.status as EntryStatus) : 'draft',
    createdAt: str(e.createdAt),
    updatedAt: str(e.updatedAt),
  }
}

const FIELDS: Template['field'][] = ['company', 'school', 'instruction']

function normalizeTemplate(raw: unknown): Template | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  const id = str(t.id)
  const text = str(t.text)
  if (!id || !text) return null
  return {
    id,
    title: str(t.title) || text.slice(0, 30),
    field: FIELDS.includes(t.field as Template['field']) ? (t.field as Template['field']) : 'company',
    text,
  }
}

/** Für den Upsert: Tagesliste zurück in Text verwandeln. */
function toRowParams(entry: WeekEntry, now: string) {
  return {
    ...entry,
    mode: entry.mode ?? 'weekly',
    days: JSON.stringify(entry.days ?? []),
    createdAt: entry.createdAt || now,
    updatedAt: now,
  }
}

function toEntry(r: EntryRow): WeekEntry {
  return {
    id: r.id,
    isoYear: r.iso_year,
    isoWeek: r.iso_week,
    startDate: r.start_date,
    endDate: r.end_date,
    trainingYear: r.training_year,
    mode: (r.mode as EntryMode) ?? 'weekly',
    company: r.company,
    school: r.school,
    instruction: r.instruction,
    days: parseDays(r.days),
    notes: r.notes,
    status: r.status as EntryStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listEntries(): WeekEntry[] {
  const rows = db
    .prepare('SELECT * FROM entries ORDER BY iso_year ASC, iso_week ASC')
    .all() as EntryRow[]
  return rows.map(toEntry)
}

const UPSERT_ENTRY = `
  INSERT INTO entries (
    id, iso_year, iso_week, start_date, end_date, training_year, mode,
    company, school, instruction,
    days, notes, status, created_at, updated_at
  ) VALUES (
    @id, @isoYear, @isoWeek, @startDate, @endDate, @trainingYear, @mode,
    @company, @school, @instruction,
    @days, @notes, @status, @createdAt, @updatedAt
  )
  ON CONFLICT(id) DO UPDATE SET
    iso_year          = excluded.iso_year,
    iso_week          = excluded.iso_week,
    start_date        = excluded.start_date,
    end_date          = excluded.end_date,
    training_year     = excluded.training_year,
    mode              = excluded.mode,
    company           = excluded.company,
    school            = excluded.school,
    instruction       = excluded.instruction,
    days              = excluded.days,
    notes             = excluded.notes,
    status            = excluded.status,
    updated_at        = excluded.updated_at
`

export function saveEntry(entry: WeekEntry): WeekEntry {
  const clean = normalizeEntry(entry)
  if (!clean) throw new Error('INVALID_ENTRY')
  const now = new Date().toISOString()
  db.prepare(UPSERT_ENTRY).run(toRowParams(clean, now))
  touch()
  const row = db.prepare('SELECT * FROM entries WHERE id = ?').get(clean.id) as EntryRow
  return toEntry(row)
}

export function deleteEntry(id: string): void {
  db.prepare('DELETE FROM entries WHERE id = ?').run(id)
  touch()
}

/* ------------------------------------------------------------ templates ---- */

export function listTemplates(): Template[] {
  return db
    .prepare('SELECT id, title, field, text FROM templates ORDER BY title')
    .all() as Template[]
}

export function saveTemplate(t: Template): Template {
  db.prepare(
    `INSERT INTO templates (id, title, field, text) VALUES (@id, @title, @field, @text)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, field = excluded.field, text = excluded.text`,
  ).run(t)
  touch()
  return t
}

export function deleteTemplate(id: string): void {
  db.prepare('DELETE FROM templates WHERE id = ?').run(id)
  touch()
}

/* -------------------------------------------------------------- backups ---- */

export function snapshot(): AppSnapshot {
  return {
    profile: getProfile(),
    settings: getSettings(),
    entries: listEntries(),
    templates: listTemplates(),
  }
}

/** Ersetzt den gesamten Datenbestand — als eine Transaktion, also ganz oder gar nicht. */
export function restore(input: AppSnapshot): AppSnapshot {
  // Unbrauchbare Einträge fallen heraus, statt den ganzen Import zu kippen.
  const data: AppSnapshot = {
    profile: { ...DEFAULT_PROFILE, ...(input.profile ?? {}) },
    settings: { ...DEFAULT_SETTINGS, ...(input.settings ?? {}) },
    entries: (Array.isArray(input.entries) ? input.entries : [])
      .map(normalizeEntry)
      .filter((e): e is WeekEntry => e !== null),
    templates: (Array.isArray(input.templates) ? input.templates : [])
      .map(normalizeTemplate)
      .filter((t): t is Template => t !== null),
  }
  // Ein Import, der nichts Verwertbares enthaelt, soll den Bestand nicht leeren.
  if (Array.isArray(input.entries) && input.entries.length > 0 && data.entries.length === 0) {
    throw new Error('INVALID_BACKUP')
  }

  rotateBackup()
  const run = db.transaction((d: AppSnapshot) => {
    db.prepare('DELETE FROM entries').run()
    db.prepare('DELETE FROM templates').run()
    const upsert = db.prepare(UPSERT_ENTRY)
    const now = new Date().toISOString()
    for (const e of d.entries) {
      upsert.run(toRowParams(e, e.updatedAt || now))
    }
    // Wie beim Speichern einzelner Bausteine: kommt eine Kennung doppelt vor —
    // etwa in einer von Hand zusammengesetzten Sicherung —, gewinnt der spätere
    // Eintrag. Ohne das bricht die gesamte Wiederherstellung ab.
    const tpl = db.prepare(
      `INSERT INTO templates (id, title, field, text) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, field = excluded.field, text = excluded.text`,
    )
    for (const t of d.templates) tpl.run(t.id, t.title, t.field, t.text)
    setMeta('profile', d.profile)
    setMeta('settings', d.settings)
  })
  run(data)
  touch()
  return snapshot()
}

function backupFiles(): string[] {
  try {
    return readdirSync(backupDir)
      .filter((f) => f.endsWith('.db'))
      .sort()
  } catch {
    return []
  }
}

/**
 * Nimmt einer Sicherung den WAL-Modus.
 *
 * Der Journalmodus steht im Dateikopf und wird mitkopiert. Jedes Öffnen einer
 * WAL-Datenbank — auch nur lesend, wie beim Auflisten — legt daneben eine
 * -wal- und eine -shm-Datei an. Die zählt der Aufräumer nicht mit und löscht
 * sie nie: nach jedem Blick in die Sicherungsliste bleibt Müll liegen, und
 * wenn die Sicherung später wegrotiert, bleiben ihre Reste für immer.
 *
 * Eine Sicherung wird ohnehin nie beschrieben. Ohne WAL ist sie eine einzelne,
 * in sich vollständige Datei — das ist auch fürs Kopieren auf einen Stick das
 * Richtige.
 */
function sealBackup(path: string): void {
  try {
    const copy = new Database(path)
    try {
      copy.pragma('journal_mode = DELETE')
    } finally {
      copy.close()
    }
  } catch {
    /* Eine unlesbare Sicherung bleibt, wie sie ist. */
  }
}

/**
 * Entfernt -wal- und -shm-Dateien, die keine Sicherung mehr brauchen.
 *
 * Betrifft vor allem ältere Installationen: dort sind die Sicherungen noch im
 * WAL-Modus entstanden und haben bei jedem Auflisten Reste hinterlassen.
 */
function removeStrayFiles(): void {
  let files: string[]
  try {
    files = readdirSync(backupDir)
  } catch {
    return
  }
  const kept = new Set(files.filter((f) => f.endsWith('.db')))
  for (const file of files) {
    const base = file.replace(/-(wal|shm)$/, '')
    if (base === file) continue // keine Nebendatei
    // Zu einer Sicherung, die es noch gibt, gehört nach dem Versiegeln keine
    // Nebendatei mehr — sie stammt dann aus einem früheren Auflisten.
    if (kept.has(base)) sealBackup(join(backupDir, base))
    try {
      rmSync(join(backupDir, file))
    } catch {
      /* Bleibt sie eben liegen — beim nächsten Start erneut versuchen. */
    }
  }
}

/**
 * Legt eine Kopie der Datenbank an und haelt nur die letzten KEEP_BACKUPS Stueck.
 *
 * Hat sich seit der letzten Sicherung nichts geaendert, entfaellt die Kopie —
 * sonst saeen sich bei haeufigen Programmstarts identische Dateien an.
 */
export function rotateBackup(): void {
  if (!existsSync(dbPath)) return

  const existing = backupFiles()
  const newest = existing[existing.length - 1]
  if (newest) {
    // Verglichen werden zwei selbst gefuehrte Staende, keine Dateizeiten.
    //
    // Zeitstempel von Dateien taugen hier doppelt nicht: im WAL-Modus bleibt
    // die Hauptdatei beim Schreiben unberuehrt, und copyFileSync uebernimmt
    // unter Windows den Zeitstempel der Quelle statt die Uhrzeit der Kopie.
    // Beides zusammen liess die Pruefung je nach Sekundenbruchteil mal so und
    // mal anders ausfallen.
    const changed = lastChangeAt()
    const backedUp = backedUpChangeAt()
    if (Number.isFinite(changed) && Number.isFinite(backedUp) && changed <= backedUp) return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  try {
    // Offene Transaktionen in die Hauptdatei schreiben, sonst fehlen der
    // Kopie genau die zuletzt gespeicherten Wochen.
    db.pragma('wal_checkpoint(TRUNCATE)')
    const copy = join(backupDir, `berichtsheft-${stamp}.db`)
    copyFileSync(dbPath, copy)
    sealBackup(copy)
    // Festhalten, welcher Aenderungsstand gesichert wurde. Daran erkennt der
    // naechste Start, dass sich seither nichts getan hat.
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('backedUpChangeAt', String(lastChangeAt()))
  } catch {
    return // Ein fehlgeschlagenes Backup darf die App nie blockieren.
  }

  const files = backupFiles()
  for (const old of files.slice(0, Math.max(0, files.length - KEEP_BACKUPS))) {
    try {
      rmSync(join(backupDir, old))
    } catch {
      /* ignorieren */
    }
  }
  removeStrayFiles()
}

/** "berichtsheft-2026-12-05T13-33-12-123Z.db" → "2026-12-05T13:33:12.123Z" */
function backupTime(file: string): string {
  const m = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(file)
  if (!m) return ''
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`
  return Number.isNaN(Date.parse(iso)) ? '' : iso
}

/**
 * Die vorhandenen Sicherungen mit Datum, Groesse und Anzahl der Wochen.
 * Jede Datei wird kurz lesend geoeffnet — bei zehn kleinen Dateien kostet
 * das nichts und erspart das Raten beim Zurueckspielen.
 */
export function listBackups(): BackupInfo[] {
  const list = backupFiles()
    .map((file): BackupInfo => {
      const path = join(backupDir, file)
      // Sicherungen aus älteren Fassungen sind noch im WAL-Modus und legten
      // beim Lesen Nebendateien an. Vorher versiegeln, dann ist Ruhe.
      sealBackup(path)
      let entryCount = 0
      let copy: Database.Database | undefined
      try {
        copy = new Database(path, { readonly: true })
        const row = copy.prepare('SELECT COUNT(*) AS n FROM entries').get() as { n: number }
        entryCount = row?.n ?? 0
      } catch {
        entryCount = 0 // Eine unlesbare Sicherung soll die Liste nicht sprengen.
      } finally {
        // Ohne das bliebe bei einer beschädigten Sicherung ein Zugriff offen.
        // Unter Windows liesse sich die Datei dann nie wieder löschen und der
        // Ordner wüchse bei jedem Blick in die Liste weiter.
        try {
          copy?.close()
        } catch {
          /* ignorieren */
        }
      }
      let sizeBytes = 0
      // Der Zeitpunkt steht im Dateinamen. Die Aenderungszeit der Datei taugt
      // nicht: Versiegeln und Kopieren unter Windows verschieben sie.
      let createdAt = backupTime(file)
      try {
        const stat = statSync(path)
        sizeBytes = stat.size
        if (!createdAt) createdAt = stat.mtime.toISOString()
      } catch {
        /* Datei ist verschwunden — dann bleibt es bei den Vorgaben. */
      }
      return { file, createdAt, sizeBytes, entryCount }
    })
    .reverse() // neueste zuerst

  removeStrayFiles()
  return list
}

/**
 * Spielt eine Sicherung zurueck. Der aktuelle Stand wird vorher gesichert,
 * damit auch ein versehentliches Zurueckspielen umkehrbar bleibt.
 */
export function restoreBackup(file: string): AppSnapshot {
  // Nur Dateien aus dem eigenen Ordner, keine Pfadangaben von aussen.
  if (!backupFiles().includes(file)) throw new Error('UNKNOWN_BACKUP')

  // Erst vollstaendig lesen, dann ersetzen. Ist die Sicherung kaputt, bleibt
  // der aktuelle Bestand unberuehrt und es gibt eine verstaendliche Meldung
  // statt einer SQLite-Fehlermeldung.
  let snapshotFromBackup: AppSnapshot
  let copy: Database.Database | undefined
  try {
    copy = new Database(join(backupDir, file), { readonly: true, fileMustExist: true })
    const rows = copy
      .prepare('SELECT * FROM entries ORDER BY iso_year ASC, iso_week ASC')
      .all() as EntryRow[]
    const templates = copy
      .prepare('SELECT id, title, field, text FROM templates ORDER BY title')
      .all() as Template[]
    const metaRows = copy.prepare('SELECT key, value FROM meta').all() as Array<{
      key: string
      value: string
    }>
    const meta = new Map(metaRows.map((r) => [r.key, r.value]))
    const parse = <T>(key: string, fallback: T): T => {
      const raw = meta.get(key)
      if (!raw) return fallback
      try {
        return { ...fallback, ...(JSON.parse(raw) as object) } as T
      } catch {
        return fallback
      }
    }
    // Sprache, Farbschema und Co. bleiben, wie sie gerade sind: zurueckgeholt
    // werden die Berichte, nicht die Oberflaeche von damals.
    snapshotFromBackup = {
      entries: rows.map(toEntry),
      templates,
      profile: parse('profile', DEFAULT_PROFILE),
      settings: getSettings(),
    }
  } catch {
    throw new Error('INVALID_BACKUP')
  } finally {
    try {
      copy?.close()
    } catch {
      /* ignorieren */
    }
  }

  return restore(snapshotFromBackup)
}

export function storageInfo(): StorageInfo {
  let size = 0
  try {
    size = statSync(dbPath).size
  } catch {
    size = 0
  }
  let backups = 0
  try {
    backups = readdirSync(backupDir).filter((f) => f.endsWith('.db')).length
  } catch {
    backups = 0
  }
  return {
    dataDir: app.getPath('userData'),
    dbPath,
    dbSizeBytes: size,
    backupCount: backups,
    appVersion: app.getVersion(),
  }
}

export function closeDatabase(): void {
  try {
    db?.close()
  } catch {
    /* ignorieren */
  }
}
