import * as SecureStore from 'expo-secure-store';

export interface ApiKeysMap {
  openrouter: string;
  gemini: string;
  mistral: string;
  groq: string;
}

export type DataSourceMode = 'xdrip_http' | 'direct_broadcast';

export interface AppSettings {
  dataSource: DataSourceMode;
  xdripUrl: string;
  targetMinMmol: number;
  targetMaxMmol: number;
  gramsPerXe: number;
  pollIntervalSec: number;
  insulinSensitivity: number;
  insulinDurationHours: number;
  autoMonthlyExportEnabled: boolean;
  autoMonthlyExportDay: number;
  lastAutoExportMonth: string;
  lastAutoExportPath: string;
  autoCorrectForecast: boolean;
  autoCorrectResetTs: number;
}

const KEYS = {
  openrouter: 'sidrip_key_openrouter',
  gemini: 'sidrip_key_gemini',
  mistral: 'sidrip_key_mistral',
  groq: 'sidrip_key_groq',
  settings: 'sidrip_app_settings_v1',
};

export const DEFAULT_SETTINGS: AppSettings = {
  dataSource: 'xdrip_http',
  xdripUrl: 'http://127.0.0.1:17580',
  targetMinMmol: 3.9,
  targetMaxMmol: 10.0,
  gramsPerXe: 10,
  pollIntervalSec: 15,
  insulinSensitivity: 2.0,
  insulinDurationHours: 4,
  autoMonthlyExportEnabled: true,
  autoMonthlyExportDay: 1,
  lastAutoExportMonth: '',
  lastAutoExportPath: '',
  autoCorrectForecast: true,
  autoCorrectResetTs: 0,
};

export async function loadApiKeys(): Promise<ApiKeysMap> {
  const [openrouter, gemini, mistral, groq] = await Promise.all([
    SecureStore.getItemAsync(KEYS.openrouter).catch(() => null),
    SecureStore.getItemAsync(KEYS.gemini).catch(() => null),
    SecureStore.getItemAsync(KEYS.mistral).catch(() => null),
    SecureStore.getItemAsync(KEYS.groq).catch(() => null),
  ]);
  return {
    openrouter: openrouter ?? '',
    gemini: gemini ?? '',
    mistral: mistral ?? '',
    groq: groq ?? '',
  };
}

export async function saveApiKey(provider: keyof ApiKeysMap, value: string): Promise<void> {
  const trimmed = value.trim();
  if (!trimmed) {
    await SecureStore.deleteItemAsync(KEYS[provider]).catch(() => {});
    return;
  }
  await SecureStore.setItemAsync(KEYS[provider], trimmed);
}

export async function loadAppSettings(): Promise<AppSettings> {
  try {
    const raw = await SecureStore.getItemAsync(KEYS.settings);
    if (!raw) return DEFAULT_SETTINGS;
    const p = JSON.parse(raw) as Partial<AppSettings>;
    return {
      dataSource: p.dataSource === 'direct_broadcast' ? 'direct_broadcast' : 'xdrip_http',
      xdripUrl: typeof p.xdripUrl === 'string' && p.xdripUrl.trim() ? p.xdripUrl.trim() : DEFAULT_SETTINGS.xdripUrl,
      targetMinMmol: Number.isFinite(Number(p.targetMinMmol)) ? Number(p.targetMinMmol) : DEFAULT_SETTINGS.targetMinMmol,
      targetMaxMmol: Number.isFinite(Number(p.targetMaxMmol)) ? Number(p.targetMaxMmol) : DEFAULT_SETTINGS.targetMaxMmol,
      gramsPerXe: Number(p.gramsPerXe) === 12 ? 12 : 10,
      pollIntervalSec: Math.max(5, Number(p.pollIntervalSec) || DEFAULT_SETTINGS.pollIntervalSec),
      insulinSensitivity: Math.max(0.5, Math.min(10, Number(p.insulinSensitivity) || DEFAULT_SETTINGS.insulinSensitivity)),
      insulinDurationHours: Math.max(2, Math.min(8, Number(p.insulinDurationHours) || DEFAULT_SETTINGS.insulinDurationHours)),
      autoMonthlyExportEnabled: typeof p.autoMonthlyExportEnabled === 'boolean' ? p.autoMonthlyExportEnabled : DEFAULT_SETTINGS.autoMonthlyExportEnabled,
      autoMonthlyExportDay: Math.max(1, Math.min(28, Math.round(Number(p.autoMonthlyExportDay) || DEFAULT_SETTINGS.autoMonthlyExportDay))),
      lastAutoExportMonth: typeof p.lastAutoExportMonth === 'string' && /^\d{4}-\d{2}$/.test(p.lastAutoExportMonth) ? p.lastAutoExportMonth : '',
      lastAutoExportPath: typeof p.lastAutoExportPath === 'string' ? p.lastAutoExportPath : '',
      autoCorrectForecast: typeof p.autoCorrectForecast === 'boolean' ? p.autoCorrectForecast : DEFAULT_SETTINGS.autoCorrectForecast,
      autoCorrectResetTs: Number.isFinite(Number(p.autoCorrectResetTs)) && Number(p.autoCorrectResetTs) > 0 ? Number(p.autoCorrectResetTs) : 0,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function saveAppSettings(settings: AppSettings): Promise<void> {
  await SecureStore.setItemAsync(KEYS.settings, JSON.stringify(settings));
}
