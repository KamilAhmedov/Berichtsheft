import { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell } from 'electron'
import { join } from 'node:path'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import * as db from './db'
import { buildReportHtml, footerTemplate, renderPdfToFile } from './pdf'
import type {
  AppSnapshot,
  BackupFile,
  BackupInfo,
  IpcResult,
  PdfRequest,
  Profile,
  Settings,
  Template,
  WeekEntry,
} from '../shared/types'

/** Nur eine Instanz — sonst würden zwei Fenster dieselbe Datenbank schreiben. */
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

/*
 * Chromium legt einen Netzwerk-Cache an, der über die Zeit auf hunderte
 * Megabyte wachsen darf. Diese App lädt ihre Oberfläche aus lokalen Dateien;
 * zu cachen gibt es praktisch nichts. Acht Megabyte sind reichlich und
 * verhindern, dass sich im Benutzerprofil unbemerkt Ballast ansammelt.
 */
app.commandLine.appendSwitch('disk-cache-size', String(8 * 1024 * 1024))

let mainWindow: BrowserWindow | null = null

/** Muss zu --background in src/index.css passen, sonst sieht man einen Rand um die Fensterknöpfe. */
const BG_LIGHT = '#ffffff'
const BG_DARK = '#111113'
const TITLEBAR_LIGHT = { color: BG_LIGHT, symbolColor: '#52525b', height: 40 }
const TITLEBAR_DARK = { color: BG_DARK, symbolColor: '#a1a1aa', height: 40 }

/**
 * Dunkel oder hell schon beim Öffnen des Fensters — nach der Einstellung der
 * App, nicht nur nach Windows. Sonst blitzt bei „Dunkel“ auf hellem System
 * kurz ein weißes Fenster auf.
 */
function startsDark(): boolean {
  try {
    const theme = db.getSettings().theme
    if (theme === 'dark') return true
    if (theme === 'light') return false
  } catch {
    /* Ohne Einstellungen gilt Windows. */
  }
  return nativeTheme.shouldUseDarkColors
}

function createWindow(): void {
  const dark = startsDark()
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: dark ? BG_DARK : BG_LIGHT,
    titleBarStyle: 'hidden',
    titleBarOverlay: dark ? TITLEBAR_DARK : TITLEBAR_LIGHT,
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
    showStartupNotice()
  })

  registerContextMenu()
  applySpellCheckLanguage()

  // Externe Links gehören in den Standardbrowser, nicht in die App.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/* ------------------------------------------------------- Startmeldung ---- */

const NOTICE_TEXT: Record<string, { title: string; restored: string; reset: string; kept: string }> = {
  de: {
    title: 'Datenbank war beschädigt',
    restored: 'Die Datenbank ließ sich nicht mehr lesen. Die App hat die neueste Sicherung eingesetzt — bitte prüfe, ob die letzten Wochen vollständig sind.',
    reset: 'Die Datenbank ließ sich nicht mehr lesen, und es gab keine brauchbare Sicherung. Die App startet leer. Ein Export (JSON) lässt sich unter Einstellungen → Daten importieren.',
    kept: 'Die beschädigte Datei wurde nicht gelöscht, sondern liegt hier:',
  },
  en: {
    title: 'Database was damaged',
    restored: 'The database could no longer be read. The app has put the newest backup in place — please check that the latest weeks are complete.',
    reset: 'The database could no longer be read and no usable backup was found. The app starts empty. An exported JSON file can be imported under Settings → Data.',
    kept: 'The damaged file was not deleted; it is here:',
  },
  tr: {
    title: 'Veritabanı bozulmuştu',
    restored: 'Veritabanı okunamadı. Uygulama en yeni yedeği yerine koydu — lütfen son haftaların eksiksiz olup olmadığını kontrol et.',
    reset: 'Veritabanı okunamadı ve kullanılabilir bir yedek bulunamadı. Uygulama boş başlıyor. Dışa aktarılmış bir JSON dosyası Ayarlar → Veriler altından içe aktarılabilir.',
    kept: 'Bozuk dosya silinmedi, burada duruyor:',
  },
}

/** Einmalig nach dem Start: wurde die Datenbank aus einer Sicherung wiederhergestellt? */
function showStartupNotice(): void {
  const notice = db.takeStartupNotice()
  if (!notice || !mainWindow) return
  const text = NOTICE_TEXT[db.getSettings().language] ?? NOTICE_TEXT.de
  void dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: text.title,
    message: text.title,
    detail: `${notice.kind === 'restored' ? text.restored : text.reset}

${text.kept}
${notice.quarantined}`,
  })
}

/* ---------------------------------------------------------- Dateien ---- */

/**
 * Schreibt erst in eine Nachbardatei und benennt dann um. Bricht das
 * Schreiben ab — voller Stick, abgezogenes Laufwerk —, bleibt eine
 * vorhandene ältere Datei heil statt halb überschrieben.
 */
async function writeFileSafely(target: string, data: string | Buffer): Promise<void> {
  const temp = `${target}.${process.pid}.tmp`
  try {
    await writeFile(temp, data)
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw toFriendlyFileError(error)
  }
}

/** Eine im PDF-Betrachter geöffnete Datei lässt sich unter Windows nicht überschreiben. */
function toFriendlyFileError(error: unknown): unknown {
  const code = (error as { code?: string } | null)?.code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return new Error('FILE_LOCKED')
  return error
}

/* -------------------------------------------------- Rechtschreibpruefung ---- */

/**
 * Geprueft wird Deutsch — unabhaengig davon, in welcher Sprache die Menues
 * stehen.
 *
 * Der Ausbildungsnachweis wird auf Deutsch gefuehrt, unterschrieben und bei
 * der Kammer eingereicht; etwas anderes steht dort nie drin. Die Sprache der
 * Oberflaeche sagt darueber nichts aus: wer Deutsch gerade erst lernt, stellt
 * die Menues auf die eigene Sprache und schreibt trotzdem deutsche Berichte.
 * Vorher hing die Pruefung an der Oberflaechensprache — bei tuerkischen Menues
 * wurde jedes korrekte deutsche Wort rot unterstrichen. Das war schlechter
 * als gar keine Pruefung.
 *
 * Englisch kommt dazu, weil Fachbegriffe im Bericht oft englisch sind.
 *
 * Das Woerterbuch bringt Chromium nicht mit: es laedt die .bdic-Dateien beim
 * ersten Mal herunter und legt sie im Benutzerprofil ab. Weil die Auswahl
 * jetzt fest steht, bleibt es bei diesen beiden — vorher konnte sich fuer
 * jede Menuesprache eines ansammeln. Ohne Netz laeuft alles weiter, nur ohne
 * rote Unterstreichung.
 */
function applySpellCheckLanguage(): void {
  const session = mainWindow?.webContents.session
  if (!session) return
  const available = session.availableSpellCheckerLanguages
  const wanted = ['de-DE', 'en-US'].filter((code) => available.includes(code))
  if (!wanted.length) return
  try {
    session.setSpellCheckerLanguages(wanted)
  } catch {
    /* Ohne Woerterbuch laeuft die App weiter, nur ohne Unterstreichung. */
  }
}

const MENU_LABELS: Record<string, { add: string; cut: string; copy: string; paste: string }> = {
  de: { add: 'Zum Wörterbuch hinzufügen', cut: 'Ausschneiden', copy: 'Kopieren', paste: 'Einfügen' },
  en: { add: 'Add to dictionary', cut: 'Cut', copy: 'Copy', paste: 'Paste' },
  tr: { add: 'Sözlüğe ekle', cut: 'Kes', copy: 'Kopyala', paste: 'Yapıştır' },
}

/** Rechtsklick im Textfeld: Korrekturvorschlaege und die ueblichen Befehle. */
function registerContextMenu(): void {
  mainWindow?.webContents.on('context-menu', (_event, params) => {
    const labels = MENU_LABELS[db.getSettings().language] ?? MENU_LABELS.de
    const items: Electron.MenuItemConstructorOptions[] = []

    for (const suggestion of params.dictionarySuggestions) {
      items.push({
        label: suggestion,
        click: () => mainWindow?.webContents.replaceMisspelling(suggestion),
      })
    }
    if (params.misspelledWord) {
      if (items.length) items.push({ type: 'separator' })
      items.push({
        label: labels.add,
        click: () =>
          mainWindow?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      })
      items.push({ type: 'separator' })
    }

    if (params.isEditable || params.selectionText) {
      items.push(
        { label: labels.cut, role: 'cut', enabled: params.editFlags.canCut },
        { label: labels.copy, role: 'copy', enabled: params.editFlags.canCopy },
        { label: labels.paste, role: 'paste', enabled: params.editFlags.canPaste },
      )
    }

    if (items.length) Menu.buildFromTemplate(items).popup()
  })
}

/* ------------------------------------------------------------------ IPC ---- */

/** Kapselt jeden Handler, damit ein Fehler im Hauptprozess die App nicht abschießt. */
function handle<T>(channel: string, fn: (...args: never[]) => T | Promise<T>): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
    try {
      return { ok: true, data: await fn(...(args as never[])) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[ipc:${channel}]`, error)
      return { ok: false, error: message }
    }
  })
}

function registerIpc(): void {
  handle<AppSnapshot>('data:load', () => db.snapshot())
  handle<WeekEntry>('entry:save', (entry: WeekEntry) => db.saveEntry(entry))
  handle<void>('entry:delete', (id: string) => db.deleteEntry(id))
  handle<Profile>('profile:save', (profile: Profile) => db.setProfile(profile))
  // Es kommt nur die Aenderung an; zusammengefuegt wird mit dem gespeicherten
  // Stand, damit gleichzeitige Aenderungen einander nicht ueberschreiben.
  handle<Settings>('settings:save', (patch: Partial<Settings>) =>
    db.setSettings({ ...db.getSettings(), ...patch }),
  )
  handle<Template>('template:save', (t: Template) => db.saveTemplate(t))
  handle<void>('template:delete', (id: string) => db.deleteTemplate(id))
  handle('storage:info', () => db.storageInfo())
  handle<BackupInfo[]>('backup:list', () => db.listBackups())
  handle<AppSnapshot>('backup:restore', (file: string) => db.restoreBackup(file))

  handle<void>('shell:openDataDir', async () => {
    const dir = db.storageInfo().dataDir
    // Der Ordner kann fehlen, wenn ihn jemand von Hand gelöscht hat.
    // Dann legen wir ihn neu an, statt den Explorer ins Leere laufen zu lassen.
    mkdirSync(dir, { recursive: true })
    const problem = await shell.openPath(dir)
    if (problem) throw new Error(problem)
  })

  handle<void>('theme:set', (isDark: boolean) => {
    mainWindow?.setTitleBarOverlay?.(isDark ? TITLEBAR_DARK : TITLEBAR_LIGHT)
    mainWindow?.setBackgroundColor(isDark ? BG_DARK : BG_LIGHT)
  })

  /* --------------------------------------------------------- Export/Import - */

  handle<string | null>('data:export', async () => {
    const snap = db.snapshot()
    const stamp = new Date().toISOString().slice(0, 10)
    const suggested = `berichtsheft-${snap.profile.fullName || 'backup'}-${stamp}.json`
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, '_')

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: 'Backup speichern',
      defaultPath: suggested,
      filters: [{ name: 'Berichtsheft Backup', extensions: ['json'] }],
    })
    if (canceled || !filePath) return null

    const payload: BackupFile = {
      format: 'berichtsheft-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      app: `Berichtsheft ${app.getVersion()}`,
      ...snap,
    }
    await writeFileSafely(filePath, JSON.stringify(payload, null, 2))
    db.setSettings({ ...db.getSettings(), lastBackupAt: new Date().toISOString() })
    return filePath
  })

  handle<AppSnapshot | null>('data:import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: 'Backup laden',
      properties: ['openFile'],
      filters: [{ name: 'Berichtsheft Backup', extensions: ['json'] }],
    })
    if (canceled || !filePaths[0]) return null

    let parsed: Partial<BackupFile>
    try {
      // Ein Byte-Order-Mark am Anfang (Editor unter Windows) bricht JSON.parse.
      const raw = (await readFile(filePaths[0], 'utf-8')).replace(/^\uFEFF/, '')
      parsed = JSON.parse(raw) as Partial<BackupFile>
    } catch {
      throw new Error('INVALID_BACKUP')
    }
    if (parsed?.format !== 'berichtsheft-backup' || !Array.isArray(parsed.entries)) {
      throw new Error('INVALID_BACKUP')
    }

    const current = db.snapshot()
    return db.restore({
      profile: { ...current.profile, ...parsed.profile },
      settings: { ...current.settings, ...parsed.settings },
      entries: parsed.entries,
      templates: parsed.templates ?? [],
    })
  })

  /* ---------------------------------------------------------------- PDF ---- */

  handle<string | null>('pdf:export', async (req: PdfRequest) => {
    const { entries, profile } = db.snapshot()
    const selected = req.entryIds.length
      ? entries.filter((e) => req.entryIds.includes(e.id))
      : entries

    const stamp =
      selected.length === 1
        ? `KW${String(selected[0].isoWeek).padStart(2, '0')}-${selected[0].isoYear}`
        : new Date().toISOString().slice(0, 10)
    const suggested = `Ausbildungsnachweis-${profile.fullName || 'Bericht'}-${stamp}.pdf`
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, '_')

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: 'PDF speichern',
      defaultPath: suggested,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    })
    if (canceled || !filePath) return null

    const html = buildReportHtml(selected, profile, req.layout, req.language)
    try {
      await renderPdfToFile(html, filePath, footerTemplate(profile, req.language))
    } catch (error) {
      throw toFriendlyFileError(error)
    }
    return filePath
  })

  handle<void>('shell:showItem', (path: string) => {
    shell.showItemInFolder(path)
  })
}

/* ----------------------------------------------------------- Lifecycle ---- */

app.whenReady().then(() => {
  app.setAppUserModelId('de.berichtsheft.app')
  try {
    db.initDatabase()
  } catch (error) {
    // Ohne Datenbank gibt es nichts anzuzeigen. Lieber klar abbrechen als ein
    // Fenster, in dem jedes Speichern scheitert.
    const message = error instanceof Error ? error.message : String(error)
    dialog.showErrorBox(
      'Berichtsheft',
      `Die Datenbank konnte nicht geöffnet werden.

${message}

Ist die App vielleicht noch in einem anderen Fenster geöffnet?`,
    )
    app.quit()
    return
  }
  registerIpc()
  createWindow()

  // Kein eigener Handler fuer nativeTheme: die Oberflaeche meldet ueber
  // 'theme:set', welches Schema gerade gilt. Ein Handler hier hat bei fest
  // eingestelltem Schema die Fensterknoepfe nach Windows umgefaerbt.

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Ein zweiter Start soll das vorhandene Fenster nach vorn holen, statt
// scheinbar wirkungslos zu bleiben.
app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  db.closeDatabase()
})
