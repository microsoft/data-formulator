// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { en, zh, hi, id, ja, de, fr, ko, es, pt, ru, ar } from './locales';

// NOTE: locale JSON is ingested into the i18next store once, here, at init().
// Adding keys to a locale file requires a full page reload (not just HMR) for
// the running app to pick them up, since HMR won't re-run this init().
const resources = {
  en: { translation: en },
  zh: { translation: zh },
  hi: { translation: hi },
  id: { translation: id },
  ja: { translation: ja },
  de: { translation: de },
  fr: { translation: fr },
  ko: { translation: ko },
  es: { translation: es },
  pt: { translation: pt },
  ru: { translation: ru },
  ar: { translation: ar },
};

export const SUPPORTED_UI_LANGUAGES: readonly string[] = Object.keys(resources);

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false,
    },
    detection: {
      order: ['localStorage', 'navigator'],
      caches: ['localStorage'],
    },
  });

export default i18n;
