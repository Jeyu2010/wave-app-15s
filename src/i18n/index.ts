import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { NativeModules } from "react-native";

import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import pt from "./locales/pt.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import zhHans from "./locales/zh-Hans.json";

export const SUPPORTED_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "pt", label: "Português" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh-Hans", label: "简体中文" },
] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number]["code"];

const SUPPORTED = SUPPORTED_LANGUAGES.map((l) => l.code);
const LANGUAGE_STORAGE_KEY = "@wavedepth/language";
const i18n = i18next;

type NativeAsyncStorage = {
  multiGet: (
    keys: string[],
    callback: (
      errors?: unknown[] | null,
      result?: [string, string | null][] | null
    ) => void
  ) => void;
  multiSet: (
    pairs: [string, string][],
    callback?: (errors?: unknown[] | null) => void
  ) => void;
};

function readDeviceLocaleTag(): string {
  const settings = NativeModules.SettingsManager?.settings as
    | { AppleLocale?: string; AppleLanguages?: string[] }
    | undefined;

  const iosLocale = Array.isArray(settings?.AppleLanguages)
    ? settings.AppleLanguages[0]
    : settings?.AppleLocale;

  if (iosLocale) return iosLocale.replace("_", "-");

  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "en";
  }
}

function resolveDeviceLocale(): SupportedLanguage {
  const tag = readDeviceLocaleTag();
  const lower = tag.toLowerCase();
  if (lower.startsWith("zh")) {
    if (lower.includes("hant") || lower.includes("tw") || lower.includes("hk") || lower.includes("mo")) {
      return "en";
    }
    return "zh-Hans";
  }
  const base = lower.split("-")[0];
  return (SUPPORTED as readonly string[]).includes(base)
    ? (base as SupportedLanguage)
    : "en";
}

function getNativeAsyncStorage(): NativeAsyncStorage | null {
  const storage = NativeModules.RNCAsyncStorage as Partial<NativeAsyncStorage> | undefined;
  return typeof storage?.multiGet === "function" &&
    typeof storage?.multiSet === "function"
    ? (storage as NativeAsyncStorage)
    : null;
}

async function readStoredLanguage(): Promise<SupportedLanguage | null> {
  const storage = getNativeAsyncStorage();
  if (!storage) return null;

  return new Promise((resolve) => {
    storage.multiGet([LANGUAGE_STORAGE_KEY], (errors, result) => {
      if (errors?.length) {
        resolve(null);
        return;
      }

      const stored = result?.[0]?.[1] ?? null;
      resolve(
        stored && (SUPPORTED as readonly string[]).includes(stored)
          ? (stored as SupportedLanguage)
          : null
      );
    });
  });
}

async function writeStoredLanguage(code: SupportedLanguage): Promise<void> {
  const storage = getNativeAsyncStorage();
  if (!storage) return;

  return new Promise((resolve) => {
    storage.multiSet([[LANGUAGE_STORAGE_KEY, code]], () => resolve());
  });
}

i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    es: { translation: es },
    fr: { translation: fr },
    pt: { translation: pt },
    ja: { translation: ja },
    ko: { translation: ko },
    "zh-Hans": { translation: zhHans },
  },
  lng: resolveDeviceLocale(),
  fallbackLng: "en",
  interpolation: { escapeValue: false },
  compatibilityJSON: "v4",
  returnNull: false,
});

// Restore a previously chosen language from storage. Done after init so the
// app renders immediately with the device-locale guess and then upgrades.
readStoredLanguage()
  .then((stored) => {
    if (
      stored &&
      stored !== i18n.language
    ) {
      i18n.changeLanguage(stored);
    }
  })
  .catch(() => {});

export async function setLanguage(code: SupportedLanguage): Promise<void> {
  await i18n.changeLanguage(code);
  try {
    await writeStoredLanguage(code);
  } catch {}
}

export default i18n;
