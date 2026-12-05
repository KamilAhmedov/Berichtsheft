import type { DayKind, Language } from './types'

/**
 * Beschriftungen für den PDF-Ausdruck. Bewusst in `shared/`, weil das PDF im
 * Hauptprozess erzeugt wird und dort die i18n-Dateien des Renderers fehlen.
 *
 * Die deutschen Texte übernehmen die Wortwahl der IHK-Vordrucke. Englisch und
 * Türkisch sind Übersetzungen davon — für die Abgabe zählt die deutsche Fassung.
 */
export interface PdfLabels {
  title: string
  subtitleWeekly: string
  subtitleDaily: string

  traineeName: string
  occupation: string
  company: string
  trainingYear: string
  trainingArea: string
  trainer: string
  weekFrom: string
  until: string
  period: string
  calendarWeek: string
  reportNo: string
  totalHours: string

  blockCompany: string
  blockUnits: string
  blockSchool: string

  hours: string
  total: string
  day: string
  activity: string
  kind: string
  dayKinds: Record<DayKind, string>

  /** Bestätigungssatz über den Unterschriften, wie im Muster der Kammern. */
  confirm: string
  signTrainee: string
  signTrainer: string

  noEntries: string
}

export const PDF_LABELS: Record<Language, PdfLabels> = {
  de: {
    title: 'Ausbildungsnachweis (Berichtsheft)',
    subtitleWeekly: '– wöchentlich –',
    subtitleDaily: '– täglich –',

    traineeName: 'Name des/der Auszubildenden',
    occupation: 'Ausbildungsberuf',
    company: 'Ausbildungsbetrieb',
    trainingYear: 'Ausbildungsjahr',
    trainingArea: 'Ausbildungsabteilung',
    trainer: 'Ausbilder/in',
    weekFrom: 'vom',
    until: 'bis',
    period: 'Ausbildungswoche',
    calendarWeek: 'Kalenderwoche',
    reportNo: 'Nachweis-Nr.',
    totalHours: 'Gesamtstunden',

    blockCompany: 'Betriebliche Tätigkeiten',
    blockUnits: 'Unterweisungen, betrieblicher Unterricht, sonstige Schulungen',
    blockSchool: 'Themen des Berufsschulunterrichts',

    hours: 'Stunden',
    total: 'Gesamt',
    day: 'Tag',
    activity: 'Tätigkeit',
    kind: 'Art',
    dayKinds: {
      company: 'Betrieb',
      school: 'Berufsschule',
      vacation: 'Urlaub',
      sick: 'Krank',
      holiday: 'Feiertag',
      off: 'Frei',
    },

    confirm:
      'Durch die nachfolgenden Unterschriften wird die Richtigkeit und Vollständigkeit der obigen Angaben bestätigt.',
    signTrainee: 'Datum, Unterschrift Auszubildende/r',
    signTrainer: 'Datum, Unterschrift Ausbildende/r oder Ausbilder/in',

    noEntries: 'Keine Einträge im gewählten Zeitraum.',
  },

  en: {
    title: 'Ausbildungsnachweis (Training Record)',
    subtitleWeekly: '– weekly –',
    subtitleDaily: '– daily –',

    traineeName: 'Name of trainee',
    occupation: 'Occupation',
    company: 'Training company',
    trainingYear: 'Training year',
    trainingArea: 'Department',
    trainer: 'Trainer',
    weekFrom: 'from',
    until: 'to',
    period: 'Training week',
    calendarWeek: 'Calendar week',
    reportNo: 'Record no.',
    totalHours: 'Total hours',

    blockCompany: 'Work in the company',
    blockUnits: 'Instruction, in-house lessons, other training',
    blockSchool: 'Topics covered at vocational school',

    hours: 'Hours',
    total: 'Total',
    day: 'Day',
    activity: 'Activity',
    kind: 'Type',
    dayKinds: {
      company: 'Company',
      school: 'School',
      vacation: 'Holiday leave',
      sick: 'Sick',
      holiday: 'Public holiday',
      off: 'Day off',
    },

    confirm: 'By signing below, the accuracy and completeness of the above information is confirmed.',
    signTrainee: 'Date, signature of trainee',
    signTrainer: 'Date, signature of employer or trainer',

    noEntries: 'No entries in the selected period.',
  },

  tr: {
    title: 'Ausbildungsnachweis (Eğitim kayıt defteri)',
    subtitleWeekly: '– haftalık –',
    subtitleDaily: '– günlük –',

    traineeName: 'Öğrencinin adı',
    occupation: 'Meslek',
    company: 'Eğitim firması',
    trainingYear: 'Eğitim yılı',
    trainingArea: 'Bölüm',
    trainer: 'Eğitmen',
    weekFrom: '',
    until: '–',
    period: 'Eğitim haftası',
    calendarWeek: 'Takvim haftası',
    reportNo: 'Kayıt no.',
    totalHours: 'Toplam saat',

    blockCompany: 'Firmadaki çalışmalar',
    blockUnits: 'Eğitimler, firma içi dersler, diğer kurslar',
    blockSchool: 'Meslek okulunda işlenen konular',

    hours: 'Saat',
    total: 'Toplam',
    day: 'Gün',
    activity: 'Yapılan iş',
    kind: 'Tür',
    dayKinds: {
      company: 'Firma',
      school: 'Meslek okulu',
      vacation: 'İzin',
      sick: 'Raporlu',
      holiday: 'Resmi tatil',
      off: 'Tatil',
    },

    confirm: 'Aşağıdaki imzalarla yukarıdaki bilgilerin doğru ve eksiksiz olduğu onaylanır.',
    signTrainee: 'Tarih, öğrenci imzası',
    signTrainer: 'Tarih, işveren veya eğitmen imzası',

    noEntries: 'Seçilen dönemde kayıt yok.',
  },
}

export const PDF_LOCALE: Record<Language, string> = {
  de: 'de-DE',
  en: 'en-GB',
  tr: 'tr-TR',
}
