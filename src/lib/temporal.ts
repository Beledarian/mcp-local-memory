import * as chrono from 'chrono-node';

export type ChronoLocale =
  | 'en'
  | 'de'
  | 'es'
  | 'fr'
  | 'it'
  | 'ja'
  | 'nl'
  | 'pt'
  | 'ru'
  | 'sv'
  | 'uk'
  | 'zh';

const CHRONO_LOCALES: ReadonlyMap<ChronoLocale, chrono.Chrono> = new Map<
  ChronoLocale,
  chrono.Chrono
>([
  ['en', chrono.en.casual],
  ['de', chrono.de.casual],
  ['es', chrono.es.casual],
  ['fr', chrono.fr.casual],
  ['it', chrono.it.casual],
  ['ja', chrono.ja.casual],
  ['nl', chrono.nl.casual],
  ['pt', chrono.pt.casual],
  ['ru', chrono.ru.casual],
  ['sv', chrono.sv.casual],
  ['uk', chrono.uk.casual],
  ['zh', chrono.zh.casual],
]);

export function normalizeLanguageTag(raw?: string | null): string {
  if (typeof raw !== 'string') return 'en';
  const first = raw.split(/[,;]/)[0].trim().toLowerCase();
  const cleaned = first.split(/[.@]/)[0].replace(/_/g, '-');
  const primary = cleaned.split('-')[0];
  return primary || 'en';
}

export function resolveMemoryLanguage(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return normalizeLanguageTag(env.MEMORY_LANGUAGE);
}

export function resolveChronoLocale(
  env: NodeJS.ProcessEnv = process.env,
): ChronoLocale {
  const lang = resolveMemoryLanguage(env) as ChronoLocale;
  return CHRONO_LOCALES.has(lang) ? lang : 'en';
}

const LATIN_OR_CYRILLIC = /[\p{Script=Latin}\p{Script=Cyrillic}]/u;

// Guard 1: Reject matches that start or end mid-word in Latin or Cyrillic scripts
// (e.g., chrono.de.casual slicing "In 2025 haben..." into "In 2025 h").
function isMidWordSlice(query: string, result: chrono.ParsedResult): boolean {
  if (result.text.length === 0) return false;
  if (
    result.index > 0 &&
    LATIN_OR_CYRILLIC.test(result.text[0]) &&
    LATIN_OR_CYRILLIC.test(query[result.index - 1])
  ) {
    return true;
  }
  const end = result.index + result.text.length;
  if (
    end < query.length &&
    LATIN_OR_CYRILLIC.test(result.text[result.text.length - 1]) &&
    LATIN_OR_CYRILLIC.test(query[end])
  ) {
    return true;
  }
  return false;
}

// Guard 2: Reject bare 1-2 letter Latin/Cyrillic weekday abbreviations
// (e.g., de "do"/"so"/"So,", nl "zo."/"do.", sv "må"/"lö", ru/uk "пн"/"пн,")
// while preserving explicit non-Latin expressions such as zh "周一".
function isBareShortWeekdayAbbrev(result: chrono.ParsedResult): boolean {
  if (result.end) return false;
  const stripped = result.text.replace(/^[\s,()（）]+|[\s,()（）.]+$/g, '');
  if (!/^[\p{Script=Latin}\p{Script=Cyrillic}]{1,2}$/u.test(stripped)) {
    return false;
  }
  return (
    result.start.isCertain('weekday') &&
    !result.start.isCertain('day') &&
    !result.start.isCertain('month') &&
    !result.start.isCertain('year') &&
    !result.start.isCertain('hour')
  );
}

// Guard 3: Reject ambiguous bare clock-meridiem false positives such as
// "Tabelle 5 p Wert < 0.05" / "Abschnitt 3 a" (all locales) and
// "5 am Stück" / "2 am Tag" (de). Chrono marks minute: 0 as certain for these,
// so do NOT check !isCertain('minute').
function isAmbiguousBareMeridiem(
  locale: ChronoLocale,
  result: chrono.ParsedResult,
): boolean {
  if (result.end) return false;
  const timeOnly =
    result.start.isCertain('hour') &&
    !result.start.isCertain('day') &&
    !result.start.isCertain('month') &&
    !result.start.isCertain('year') &&
    !result.start.isCertain('weekday');
  if (!timeOnly) return false;
  const t = result.text.trim();
  if (/^\d{1,2}\s+[ap]$/i.test(t)) return true;
  if (locale === 'de' && /^\d{1,2}\s+am$/i.test(t)) return true;
  return false;
}

export interface TemporalParseResult {
  locale: ChronoLocale;
  startDate: Date | null;
  endDate: Date | null;
  matchedText: string;
  cleanedQuery: string;
}

export function parseTemporalQuery(
  query: string,
  refDate: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): TemporalParseResult | null {
  if (!query || !query.trim()) return null;

  const locale = resolveChronoLocale(env);
  const parser = CHRONO_LOCALES.get(locale) ?? chrono.en.casual;
  const parsed = parser.parse(query, refDate, { forwardDate: false });
  const filtered = parsed.filter(
    (result) =>
      !isMidWordSlice(query, result) &&
      !isBareShortWeekdayAbbrev(result) &&
      !isAmbiguousBareMeridiem(locale, result),
  );

  if (filtered.length === 0) return null;

  const result = filtered[0];
  let startDate: Date | null = null;
  let endDate: Date | null = null;

  // Mitigation 4: Snap day-granularity bounds so "heute"/"gestern"/date ranges
  // do not miss morning or afternoon rows when compared in SQLite.
  if (result.start) {
    startDate = result.start.date();
    if (!result.start.isCertain('hour')) {
      startDate.setHours(0, 0, 0, 0);
    }
  }
  if (result.end) {
    endDate = result.end.date();
    if (!result.end.isCertain('hour')) {
      endDate.setHours(23, 59, 59, 999);
    }
  }

  if (!startDate && !endDate) return null;

  const cleanedQuery = (
    query.slice(0, result.index) +
    query.slice(result.index + result.text.length)
  )
    .replace(/\s+/g, ' ')
    .trim();

  return {
    locale,
    startDate,
    endDate,
    matchedText: result.text,
    cleanedQuery,
  };
}
