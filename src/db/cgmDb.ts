import * as SQLite from 'expo-sqlite';
import * as FileSystem from 'expo-file-system/legacy';
import { strFromU8, unzipSync } from 'fflate';

export interface CgmPoint {
  ts: number;
  mmol: number;
  direction: string;
  source: string;
}

export interface InsulinEntry {
  id: string;
  ts: number;
  units: number;
  note: string;
}

export interface MealForecastEntry {
  id: string;
  ts: number;
  riseMmol: number;
  durationMin: number;
  note: string;
  source: 'ai' | 'manual';
}

const DB_NAME = 'sidrip_diary.db';
const MGDL_TO_MMOL = 18.0182;
const SQLITE_HEADER = 'SQLite format 3';
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

function ensureTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean.length) return new Uint8Array(0);
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const byteLen = Math.floor((clean.length * 3) / 4) - pad;
  const out = new Uint8Array(byteLen);
  let outIdx = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c1 = B64_CHARS.indexOf(clean[i]);
    const c2 = B64_CHARS.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === '=' ? -1 : B64_CHARS.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === '=' ? -1 : B64_CHARS.indexOf(clean[i + 3]);
    const triple = ((c1 & 0x3f) << 18) | ((c2 & 0x3f) << 12) | (((c3 < 0 ? 0 : c3) & 0x3f) << 6) | ((c4 < 0 ? 0 : c4) & 0x3f);
    if (outIdx < byteLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (c3 >= 0 && outIdx < byteLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (c4 >= 0 && outIdx < byteLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b1 << 16) | (b2 << 8) | b3;
    result += B64_CHARS[(triple >> 18) & 0x3f];
    result += B64_CHARS[(triple >> 12) & 0x3f];
    result += i + 1 < bytes.length ? B64_CHARS[(triple >> 6) & 0x3f] : '=';
    result += i + 2 < bytes.length ? B64_CHARS[triple & 0x3f] : '=';
  }
  return result;
}

function startsWithAscii(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function normalizeDirection(raw: unknown): string {
  const s = String(raw ?? '').trim();
  const map: Record<string, string> = {
    '1': 'DoubleUp',
    '2': 'SingleUp',
    '3': 'FortyFiveUp',
    '4': 'Flat',
    '5': 'FortyFiveDown',
    '6': 'SingleDown',
    '7': 'DoubleDown',
  };
  return map[s] ?? (s || 'Flat');
}

function toTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function parseJsonToPoints(rawText: string): CgmPoint[] {
  const parsed: unknown = JSON.parse(rawText);
  let list: unknown[] = [];
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.entries)) list = obj.entries;
    else if (Array.isArray(obj.bgReadings)) list = obj.bgReadings;
    else if (Array.isArray(obj.sgv)) list = obj.sgv;
    else if (Array.isArray(obj.data)) list = obj.data;
  }

  const points: CgmPoint[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const ts = toTimestampMs(item.date ?? item.timestamp ?? item.ts ?? item.dateString ?? item.sysTime);
    const mmolRaw = item.mmol;
    const mgdlRaw = item.sgv ?? item.mgdl ?? item.calculated_value ?? item.value;
    let mmol = NaN;
    if (typeof mmolRaw === 'number' && Number.isFinite(mmolRaw)) mmol = mmolRaw;
    else if (typeof mmolRaw === 'string' && mmolRaw.trim()) {
      const n = Number(mmolRaw.trim().replace(',', '.'));
      if (Number.isFinite(n)) mmol = n;
    } else if (typeof mgdlRaw === 'number' && Number.isFinite(mgdlRaw)) mmol = mgdlRaw > 35 ? mgdlRaw / MGDL_TO_MMOL : mgdlRaw;
    else if (typeof mgdlRaw === 'string' && mgdlRaw.trim()) {
      const n = Number(mgdlRaw.trim().replace(',', '.'));
      if (Number.isFinite(n)) mmol = n > 35 ? n / MGDL_TO_MMOL : n;
    }
    if (Number.isFinite(ts) && ts > 0 && Number.isFinite(mmol) && mmol > 0 && mmol <= 35) {
      points.push({
        ts: Math.round(ts),
        mmol: Number(mmol.toFixed(2)),
        direction: normalizeDirection(item.direction ?? item.slopeName ?? item.slope_name),
        source: 'import',
      });
    }
  }
  return points;
}

async function extractPointsFromSqliteBytes(bytes: Uint8Array): Promise<CgmPoint[]> {
  const base = FileSystem.documentDirectory ?? FileSystem.cacheDirectory;
  if (!base) throw new Error('Файловый каталог недоступен.');
  const sqliteDir = `${ensureTrailingSlash(base)}SQLite/`;
  await FileSystem.makeDirectoryAsync(sqliteDir, { intermediates: true });
  const tempDbName = `xdrip_tmp_${Date.now()}.db`;
  const tempDbUri = `${sqliteDir}${tempDbName}`;

  await FileSystem.writeAsStringAsync(tempDbUri, bytesToBase64(bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });

  let extDb: SQLite.SQLiteDatabase | null = null;
  try {
    extDb = await SQLite.openDatabaseAsync(tempDbName);
    const tables = await extDb.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const names = new Set(tables.map((t) => t.name.toLowerCase()));
    const points: CgmPoint[] = [];

    if (names.has('bgreadings')) {
      const rows = await extDb.getAllAsync<{ timestamp?: number; calculated_value?: number; slope_name?: string }>(
        'SELECT timestamp, calculated_value, slope_name FROM BgReadings WHERE calculated_value > 0 AND timestamp > 0'
      );
      for (const r of rows) {
        const ts = toTimestampMs(r.timestamp);
        const val = Number(r.calculated_value);
        const mmol = val > 35 ? val / MGDL_TO_MMOL : val;
        if (Number.isFinite(ts) && Number.isFinite(mmol) && mmol > 0 && mmol <= 35) {
          points.push({ ts: Math.round(ts), mmol: Number(mmol.toFixed(2)), direction: normalizeDirection(r.slope_name), source: 'import' });
        }
      }
      return points;
    }

    if (names.has('cgm_entries')) {
      const rows = await extDb.getAllAsync<{ ts?: number; mmol?: number; direction?: string }>(
        'SELECT ts, mmol, direction FROM cgm_entries WHERE mmol > 0 AND ts > 0'
      );
      for (const r of rows) {
        const ts = toTimestampMs(r.ts);
        const mmol = Number(r.mmol);
        if (Number.isFinite(ts) && Number.isFinite(mmol) && mmol > 0 && mmol <= 35) {
          points.push({ ts: Math.round(ts), mmol: Number(mmol.toFixed(2)), direction: normalizeDirection(r.direction), source: 'import' });
        }
      }
      return points;
    }

    throw new Error('В SQLite не найдены таблицы BgReadings или cgm_entries.');
  } finally {
    if (extDb) await extDb.closeAsync().catch(() => {});
    await FileSystem.deleteAsync(tempDbUri, { idempotent: true }).catch(() => {});
  }
}

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS cgm_entries (
          ts INTEGER PRIMARY KEY,
          mmol REAL NOT NULL,
          direction TEXT NOT NULL DEFAULT 'Flat',
          source TEXT NOT NULL DEFAULT 'xdrip'
        );
        CREATE INDEX IF NOT EXISTS idx_cgm_entries_ts ON cgm_entries(ts DESC);
        CREATE TABLE IF NOT EXISTS insulin_entries (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          units REAL NOT NULL,
          note TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_insulin_entries_ts ON insulin_entries(ts DESC);
        CREATE TABLE IF NOT EXISTS meal_forecasts (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          rise_mmol REAL NOT NULL,
          duration_min INTEGER NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'ai'
        );
        CREATE INDEX IF NOT EXISTS idx_meal_forecasts_ts ON meal_forecasts(ts DESC);
      `);
      return db;
    })();
  }
  return dbPromise;
}

export async function upsertCgmPoints(points: CgmPoint[]): Promise<number> {
  if (!points.length) return 0;
  const db = await getDb();
  let inserted = 0;

  await db.withTransactionAsync(async () => {
    for (const p of points) {
      if (!Number.isFinite(p.ts) || !Number.isFinite(p.mmol) || p.mmol <= 0) continue;
      const res = await db.runAsync(
        `INSERT INTO cgm_entries (ts, mmol, direction, source)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(ts) DO UPDATE SET
           mmol = excluded.mmol,
           direction = CASE WHEN excluded.direction != '' THEN excluded.direction ELSE cgm_entries.direction END,
           source = CASE WHEN cgm_entries.source = 'import' THEN cgm_entries.source ELSE excluded.source END`,
        [Math.round(p.ts), Number(p.mmol.toFixed(2)), p.direction || 'Flat', p.source || 'xdrip']
      );
      inserted += res.changes ?? 0;
    }
  });
  return inserted;
}

export async function getCgmHistory(hours = 24, limit = 1500): Promise<CgmPoint[]> {
  const db = await getDb();
  const sinceTs = Date.now() - hours * 3600 * 1000;
  return db.getAllAsync<CgmPoint>(
    'SELECT ts, mmol, direction, source FROM cgm_entries WHERE ts >= ? ORDER BY ts ASC LIMIT ?',
    [sinceTs, limit]
  );
}

export async function clearCgmHistory(): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM cgm_entries');
}

export async function addInsulinEntry(units: number, minutesAgo = 0, note = ''): Promise<InsulinEntry> {
  const db = await getDb();
  const entry: InsulinEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now() - Math.max(0, minutesAgo) * 60000,
    units: Number(units.toFixed(1)),
    note: note.trim(),
  };
  await db.runAsync(
    'INSERT INTO insulin_entries (id, ts, units, note) VALUES (?, ?, ?, ?)',
    [entry.id, Math.round(entry.ts), entry.units, entry.note]
  );
  return entry;
}

export async function getRecentInsulinEntries(hours = 24): Promise<InsulinEntry[]> {
  const db = await getDb();
  const sinceTs = Date.now() - hours * 3600 * 1000;
  return db.getAllAsync<InsulinEntry>(
    'SELECT id, ts, units, note FROM insulin_entries WHERE ts >= ? ORDER BY ts DESC LIMIT 50',
    [sinceTs]
  );
}

export async function deleteInsulinEntry(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM insulin_entries WHERE id = ?', [id]);
}

export async function addMealForecast(
  riseMmol: number,
  durationMin = 120,
  note = '',
  source: 'ai' | 'manual' = 'ai',
  minutesAgo = 0
): Promise<MealForecastEntry> {
  const db = await getDb();
  const entry: MealForecastEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now() - Math.max(0, Math.min(240, minutesAgo)) * 60000,
    riseMmol: Number(Math.max(0.3, Math.min(30, riseMmol)).toFixed(1)),
    durationMin: Math.max(30, Math.min(300, Math.round(durationMin))),
    note: note.trim(),
    source,
  };
  await db.runAsync(
    'INSERT INTO meal_forecasts (id, ts, rise_mmol, duration_min, note, source) VALUES (?, ?, ?, ?, ?, ?)',
    [entry.id, Math.round(entry.ts), entry.riseMmol, entry.durationMin, entry.note, entry.source]
  );
  return entry;
}

export async function getRecentMealForecasts(hours = 24): Promise<MealForecastEntry[]> {
  const db = await getDb();
  const sinceTs = Date.now() - hours * 3600 * 1000;
  const rows = await db.getAllAsync<{
    id: string;
    ts: number;
    rise_mmol: number;
    duration_min: number;
    note: string;
    source: string;
  }>(
    'SELECT id, ts, rise_mmol, duration_min, note, source FROM meal_forecasts WHERE ts >= ? ORDER BY ts DESC LIMIT 30',
    [sinceTs]
  );
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    riseMmol: Number(r.rise_mmol),
    durationMin: Number(r.duration_min),
    note: r.note ?? '',
    source: r.source === 'manual' ? 'manual' : 'ai',
  }));
}

export async function deleteMealForecast(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('DELETE FROM meal_forecasts WHERE id = ?', [id]);
}

export async function getCgmEntriesInRange(fromTs: number, toTs: number): Promise<CgmPoint[]> {
  const db = await getDb();
  return db.getAllAsync<CgmPoint>(
    'SELECT ts, mmol, direction, source FROM cgm_entries WHERE ts >= ? AND ts <= ? ORDER BY ts ASC',
    [Math.round(fromTs), Math.round(toTs)]
  );
}

export async function getInsulinEntriesInRange(fromTs: number, toTs: number): Promise<InsulinEntry[]> {
  const db = await getDb();
  return db.getAllAsync<InsulinEntry>(
    'SELECT id, ts, units, note FROM insulin_entries WHERE ts >= ? AND ts <= ? ORDER BY ts ASC',
    [Math.round(fromTs), Math.round(toTs)]
  );
}

export async function getMealForecastsInRange(fromTs: number, toTs: number): Promise<MealForecastEntry[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<{
    id: string;
    ts: number;
    rise_mmol: number;
    duration_min: number;
    note: string;
    source: string;
  }>(
    'SELECT id, ts, rise_mmol, duration_min, note, source FROM meal_forecasts WHERE ts >= ? AND ts <= ? ORDER BY ts ASC',
    [Math.round(fromTs), Math.round(toTs)]
  );
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    riseMmol: Number(r.rise_mmol),
    durationMin: Number(r.duration_min),
    note: r.note ?? '',
    source: r.source === 'manual' ? 'manual' : 'ai',
  }));
}

export async function importXdripExportFile(fileUri: string): Promise<{ imported: number; mode: string }> {
  const cacheBase = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!cacheBase) throw new Error('Файловый кэш недоступен.');
  const tempDir = `${ensureTrailingSlash(cacheBase)}xdrip_import/`;
  await FileSystem.makeDirectoryAsync(tempDir, { intermediates: true });
  const tempFile = `${tempDir}imported_${Date.now()}`;

  try {
    await FileSystem.copyAsync({ from: fileUri, to: tempFile });
    const headerBase64 = await FileSystem.readAsStringAsync(tempFile, {
      encoding: FileSystem.EncodingType.Base64,
      length: 32,
      position: 0,
    });
    const headerBytes = base64ToBytes(headerBase64);

    if (startsWithAscii(headerBytes, SQLITE_HEADER)) {
      const fullB64 = await FileSystem.readAsStringAsync(tempFile, { encoding: FileSystem.EncodingType.Base64 });
      const points = await extractPointsFromSqliteBytes(base64ToBytes(fullB64));
      if (!points.length) throw new Error('SQLite-файл пуст или без валидных записей.');
      return { imported: await upsertCgmPoints(points), mode: 'sqlite' };
    }

    if (headerBytes.length >= 2 && headerBytes[0] === 0x50 && headerBytes[1] === 0x4b) {
      const fullB64 = await FileSystem.readAsStringAsync(tempFile, { encoding: FileSystem.EncodingType.Base64 });
      const archive = unzipSync(base64ToBytes(fullB64));
      const collected: CgmPoint[] = [];
      let usedJson = false;
      let usedSqlite = false;

      for (const name of Object.keys(archive)) {
        const entry = archive[name];
        if (!entry || !entry.length) continue;
        if (startsWithAscii(entry, SQLITE_HEADER) || /\.(sqlite|db)$/i.test(name)) {
          try {
            const pts = await extractPointsFromSqliteBytes(entry);
            if (pts.length) { collected.push(...pts); usedSqlite = true; }
          } catch {}
        } else if (/\.json$/i.test(name)) {
          try {
            const pts = parseJsonToPoints(strFromU8(entry));
            if (pts.length) { collected.push(...pts); usedJson = true; }
          } catch {}
        }
      }
      if (!collected.length) throw new Error('ZIP распакован, но совместимых записей xDrip+ внутри нет.');
      const imported = await upsertCgmPoints(collected);
      return { imported, mode: usedJson && usedSqlite ? 'zip-mixed' : usedSqlite ? 'zip-sqlite' : 'zip-json' };
    }

    const rawText = await FileSystem.readAsStringAsync(tempFile, { encoding: FileSystem.EncodingType.UTF8 });
    const points = parseJsonToPoints(rawText);
    if (!points.length) throw new Error('В JSON не найдено валидных записей (date/ts и sgv/mmol).');
    return { imported: await upsertCgmPoints(points), mode: 'json' };
  } finally {
    await FileSystem.deleteAsync(tempFile, { idempotent: true }).catch(() => {});
  }
}
