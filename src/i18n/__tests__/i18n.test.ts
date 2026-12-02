import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ensureLocaleLoaded,
  getLocale,
  translate,
  useLocaleStore,
} from '@/i18n';
import {
  isLocale,
  LOCALES,
  LOCALE_LABELS,
  type Locale,
} from '@/i18n/locales';
import { zhCN } from '@/i18n/zh-CN';
import { zhTW } from '@/i18n/zh-TW';
import { ja } from '@/i18n/ja';
import { ko } from '@/i18n/ko';
import { formatRelativeAge } from '@/utils/outputsBrowser';
import { AccountStorageUnavailableError } from '@/utils/accountState';

const NON_EN_LOCALES: Locale[] = ['zh-CN', 'zh-TW', 'ja', 'ko'];

// Dictionaries are fetched per locale rather than bundled, so a test that reads
// one has to wait for it the way the app does.
beforeAll(async () => {
  await Promise.all(NON_EN_LOCALES.map((locale) => ensureLocaleLoaded(locale)));
});

// Keys in source order, including any duplicates — the whole point of reading
// the file rather than the evaluated object.
function readDictionaryKeys(locale: Locale): string[] {
  const source = readFileSync(
    resolve(process.cwd(), `src/i18n/${locale}.ts`),
    'utf8',
  );
  const entry = /^ {2}('|")((?:\\.|(?!\1).)*)\1\s*:/gm;
  return [...source.matchAll(entry)].map(([, , key]) =>
    key.replace(/\\(['"\\])/g, '$1'),
  );
}

// Every string literal handed to t() across the app, with the file:line it came
// from. Only literal calls are visible here — a handful of sites translate a
// runtime value (`t(action.label)`), and those keys can't be checked statically.
function readSourceTranslationKeys(): Map<string, string> {
  const root = resolve(process.cwd(), 'src');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !f.includes('__tests__') && !f.startsWith('i18n/'));

  // `\bt(` with a quoted first argument. The word boundary keeps `format(`,
  // `useEffect(` and friends from matching.
  const call = /\bt\(\s*('|")((?:\\.|(?!\1).)*)\1/g;
  const found = new Map<string, string>();
  for (const file of files) {
    const source = readFileSync(resolve(root, file), 'utf8');
    for (const match of source.matchAll(call)) {
      const key = match[2].replace(/\\(['"\\])/g, '$1');
      if (found.has(key)) continue;
      const line = source.slice(0, match.index).split('\n').length;
      found.set(key, `src/${file}:${line}`);
    }
  }
  return found;
}

describe('i18n', () => {
  it('declares labels for every supported locale', () => {
    for (const locale of LOCALES) {
      expect(LOCALE_LABELS[locale]).toBeTruthy();
      expect(isLocale(locale)).toBe(true);
    }
  });

  it('translates an English key into every non-English locale', () => {
    for (const locale of NON_EN_LOCALES) {
      expect(translate('Outputs', locale)).not.toBe('Outputs');
      expect(translate('Load Workflow', locale)).not.toBe('Load Workflow');
    }
  });

  it('interpolates {param} placeholders', () => {
    const result = translate('{count} run', 'zh-CN', { count: 3 });
    expect(result).toContain('3');
    expect(result).not.toContain('{count}');
  });

  it('falls back to the English key when a translation is missing', () => {
    expect(translate('A string that has no translation anywhere', 'zh-CN'))
      .toBe('A string that has no translation anywhere');
  });

  it('answers in English until a dictionary has arrived, without warning about it', async () => {
    const warnings: unknown[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      // A locale nothing has loaded yet behaves exactly like a missing key:
      // the English source string. Reporting every string in the app as
      // untranslated for the moment a dictionary is in flight would drown the
      // warning that means something.
      expect(translate('Outputs', 'ko-unloaded' as Locale)).toBe('Outputs');
      expect(warnings).toEqual([]);
    } finally {
      console.warn = warn;
    }
  });

  it('keeps the locale switchable and persisted', () => {
    const initial = useLocaleStore.getState().locale;
    useLocaleStore.getState().setLocale('zh-CN');
    expect(useLocaleStore.getState().locale).toBe('zh-CN');
    expect(getLocale()).toBe('zh-CN');
    // Restore so other tests keep their default.
    useLocaleStore.getState().setLocale(initial);
    expect(useLocaleStore.getState().locale).toBe(initial);
  });

  it('has no duplicate keys in any dictionary', () => {
    // Must read the source text, not Object.keys(): a duplicated key collapses
    // when the object literal is evaluated, so an in-memory check can never
    // fail and would silently pass a dictionary with a shadowed entry.
    for (const name of NON_EN_LOCALES) {
      const keys = readDictionaryKeys(name);
      const seen = new Set<string>();
      const duplicates = keys.filter((key) => {
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      });
      expect(duplicates, `${name} has duplicate keys: ${duplicates.join(', ')}`)
        .toEqual([]);
    }
  });

  it('translates every string the app passes to t()', () => {
    // The guard against silent drift. Two ways this fails:
    //   - a new t('...') string was added without dictionary entries, so it
    //     renders English in every locale;
    //   - an existing English string was reworded, which changes the key and
    //     silently unhooks all four translations at once.
    // Either way the UI degrades to English with only a console warning at
    // runtime, so it has to be caught here.
    const sourceKeys = readSourceTranslationKeys();
    const translated = new Set(readDictionaryKeys('zh-CN'));
    const untranslated = [...sourceKeys]
      .filter(([key]) => !translated.has(key))
      .map(([key, where]) => `${where}  t(${JSON.stringify(key)})`);

    expect(
      untranslated,
      `${untranslated.length} string(s) reach t() with no dictionary entry. ` +
        'Add them to all four dictionaries in src/i18n/, or revert the English ' +
        'wording change that orphaned them:\n' + untranslated.join('\n'),
    ).toEqual([]);
  });

  it('translates every error the auth store sets, which AuthGate renders through t()', () => {
    // Set as data and translated at render time, so the t() scan above can't see them.
    const source = readFileSync(resolve(process.cwd(), 'src/hooks/useAuth.ts'), 'utf8');
    const errors = [...source.matchAll(/\berror: '([^']+)'/g)].map((match) => match[1]);
    expect(errors.length).toBeGreaterThan(0);
    for (const locale of NON_EN_LOCALES) {
      const keys = new Set(readDictionaryKeys(locale));
      expect(errors.filter((error) => !keys.has(error)), locale).toEqual([]);
    }
  });

  it('translates the account storage error the sign-in screen shows', () => {
    // Its text comes from an Error message, so neither scan above sees it.
    const message = new AccountStorageUnavailableError().message;
    for (const locale of NON_EN_LOCALES) {
      expect(translate(message, locale), locale).not.toBe(message);
    }
  });

  it('has no entry the app can no longer reach', () => {
    // The other direction of the drift guard above. A key whose last caller was
    // deleted stays in all four dictionaries for ever, since nothing checks it:
    // eleven had accumulated that way. Only a string that appears NOWHERE in
    // src counts as dead — several keys are handed to t() as a variable
    // (`t(row.label)`), so a literal-call scan alone would delete live ones.
    const root = resolve(process.cwd(), 'src');
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => !file.startsWith('i18n/'))
      .map((file) => readFileSync(resolve(root, file), 'utf8'));

    // Built at runtime by formatRelativeAge, so they appear in no source file.
    const runtimeBuilt = /^\{count\} (minute|hour|day|week|month|year)s? ago$/;

    // A key is matched against the source as written there, which means both
    // its bare form and the form a quote forces: `it's` is `it\'s` inside a
    // single-quoted call, and a bare substring search called such a key dead
    // while it was being used two lines away.
    const asWritten = (key: string) => [
      key,
      key.replace(/'/g, "\\'"),
      key.replace(/"/g, '\\"'),
    ];
    const dead = readDictionaryKeys('zh-CN').filter(
      (key) =>
        !runtimeBuilt.test(key)
        && !asWritten(key).some((form) => sources.some((source) => source.includes(form))),
    );

    expect(
      dead,
      `${dead.length} dictionary entr(y/ies) no longer appear anywhere in src. ` +
        'Remove them from all four dictionaries:\n' + dead.map((k) => `  ${k}`).join('\n'),
    ).toEqual([]);
  });

  it('defines the same key set in every dictionary', () => {
    // zh-CN is the reference; drift in either direction means some locale
    // silently falls back to English for a string the others translate.
    const reference = readDictionaryKeys('zh-CN');
    const referenceSet = new Set(reference);
    for (const name of NON_EN_LOCALES.filter((l) => l !== 'zh-CN')) {
      const keys = new Set(readDictionaryKeys(name));
      const missing = reference.filter((key) => !keys.has(key));
      const extra = [...keys].filter((key) => !referenceSet.has(key));
      expect(missing, `${name} is missing keys`).toEqual([]);
      expect(extra, `${name} has keys zh-CN lacks`).toEqual([]);
    }
  });

  it('translates the relative-age keys formatRelativeAge builds at runtime', () => {
    // formatRelativeAge assembles its keys as `{count} ${unit}(s) ago`, so no
    // full key ever appears literally in the source and the t()-literal scan
    // above can't see them. This drives the real producer across every unit
    // and locale: a missing dictionary entry falls back to English, whose
    // Latin letters no CJK/KR translation of these strings contains.
    const initial = useLocaleStore.getState().locale;
    const now = 1_000_000_000_000;
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    const elapsed: Array<[string, number]> = [
      ['minute', minute], ['minutes', 4 * minute],
      ['hour', hour], ['hours', 4 * hour],
      ['day', 25 * hour], ['days', 4 * day],
      ['week', 8 * day], ['weeks', 21 * day],
      ['month', 42 * day], ['months', 100 * day],
      ['year', 400 * day], ['years', 800 * day],
    ];
    try {
      for (const locale of NON_EN_LOCALES) {
        useLocaleStore.getState().setLocale(locale);
        for (const [unit, ms] of elapsed) {
          const rendered = formatRelativeAge(now - ms, now);
          expect(
            rendered && !/[a-z]/i.test(rendered),
            `${locale} fell back to English for the "${unit}" key: "${rendered}"`,
          ).toBe(true);
        }
      }
    } finally {
      useLocaleStore.getState().setLocale(initial);
    }
  });

  it('preserves every {param} placeholder from the English key', () => {
    // The key is the English source string, so it defines which placeholders
    // must survive translation. A dropped one renders as a blank in the UI; an
    // invented one renders literally, since interpolate() leaves it untouched.
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const dictionaries: Array<[string, Record<string, string>]> = [
      ['zh-CN', zhCN],
      ['zh-TW', zhTW],
      ['ja', ja],
      ['ko', ko],
    ];
    for (const [name, dictionary] of dictionaries) {
      for (const [key, value] of Object.entries(dictionary)) {
        expect(placeholders(value), `${name} placeholder mismatch for "${key}"`)
          .toEqual(placeholders(key));
      }
    }
  });
});
