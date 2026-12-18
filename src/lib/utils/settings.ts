import {
  getStoredConfigParts,
  readStoredConfigMetadata,
  updateStoredMetadata,
} from "@/lib/DB/configStorage";

export type AppLanguage =
  | "auto"
  | "zh_CN"
  | "zh_TW"
  | "en";
export type OpenTab = "common" | "bookmark" | "history";
export type DefaultOpen = OpenTab | "last";
export type AppTheme =
  | "default"
  | "ocean"
  | "sunset"
  | "purple"
  | "yellow"
  | "random";

export type BackgroundSettings = {
  enabled: boolean;
  id: string | null;
};

export type UserSettings = {
  defaultOpen: DefaultOpen;
  lastOpenTab: OpenTab;
  defaultBookmarkFolderId: string | null;
  lastBookmarkFolderId: string | null;
  newTabOpen: boolean;
  webPreview: boolean;
  searchBookmarks: boolean;
  searchHistory: boolean;
  recordSearchKeywords: boolean;
  rememberSearchEngineCategory: boolean;
  autoFocusSearch: boolean;
  searchOnly: boolean;
  injectRelatedSearch: boolean;
  language: AppLanguage;
  theme: AppTheme;
  background: BackgroundSettings;
};

export const DEFAULT_SETTINGS: UserSettings = {
  defaultOpen: "common",
  lastOpenTab: "common",
  defaultBookmarkFolderId: null,
  lastBookmarkFolderId: null,
  newTabOpen: false,
  webPreview: false,
  searchBookmarks: true,
  searchHistory: true,
  recordSearchKeywords: true,
  rememberSearchEngineCategory: false,
  autoFocusSearch: false,
  searchOnly: false,
  injectRelatedSearch: true,
  language: "auto",
  theme: "default",
  background: { enabled: false, id: null },
};

export const SETTINGS_KEY = "settings";
const DEFAULT_OPEN_VALUES = ["common", "bookmark", "history", "last"] as const;
const OPEN_TAB_VALUES = ["common", "bookmark", "history"] as const;
const LANGUAGE_VALUES = [
  "auto",
  "zh_CN",
  "zh_TW",
  "en",
] as const;
const THEME_VALUES = [
  "default",
  "ocean",
  "sunset",
  "purple",
  "yellow",
  "random",
] as const;

function isDefaultOpen(
  value: unknown,
): value is DefaultOpen {
  return DEFAULT_OPEN_VALUES.includes(
    value as (typeof DEFAULT_OPEN_VALUES)[number],
  );
}

function isOpenTab(value: unknown): value is OpenTab {
  return OPEN_TAB_VALUES.includes(value as OpenTab);
}

function normalizeBookmarkFolderId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isLanguage(value: unknown): value is AppLanguage {
  return LANGUAGE_VALUES.includes(value as AppLanguage);
}

function isTheme(value: unknown): value is AppTheme {
  return THEME_VALUES.includes(value as AppTheme);
}

function normalizeBackgroundSettings(value: unknown): BackgroundSettings {
  const stored = value && typeof value === "object"
    ? value as {
        enabled?: unknown;
        id?: unknown;
        current?: { id?: unknown };
      }
    : {};
  const id = typeof stored.id === "string" && stored.id
    ? stored.id
    : typeof stored.current?.id === "string" && stored.current.id
      ? stored.current.id
      : null;
  return {
    enabled: stored.enabled === true && id !== null,
    id,
  };
}

async function loadStoredSettings(): Promise<Partial<UserSettings> | undefined> {
  return (await getStoredConfigParts("metadata")).metadata[SETTINGS_KEY] as
    | Partial<UserSettings>
    | undefined;
}

export async function loadSettings(): Promise<UserSettings> {
  const stored = await loadStoredSettings();
  return {
    defaultOpen: isDefaultOpen(stored?.defaultOpen)
      ? stored.defaultOpen
      : DEFAULT_SETTINGS.defaultOpen,
    lastOpenTab: isOpenTab(stored?.lastOpenTab)
      ? stored.lastOpenTab
      : DEFAULT_SETTINGS.lastOpenTab,
    defaultBookmarkFolderId: normalizeBookmarkFolderId(
      stored?.defaultBookmarkFolderId,
    ),
    lastBookmarkFolderId: normalizeBookmarkFolderId(
      stored?.lastBookmarkFolderId,
    ),
    newTabOpen: stored?.newTabOpen ?? DEFAULT_SETTINGS.newTabOpen,
    webPreview: stored?.webPreview === true,
    searchBookmarks:
      stored?.searchBookmarks ?? DEFAULT_SETTINGS.searchBookmarks,
    searchHistory: stored?.searchHistory ?? DEFAULT_SETTINGS.searchHistory,
    recordSearchKeywords:
      stored?.recordSearchKeywords ?? DEFAULT_SETTINGS.recordSearchKeywords,
    rememberSearchEngineCategory:
      stored?.rememberSearchEngineCategory ??
      DEFAULT_SETTINGS.rememberSearchEngineCategory,
    autoFocusSearch:
      stored?.autoFocusSearch ?? DEFAULT_SETTINGS.autoFocusSearch,
    searchOnly: stored?.searchOnly === true,
    injectRelatedSearch:
      stored?.injectRelatedSearch ?? DEFAULT_SETTINGS.injectRelatedSearch,
    language: isLanguage(stored?.language)
      ? stored.language
      : DEFAULT_SETTINGS.language,
    theme: isTheme(stored?.theme) ? stored.theme : DEFAULT_SETTINGS.theme,
    background: normalizeBackgroundSettings(stored?.background),
  };
}

export async function loadAutoFocusSearchSetting(): Promise<boolean> {
  try {
    const metadata = await readStoredConfigMetadata();
    const stored = metadata?.[SETTINGS_KEY];
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
      return DEFAULT_SETTINGS.autoFocusSearch;
    }
    const value = (stored as Partial<UserSettings>).autoFocusSearch;
    return typeof value === "boolean"
      ? value
      : DEFAULT_SETTINGS.autoFocusSearch;
  } catch {
    return DEFAULT_SETTINGS.autoFocusSearch;
  }
}

export async function saveSettings(next: UserSettings): Promise<void> {
  await updateStoredMetadata((metadata) => {
    metadata[SETTINGS_KEY] = next;
  });
}
