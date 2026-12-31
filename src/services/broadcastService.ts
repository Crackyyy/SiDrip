import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';
import { CgmPoint, getCgmHistory, upsertCgmPoints } from '../db/cgmDb';
import { CgmSnapshot } from './xdripService';

export interface BroadcastStatus {
  available: boolean;
  isListening: boolean;
  totalCount: number;
  lastAction: string;
  lastKeys: string;
  lastMmol: string;
  lastTs: number | null;
  lastReceivedAt: number | null;
  recentActions: string;
  lastError: string;
  bufferedCount: number;
}

interface NativeBroadcastPayload {
  entriesJson?: string;
  lastAction?: string;
  lastKeys?: string;
  lastMmol?: string;
  lastTs?: number;
  lastReceivedAt?: number;
  totalCount?: number;
  recentActions?: string;
  lastError?: string;
  isListening?: boolean;
}

interface NativeBroadcastModule {
  getBufferedData(): Promise<NativeBroadcastPayload>;
  clearBufferedData(): Promise<boolean>;
}

const EVENT_NAME = 'SiDripCgmBroadcast';

function getNative(): NativeBroadcastModule | null {
  if (Platform.OS !== 'android') return null;
  const mod = (NativeModules as Record<string, unknown>).SiDripBroadcast as NativeBroadcastModule | undefined;
  if (!mod || typeof mod.getBufferedData !== 'function') return null;
  return mod;
}

export function isBroadcastModuleAvailable(): boolean {
  return getNative() !== null;
}

export const EMPTY_BROADCAST_STATUS: BroadcastStatus = {
  available: false,
  isListening: false,
  totalCount: 0,
  lastAction: '',
  lastKeys: '',
  lastMmol: '',
  lastTs: null,
  lastReceivedAt: null,
  recentActions: '',
  lastError: '',
  bufferedCount: 0,
};

function parseBufferedEntries(rawJson?: string): CgmPoint[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        const r = item as Record<string, unknown>;
        const ts = Number(r.ts);
        const mmol = Number(r.mmol);
        return {
          ts: Math.round(ts),
          mmol: Number(mmol.toFixed(2)),
          direction: String(r.direction ?? 'Flat') || 'Flat',
          source: 'broadcast',
        };
      })
      .filter((p) => Number.isFinite(p.ts) && p.ts > 0 && Number.isFinite(p.mmol) && p.mmol >= 0.1 && p.mmol <= 30)
      .sort((a, b) => a.ts - b.ts);
  } catch {
    return [];
  }
}

export async function syncBroadcastSnapshot(hours = 24): Promise<{
  snapshot: CgmSnapshot;
  imported: number;
  status: BroadcastStatus;
}> {
  const native = getNative();
  if (!native) {
    const history = await getCgmHistory(hours);
    const latest = history[history.length - 1] ?? null;
    const prev = history.length > 1 ? history[history.length - 2] : null;
    return {
      imported: 0,
      status: { ...EMPTY_BROADCAST_STATUS, available: false },
      snapshot: {
        currentMmol: latest?.mmol ?? null,
        deltaMmol: latest && prev ? Number((latest.mmol - prev.mmol).toFixed(1)) : null,
        direction: latest?.direction ?? 'Flat',
        lastTs: latest?.ts ?? null,
        source: latest?.source ?? 'sqlite',
        history,
        offlineFallback: true,
        error: 'Нативный BroadcastReceiver доступен только в установленном APK (Android).',
      },
    };
  }

  try {
    const raw = await native.getBufferedData();
    const entries = parseBufferedEntries(raw.entriesJson);
    let imported = 0;
    if (entries.length > 0) {
      imported = await upsertCgmPoints(entries);
    }
    const history = await getCgmHistory(hours);
    const latest = history[history.length - 1] ?? null;
    const prev = history.length > 1 ? history[history.length - 2] : null;
    const status: BroadcastStatus = {
      available: true,
      isListening: Boolean(raw.isListening),
      totalCount: Number(raw.totalCount ?? 0),
      lastAction: String(raw.lastAction ?? ''),
      lastKeys: String(raw.lastKeys ?? ''),
      lastMmol: String(raw.lastMmol ?? ''),
      lastTs: raw.lastTs && raw.lastTs > 0 ? Number(raw.lastTs) : null,
      lastReceivedAt: raw.lastReceivedAt && raw.lastReceivedAt > 0 ? Number(raw.lastReceivedAt) : null,
      recentActions: String(raw.recentActions ?? ''),
      lastError: String(raw.lastError ?? ''),
      bufferedCount: entries.length,
    };

    const hasIncoming = entries.length > 0 || status.totalCount > 0;
    return {
      imported,
      status,
      snapshot: {
        currentMmol: latest?.mmol ?? null,
        deltaMmol: latest && prev ? Number((latest.mmol - prev.mmol).toFixed(1)) : null,
        direction: latest?.direction ?? 'Flat',
        lastTs: latest?.ts ?? null,
        source: latest?.source ?? (hasIncoming ? 'broadcast' : 'sqlite'),
        history,
        offlineFallback: !hasIncoming,
        error: status.lastError || undefined,
      },
    };
  } catch (err) {
    const history = await getCgmHistory(hours);
    const latest = history[history.length - 1] ?? null;
    const prev = history.length > 1 ? history[history.length - 2] : null;
    const msg = err instanceof Error ? err.message : 'Ошибка чтения буфера Broadcast.';
    return {
      imported: 0,
      status: { ...EMPTY_BROADCAST_STATUS, available: true, lastError: msg },
      snapshot: {
        currentMmol: latest?.mmol ?? null,
        deltaMmol: latest && prev ? Number((latest.mmol - prev.mmol).toFixed(1)) : null,
        direction: latest?.direction ?? 'Flat',
        lastTs: latest?.ts ?? null,
        source: latest?.source ?? 'sqlite',
        history,
        offlineFallback: true,
        error: msg,
      },
    };
  }
}

export function subscribeBroadcastUpdates(onUpdate: () => void): () => void {
  if (!getNative()) return () => {};
  const sub = DeviceEventEmitter.addListener(EVENT_NAME, () => onUpdate());
  return () => sub.remove();
}

export async function clearBroadcastBuffer(): Promise<void> {
  const native = getNative();
  if (!native) return;
  await native.clearBufferedData().catch(() => {});
}
