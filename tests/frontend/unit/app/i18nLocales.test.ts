import { readdirSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

import en from "../../../../src/i18n/locales/en";
import zh from "../../../../src/i18n/locales/zh";
import hi from "../../../../src/i18n/locales/hi";
import id from "../../../../src/i18n/locales/id";
import ja from "../../../../src/i18n/locales/ja";
import de from "../../../../src/i18n/locales/de";
import fr from "../../../../src/i18n/locales/fr";
import ko from "../../../../src/i18n/locales/ko";
import es from "../../../../src/i18n/locales/es";
import pt from "../../../../src/i18n/locales/pt";
import ru from "../../../../src/i18n/locales/ru";
import ar from "../../../../src/i18n/locales/ar";

type TranslationValue = string | string[] | { [key: string]: TranslationValue };
type TranslationMap = Record<string, TranslationValue>;

function collectKeys(value: TranslationMap, prefix = ""): Set<string> {
  const keys = new Set<string>();

  for (const [key, child] of Object.entries(value)) {
    const nextPrefix = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string" || Array.isArray(child)) {
      keys.add(nextPrefix);
    } else {
      for (const childKey of collectKeys(child, nextPrefix)) {
        keys.add(childKey);
      }
    }
  }

  return keys;
}

// English connector guides are the Markdown files the server sends with each loader;
// the other locales translate them under loader.<type>.authInstructions.
const GUIDE_KEY = /^loader\.[^.]+\.authInstructions$/;
const withoutGuides = (keys: Set<string>) => new Set([...keys].filter(key => !GUIDE_KEY.test(key)));
const guideKeys = (keys: Set<string>) => [...keys].filter(key => GUIDE_KEY.test(key)).sort();
// Russian plurals need _few and _many besides English's _one/_other.
const withoutRussianPluralForms = (keys: Set<string>) =>
  new Set([...keys].filter(key => !/_(few|many)$/.test(key)));
const GUIDE_DIR = join(__dirname, "../../../../py-src/data_formulator/data_loader/guides");
const MARKDOWN_GUIDES = readdirSync(GUIDE_DIR).filter(file => file.endsWith(".md"))
  .map(file => `loader.${file.slice(0, -3)}.authInstructions`).sort();

describe("i18n locale bundles", () => {
  it("keeps Simplified Chinese translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(zh))).toEqual(collectKeys(en));
  });

  it("keeps Hindi translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(hi))).toEqual(collectKeys(en));
  });

  it("keeps Indonesian translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(id))).toEqual(collectKeys(en));
  });

  it("keeps Japanese translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(ja))).toEqual(collectKeys(en));
  });

  it("keeps German translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(de))).toEqual(collectKeys(en));
  });

  it("keeps French translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(fr))).toEqual(collectKeys(en));
  });

  it("keeps Korean translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(ko))).toEqual(collectKeys(en));
  });

  it("keeps Spanish translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(es))).toEqual(collectKeys(en));
  });

  it("keeps Portuguese translation keys aligned with English", () => {
    expect(withoutGuides(collectKeys(pt))).toEqual(collectKeys(en));
  });

  it("keeps Russian translation keys aligned with English", () => {
    expect(withoutRussianPluralForms(withoutGuides(collectKeys(ru)))).toEqual(collectKeys(en));
  });

  it("gives Russian every plural form i18next selects", () => {
    const keys = collectKeys(ru);
    for (const key of [...collectKeys(en)].filter(key => key.endsWith("_one"))) {
      const base = key.slice(0, -"_one".length);
      for (const form of ["_one", "_few", "_many", "_other"]) {
        expect(keys.has(base + form), base + form).toBe(true);
      }
    }
  });

  it("keeps Arabic keys aligned with English and includes every Arabic plural form", () => {
    const expected = collectKeys(en);
    // Some English singulars use the unsuffixed key, so start from _other.
    for (const key of [...expected].filter(key => key.endsWith("_other"))) {
      const base = key.slice(0, -"_other".length);
      for (const form of ["zero", "one", "two", "few", "many", "other"]) {
        expected.add(base + "_" + form);
      }
    }
    expect(withoutGuides(collectKeys(ar))).toEqual(expected);
  });

  it("translates every connector setup guide in each locale", () => {
    for (const locale of [zh, hi, id, ja, de, fr, ko, es, pt, ru, ar]) {
      expect(guideKeys(collectKeys(locale))).toEqual(MARKDOWN_GUIDES);
    }
  });
});
