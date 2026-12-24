import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeLanguageTag,
  parseTemporalQuery,
  resolveChronoLocale,
  resolveMemoryLanguage,
} from "../src/lib/temporal.js";
import { handleRecall } from "../src/tools/core.js";
import { createTestDb } from "./test-helpers.js";

// Local Wednesday, 2026-04-15 14:30:00.000 (timezone-portable across UTC and Europe/Berlin)
const REF_DATE = new Date(2026, 3, 15, 14, 30, 0, 0);

function assertStartOfDay(
  date: Date | null,
  year: number,
  monthIndex: number,
  day: number,
) {
  assert.ok(date instanceof Date, "expected startDate to be a Date");
  assert.equal(date.getFullYear(), year);
  assert.equal(date.getMonth(), monthIndex);
  assert.equal(date.getDate(), day);
  assert.equal(date.getHours(), 0);
  assert.equal(date.getMinutes(), 0);
  assert.equal(date.getSeconds(), 0);
  assert.equal(date.getMilliseconds(), 0);
}

function assertEndOfDay(date: Date | null) {
  assert.ok(date instanceof Date, "expected endDate to be a Date");
  assert.equal(date.getHours(), 23);
  assert.equal(date.getMinutes(), 59);
  assert.equal(date.getSeconds(), 59);
  assert.equal(date.getMilliseconds(), 999);
}

test("normalizeLanguageTag and resolveChronoLocale handle BCP-47, POSIX, Accept-Language, and unsafe keys", () => {
  const cases: Array<[string | undefined, string, string]> = [
    [undefined, "en", "en"],
    ["", "en", "en"],
    ["   ", "en", "en"],
    ["de", "de", "de"],
    ["de-DE", "de", "de"],
    ["DE_AT.UTF-8", "de", "de"],
    ["de,en", "de", "de"],
    ["en,de", "en", "en"],
    ["de-DE,en-US", "de", "de"],
    ["de;q=0.9", "de", "de"],
    ["fr-FR", "fr", "fr"],
    ["zh-Hans", "zh", "zh"],
    ["xx", "xx", "en"],
    ["__proto__", "en", "en"],
    ["constructor", "constructor", "en"],
    ["toString", "tostring", "en"],
  ];

  for (const [raw, expectedNormalized, expectedLocale] of cases) {
    assert.equal(
      normalizeLanguageTag(raw),
      expectedNormalized,
      `normalizeLanguageTag(${JSON.stringify(raw)})`,
    );
    const env = raw === undefined ? {} : { MEMORY_LANGUAGE: raw };
    assert.equal(
      resolveMemoryLanguage(env),
      expectedNormalized,
      `resolveMemoryLanguage(${JSON.stringify(raw)})`,
    );
    assert.equal(
      resolveChronoLocale(env),
      expectedLocale,
      `resolveChronoLocale(${JSON.stringify(raw)})`,
    );
  }

  // ARCHIVIST_LANGUAGE stays strictly decoupled from MEMORY_LANGUAGE
  assert.equal(resolveMemoryLanguage({ ARCHIVIST_LANGUAGE: "de" }), "en");
  assert.equal(resolveChronoLocale({ ARCHIVIST_LANGUAGE: "de" }), "en");
});

test("default English locale parses relative dates, month/year, and explicit hours", () => {
  const yesterday = parseTemporalQuery("notes from yesterday", REF_DATE, {});
  assert.ok(yesterday);
  assert.equal(yesterday.locale, "en");
  assertStartOfDay(yesterday.startDate, 2026, 3, 14);
  assert.equal(yesterday.cleanedQuery, "notes from");

  const lastWeek = parseTemporalQuery("decisions last week", REF_DATE, {});
  assert.ok(lastWeek);
  assert.equal(lastWeek.locale, "en");
  assert.ok(lastWeek.startDate);
  assert.equal(lastWeek.startDate.getHours(), 0);
  assert.equal(lastWeek.startDate.getMinutes(), 0);
  assert.equal(lastWeek.startDate.getSeconds(), 0);
  assert.equal(lastWeek.startDate.getMilliseconds(), 0);
  assert.ok(lastWeek.startDate.getTime() < REF_DATE.getTime());

  const march = parseTemporalQuery("release March 2026", REF_DATE, {});
  assert.ok(march);
  assert.ok(march.startDate);
  assert.equal(march.startDate.getFullYear(), 2026);
  assert.equal(march.startDate.getMonth(), 2);
  assert.equal(march.startDate.getHours(), 0);
  assert.equal(march.startDate.getMinutes(), 0);

  const morning = parseTemporalQuery("5 am meeting", REF_DATE, {});
  assert.ok(morning);
  assert.ok(morning.startDate);
  assert.equal(morning.startDate.getHours(), 5);
  assert.equal(morning.startDate.getMinutes(), 0);
  assert.equal(morning.cleanedQuery, "meeting");

  const withHour = parseTemporalQuery("yesterday at 3pm standup", REF_DATE, {});
  assert.ok(withHour);
  assert.ok(withHour.startDate);
  assert.equal(withHour.startDate.getFullYear(), 2026);
  assert.equal(withHour.startDate.getMonth(), 3);
  assert.equal(withHour.startDate.getDate(), 14);
  assert.equal(withHour.startDate.getHours(), 15);
  assert.equal(withHour.startDate.getMinutes(), 0);
});

test("German locale parses valid temporal expressions with day-boundary snapping and hour preservation", () => {
  const deEnv = { MEMORY_LANGUAGE: "de" };

  const heute = parseTemporalQuery("Notizen von heute", REF_DATE, deEnv);
  assert.ok(heute);
  assert.equal(heute.locale, "de");
  assertStartOfDay(heute.startDate, 2026, 3, 15);

  const gestern = parseTemporalQuery("Was haben wir gestern entschieden?", REF_DATE, deEnv);
  assert.ok(gestern);
  assertStartOfDay(gestern.startDate, 2026, 3, 14);

  const vorgestern = parseTemporalQuery("Meeting vorgestern", REF_DATE, deEnv);
  assert.ok(vorgestern);
  assertStartOfDay(vorgestern.startDate, 2026, 3, 13);

  const letzteWoche = parseTemporalQuery("Fortschritt letzte Woche", REF_DATE, deEnv);
  assert.ok(letzteWoche);
  assert.ok(letzteWoche.startDate);
  assert.equal(letzteWoche.startDate.getHours(), 0);
  assert.equal(letzteWoche.startDate.getMinutes(), 0);
  assert.equal(letzteWoche.startDate.getSeconds(), 0);
  assert.equal(letzteWoche.startDate.getMilliseconds(), 0);
  assert.ok(letzteWoche.startDate.getTime() < REF_DATE.getTime());

  const vor3Tagen = parseTemporalQuery("Deploy vor 3 Tagen", REF_DATE, deEnv);
  assert.ok(vor3Tagen);
  assertStartOfDay(vor3Tagen.startDate, 2026, 3, 12);

  // Explicit hour expression must preserve exact timestamp (not snap to 00:00:00)
  const vor3Stunden = parseTemporalQuery("Fehler vor 3 Stunden", REF_DATE, deEnv);
  assert.ok(vor3Stunden);
  assert.ok(vor3Stunden.startDate);
  assert.equal(vor3Stunden.startDate.getFullYear(), 2026);
  assert.equal(vor3Stunden.startDate.getMonth(), 3);
  assert.equal(vor3Stunden.startDate.getDate(), 15);
  assert.equal(vor3Stunden.startDate.getHours(), 11);
  assert.equal(vor3Stunden.startDate.getMinutes(), 30);

  const am10Maerz = parseTemporalQuery("Protokoll am 10. März 2026", REF_DATE, deEnv);
  assert.ok(am10Maerz);
  assertStartOfDay(am10Maerz.startDate, 2026, 2, 10);

  // DD.MM.YYYY must parse as March 10 (not October 3)
  const numericDe = parseTemporalQuery("Release 10.03.2026", REF_DATE, deEnv);
  assert.ok(numericDe);
  assertStartOfDay(numericDe.startDate, 2026, 2, 10);

  // Day-level range snaps startDate to 00:00:00.000 and endDate to 23:59:59.999
  const range = parseTemporalQuery("Sprint von Montag bis Freitag", REF_DATE, deEnv);
  assert.ok(range);
  assert.ok(range.startDate);
  assert.ok(range.endDate);
  assert.equal(range.startDate.getDay(), 1);
  assert.equal(range.startDate.getHours(), 0);
  assert.equal(range.startDate.getMinutes(), 0);
  assert.equal(range.startDate.getSeconds(), 0);
  assert.equal(range.startDate.getMilliseconds(), 0);
  assert.equal(range.endDate.getDay(), 5);
  assertEndOfDay(range.endDate);

  // Explicit weekday forms remain valid
  for (const expr of ["am Do meeting", "Donnerstag Besprechung", "letzten Do"]) {
    const parsed = parseTemporalQuery(expr, REF_DATE, deEnv);
    assert.ok(parsed, `expected "${expr}" to parse`);
    assert.ok(parsed.startDate);
    assert.equal(parsed.startDate.getDay(), 4);
    assert.equal(parsed.startDate.getHours(), 0);
  }

  // Unambiguous clock times remain valid in de
  const time530 = parseTemporalQuery("5:30 am Alarm", REF_DATE, deEnv);
  assert.ok(time530?.startDate);
  assert.equal(time530.startDate.getHours(), 5);
  assert.equal(time530.startDate.getMinutes(), 30);

  const time5amDots = parseTemporalQuery("5 a.m. Alarm", REF_DATE, deEnv);
  assert.ok(time5amDots?.startDate);
  assert.equal(time5amDots.startDate.getHours(), 5);
  assert.equal(time5amDots.startDate.getMinutes(), 0);

  const um5Uhr = parseTemporalQuery("Termin um 5 Uhr", REF_DATE, deEnv);
  assert.ok(um5Uhr?.startDate);
  assert.equal(um5Uhr.startDate.getHours(), 5);
  assert.equal(um5Uhr.startDate.getMinutes(), 0);

  const time1500 = parseTemporalQuery("Termin 15:00", REF_DATE, deEnv);
  assert.ok(time1500?.startDate);
  assert.equal(time1500.startDate.getHours(), 15);
  assert.equal(time1500.startDate.getMinutes(), 0);
});

test("false-positive guards block mid-word slices, bare meridiems, and bare short weekdays across locales", () => {
  const deEnv = { MEMORY_LANGUAGE: "de" };

  // Guard 1: mid-word Latin/Cyrillic slice ("In 2025 h" inside "haben")
  assert.equal(
    parseTemporalQuery("In 2025 haben wir begonnen.", REF_DATE, deEnv),
    null,
  );
  assert.equal(
    parseTemporalQuery("In 2024 haben wir das gebaut.", REF_DATE, deEnv),
    null,
  );

  // Guard 3: bare <num> am in de, and bare <num> [ap] across all locales
  assert.equal(parseTemporalQuery("5 am Stück", REF_DATE, deEnv), null);
  assert.equal(parseTemporalQuery("2 am Tag", REF_DATE, deEnv), null);
  assert.equal(parseTemporalQuery("10 am Anfang", REF_DATE, deEnv), null);
  assert.equal(
    parseTemporalQuery("Tabelle 5 p Wert < 0.05", REF_DATE, deEnv),
    null,
  );
  assert.equal(parseTemporalQuery("Abschnitt 3 a", REF_DATE, deEnv), null);
  assert.equal(
    parseTemporalQuery("Table 5 p value < 0.05", REF_DATE, {}),
    null,
  );
  assert.equal(parseTemporalQuery("Section 3 a", REF_DATE, {}), null);

  // Guard 2: bare 1-2 letter weekday abbreviations in de
  assert.equal(
    parseTemporalQuery("do we have notes on Docker", REF_DATE, deEnv),
    null,
  );
  assert.equal(
    parseTemporalQuery("So funktioniert das Caching", REF_DATE, deEnv),
    null,
  );
  assert.equal(
    parseTemporalQuery("(so) funktioniert das", REF_DATE, deEnv),
    null,
  );

  // Subsequent valid date survives after bare "So," is filtered out
  const soGestern = parseTemporalQuery(
    "So, was haben wir gestern besprochen?",
    REF_DATE,
    deEnv,
  );
  assert.ok(soGestern);
  assert.equal(soGestern.matchedText, "gestern");
  assert.equal(soGestern.cleanedQuery, "So, was haben wir besprochen?");
  assertStartOfDay(soGestern.startDate, 2026, 3, 14);

  // Guard 2 across nl, sv, ru, uk (with trailing dot / diacritics / Cyrillic)
  const nlEnv = { MEMORY_LANGUAGE: "nl" };
  assert.equal(parseTemporalQuery("zo. werkt het", REF_DATE, nlEnv), null);
  assert.equal(parseTemporalQuery("do. something", REF_DATE, nlEnv), null);
  const nlValid = parseTemporalQuery("gisteren was het goed", REF_DATE, nlEnv);
  assert.ok(nlValid);
  assert.equal(nlValid.matchedText, "gisteren");
  assertStartOfDay(nlValid.startDate, 2026, 3, 14);

  const svEnv = { MEMORY_LANGUAGE: "sv" };
  assert.equal(parseTemporalQuery("må bra", REF_DATE, svEnv), null);
  assert.equal(parseTemporalQuery("lö test", REF_DATE, svEnv), null);

  for (const lang of ["ru", "uk"]) {
    const env = { MEMORY_LANGUAGE: lang };
    assert.equal(parseTemporalQuery("пн, тест", REF_DATE, env), null);
    assert.equal(parseTemporalQuery("пн. тест", REF_DATE, env), null);
  }

  // Non-Latin explicit 2-char weekday ("周一") MUST be preserved in zh
  const zhResult = parseTemporalQuery("周一会议", REF_DATE, {
    MEMORY_LANGUAGE: "zh",
  });
  assert.ok(zhResult);
  assert.equal(zhResult.locale, "zh");
  assert.equal(zhResult.matchedText, "周一");
  assert.equal(zhResult.cleanedQuery, "会议");
  assert.ok(zhResult.startDate);
  assert.equal(zhResult.startDate.getHours(), 0);
  assert.equal(zhResult.startDate.getMinutes(), 0);
});

test("handleRecall end-to-end uses MEMORY_LANGUAGE=de for Time Tunnel without false-positive date filters", async () => {
  const previousLang = process.env.MEMORY_LANGUAGE;
  process.env.MEMORY_LANGUAGE = "de";
  const db = createTestDb();
  try {
    const now = new Date();
    const localYesterdayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - 1,
      0,
      0,
      0,
      0,
    );
    const toSqliteUtc = (d: Date): string =>
      d.toISOString().slice(0, 19).replace("T", " ");

    // 00:05 local calendar yesterday: included ONLY when gestern snaps to 00:00:00
    const yesterdayMorning = toSqliteUtc(
      new Date(localYesterdayStart.getTime() + 5 * 60 * 1000),
    );
    const fiveDaysAgo = toSqliteUtc(
      new Date(localYesterdayStart.getTime() - 4 * 24 * 60 * 60 * 1000),
    );

    const insert = db.prepare(`
      INSERT INTO memories(id, content, tags, importance, created_at, last_accessed)
      VALUES (?, ?, '[]', 0.5, ?, ?)
    `);
    insert.run(
      "yesterday-meeting",
      "Gestern früh haben wir die Architektur besprochen.",
      yesterdayMorning,
      yesterdayMorning,
    );
    insert.run(
      "old-meeting",
      "Letzten Monat haben wir die Architektur besprochen.",
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insert.run(
      "caching-note",
      "So funktioniert das Caching für Embeddings lokal.",
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insert.run(
      "project-start",
      "In 2025 haben wir begonnen das Speichermodell zu bauen.",
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insert.run(
      "streak-note",
      "Wir haben 5 am Stück ohne Fehler verarbeitet.",
      fiveDaysAgo,
      fiveDaysAgo,
    );

    const embedder = { embed: async () => new Array(384).fill(0) };

    const yesterdayRecall = await handleRecall(db, embedder, {
      query: "Was haben wir gestern besprochen?",
      limit: 5,
      json: true,
      debug: true,
    });
    assert.equal(yesterdayRecall.isError, undefined);
    const yesterdayPayload = JSON.parse(yesterdayRecall.content[0].text);
    assert.deepEqual(
      yesterdayPayload.results.map((item: any) => item.id),
      ["yesterday-meeting"],
    );
    assert.ok(
      yesterdayPayload.debug.some((line: string) =>
        line.includes("Time Tunnel (de): Parsed start date:"),
      ),
    );

    for (const [query, expectedId] of [
      ["So funktioniert das Caching", "caching-note"],
      ["In 2025 haben wir begonnen.", "project-start"],
      ["5 am Stück", "streak-note"],
    ] as const) {
      const res = await handleRecall(db, embedder, {
        query,
        limit: 5,
        json: true,
        debug: true,
      });
      assert.equal(res.isError, undefined);
      const payload = JSON.parse(res.content[0].text);
      assert.ok(
        payload.results.some((item: any) => item.id === expectedId),
        `expected "${query}" to find "${expectedId}" without false-positive date filter`,
      );
      assert.equal(
        payload.debug.some((line: string) => line.includes("Time Tunnel (")),
        false,
        `expected "${query}" not to trigger Time Tunnel`,
      );
    }

    // Explicit ISO startDate works regardless of MEMORY_LANGUAGE=de
    const explicitIso = await handleRecall(db, embedder, {
      query: "Architektur besprochen",
      startDate: localYesterdayStart.toISOString(),
      limit: 5,
      json: true,
      debug: true,
    });
    const isoPayload = JSON.parse(explicitIso.content[0].text);
    assert.deepEqual(
      isoPayload.results.map((item: any) => item.id),
      ["yesterday-meeting"],
    );
    assert.equal(
      isoPayload.debug.some((line: string) => line.includes("Time Tunnel (")),
      false,
    );
  } finally {
    db.close();
    if (previousLang === undefined) {
      delete process.env.MEMORY_LANGUAGE;
    } else {
      process.env.MEMORY_LANGUAGE = previousLang;
    }
  }
});
