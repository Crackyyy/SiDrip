import * as FileSystem from 'expo-file-system/legacy';
import { strToU8, zipSync } from 'fflate';
import {
  CgmPoint,
  InsulinEntry,
  MealForecastEntry,
  getCgmEntriesInRange,
  getInsulinEntriesInRange,
  getMealForecastsInRange,
} from '../db/cgmDb';

const MGDL_TO_MMOL = 18.0182;
const UTF8_BOM = '\uFEFF';
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export interface ReportPeriod {
  key: string;
  label: string;
  startTs: number;
  endTs: number;
}

export interface SavedMonthlyArchive {
  name: string;
  uri: string;
  sizeKb: number;
}

export interface MonthlyExportBundle {
  period: ReportPeriod;
  filename: string;
  zipBytes: Uint8Array;
  summaryText: string;
  cgmCount: number;
  insulinCount: number;
  mealCount: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function fmtLocal(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function csvCell(val: string | number | null | undefined): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b1 << 16) | (b2 << 8) | b3;
    out += B64_CHARS[(triple >> 18) & 0x3f];
    out += B64_CHARS[(triple >> 12) & 0x3f];
    out += i + 1 < bytes.length ? B64_CHARS[(triple >> 6) & 0x3f] : '=';
    out += i + 2 < bytes.length ? B64_CHARS[triple & 0x3f] : '=';
  }
  return out;
}

function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function getReportsDir(): string {
  const base = FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? '';
  const slash = base.endsWith('/') ? base : `${base}/`;
  return `${slash}monthly_reports/`;
}

export function getPreviousMonthPeriod(nowMs = Date.now()): ReportPeriod {
  const now = new Date(nowMs);
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
  const key = `${start.getFullYear()}-${pad2(start.getMonth() + 1)}`;
  const monthNames = [
    'январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
    'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь',
  ];
  return {
    key,
    label: `${monthNames[start.getMonth()]} ${start.getFullYear()}`,
    startTs: start.getTime(),
    endTs: end.getTime(),
  };
}

export function getLast30DaysPeriod(nowMs = Date.now()): ReportPeriod {
  const end = new Date(nowMs);
  const start = new Date(nowMs - 30 * 24 * 3600 * 1000);
  const tag = `${end.getFullYear()}-${pad2(end.getMonth() + 1)}-${pad2(end.getDate())}`;
  return {
    key: `last-30d-${tag}`,
    label: 'последние 30 дней',
    startTs: start.getTime(),
    endTs: end.getTime(),
  };
}

export async function buildMonthlyExportFromDb(params: {
  period: ReportPeriod;
  targetMinMmol: number;
  targetMaxMmol: number;
}): Promise<MonthlyExportBundle> {
  const { period, targetMinMmol, targetMaxMmol } = params;
  const [cgm, insulin, meals] = await Promise.all([
    getCgmEntriesInRange(period.startTs, period.endTs),
    getInsulinEntriesInRange(period.startTs, period.endTs),
    getMealForecastsInRange(period.startTs, period.endTs),
  ]);

  const n = cgm.length;
  let sum = 0;
  let minVal = n ? Infinity : 0;
  let maxVal = n ? -Infinity : 0;
  let veryLow = 0;
  let low = 0;
  let inRange = 0;
  let high = 0;
  let veryHigh = 0;
  let titr = 0;
  let attdVLow = 0;
  let attdLow = 0;
  let attdHigh = 0;
  let attdVHigh = 0;
  let lbgiSum = 0;
  let hbgiSum = 0;
  let hypoEpisodes = 0;
  let inHypo = false;
  let lastHypoTs = -Infinity;
  const hourly: number[][] = Array.from({ length: 24 }, () => []);

  for (const p of cgm) {
    sum += p.mmol;
    if (p.mmol < minVal) minVal = p.mmol;
    if (p.mmol > maxVal) maxVal = p.mmol;
    if (p.mmol < 3.0) veryLow++;
    else if (p.mmol < targetMinMmol) low++;
    else if (p.mmol <= targetMaxMmol) inRange++;
    else if (p.mmol <= 13.9) high++;
    else veryHigh++;

    if (p.mmol >= 3.9 && p.mmol <= 7.8) titr++;
    if (p.mmol < 3.0) attdVLow++;
    else if (p.mmol < 3.9) attdLow++;
    else if (p.mmol > 13.9) attdVHigh++;
    else if (p.mmol > 10.0) attdHigh++;

    const xMg = Math.max(1.0, p.mmol * MGDL_TO_MMOL);
    const f = 1.509 * (Math.pow(Math.log(xMg), 1.084) - 5.381);
    if (f < 0) lbgiSum += 10 * f * f;
    else if (f > 0) hbgiSum += 10 * f * f;

    if (p.mmol < targetMinMmol) {
      if (!inHypo && p.ts - lastHypoTs >= 20 * 60 * 1000) hypoEpisodes++;
      inHypo = true;
      lastHypoTs = p.ts;
    } else if (p.mmol >= targetMinMmol + 0.3) {
      inHypo = false;
    }

    const h = new Date(p.ts).getHours();
    if (h >= 0 && h < 24) hourly[h].push(p.mmol);
  }

  const avg = n ? sum / n : 0;
  let varSum = 0;
  for (const p of cgm) varSum += (p.mmol - avg) ** 2;
  const sd = n ? Math.sqrt(varSum / n) : 0;
  const cv = avg > 0 ? (sd / avg) * 100 : 0;
  const gmi = n ? 3.31 + 0.02392 * (avg * MGDL_TO_MMOL) : 0;
  const spanDays = n >= 2 ? Math.max(0.1, (cgm[n - 1].ts - cgm[0].ts) / (24 * 3600 * 1000)) : 0;
  const activeDays = Math.max(1, Math.round(spanDays || 1));

  const pct = (c: number) => (n ? Math.round((c / n) * 100) : 0);
  const griHypo = n ? (attdVLow / n) * 100 + 0.8 * ((attdLow / n) * 100) : 0;
  const griHyper = n ? (attdVHigh / n) * 100 + 0.5 * ((attdHigh / n) * 100) : 0;
  const griScore = Math.min(100, Math.round(3.0 * griHypo + 1.6 * griHyper));
  const lbgi = n ? Number((lbgiSum / n).toFixed(1)) : 0;
  const hbgi = n ? Number((hbgiSum / n).toFixed(1)) : 0;

  const agpHourly = hourly.map((vals, hour) => {
    if (!vals.length) return { hour, count: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0 };
    vals.sort((a, b) => a - b);
    return {
      hour,
      count: vals.length,
      p10: Number(quantile(vals, 0.1).toFixed(1)),
      p25: Number(quantile(vals, 0.25).toFixed(1)),
      p50: Number(quantile(vals, 0.5).toFixed(1)),
      p75: Number(quantile(vals, 0.75).toFixed(1)),
      p90: Number(quantile(vals, 0.9).toFixed(1)),
    };
  });

  const totalInsulinU = insulin.reduce((acc, e) => acc + e.units, 0);

  const summaryLines = [
    `SiDrip — Полный отчёт для врача (${period.label})`,
    `Сформирован: ${fmtLocal(Date.now())}`,
    `Период: ${fmtLocal(period.startTs)} — ${fmtLocal(period.endTs)}`,
    `Замеров CGM: ${n} (охват ${spanDays.toFixed(1)} дн.)`,
    '',
    n
      ? `Средняя глюкоза: ${avg.toFixed(1)} ммоль/л (мин ${minVal.toFixed(1)} / макс ${maxVal.toFixed(1)})`
      : 'Данных CGM за выбранный период нет.',
    n ? `GMI (оценка HbA1c): ${gmi.toFixed(1)}% · CV: ${cv.toFixed(1)}% (цель ≤36%)` : '',
    n ? `ATTD (коридор ${targetMinMmol.toFixed(1)}–${targetMaxMmol.toFixed(1)}):` : '',
    n ? `  • Очень низко (<3.0): ${pct(veryLow)}% (цель <1%)` : '',
    n ? `  • Низко (<${targetMinMmol.toFixed(1)}): ${pct(veryLow + low)}% (цель <4%)` : '',
    n ? `  • В норме (TIR): ${pct(inRange)}% (цель ≥70%)` : '',
    n ? `  • Высоко (>${targetMaxMmol.toFixed(1)}–13.9): ${pct(high)}% (цель <25%)` : '',
    n ? `  • Очень высоко (>13.9): ${pct(veryHigh)}% (цель <5%)` : '',
    n ? `TITR (3.9–7.8): ${pct(titr)}% · GRI: ${griScore}/100 · LBGI: ${lbgi.toFixed(1)} · HBGI: ${hbgi.toFixed(1)}` : '',
    n ? `Эпизодов ниже ${targetMinMmol.toFixed(1)}: ${hypoEpisodes}` : '',
    '',
    `Инъекций инсулина: ${insulin.length} (всего ${totalInsulinU.toFixed(1)} ЕД, ~${(totalInsulinU / activeDays).toFixed(1)} ЕД/сут)`,
    `Записей еды (прогнозы подъёма): ${meals.length}`,
    '',
    'Состав архива:',
    '  01_svodka_ATTD.txt    — текстовая сводка для врача',
    '  02_pokazaniya_cgm.csv — все показания CGM (UTF-8, Excel)',
    '  03_insulin_i_eda.csv  — журнал инсулина и еды',
    '  04_agp_profil.csv     — суточный профиль AGP (00–23 ч)',
    '  05_full_data.json     — полные данные в JSON',
    '',
    'Справочный отчёт дневника самоконтроля; не является медицинским диагнозом.',
  ].filter((line, idx, arr) => line !== '' || arr[idx - 1] !== '');

  const summaryText = summaryLines.join('\n');

  const cgmCsv = [
    'timestamp_ms,datetime_local,datetime_iso,mmol_l,mg_dl,direction,source',
    ...cgm.map((p: CgmPoint) =>
      [
        p.ts,
        csvCell(fmtLocal(p.ts)),
        csvCell(new Date(p.ts).toISOString()),
        p.mmol.toFixed(1),
        Math.round(p.mmol * MGDL_TO_MMOL),
        csvCell(p.direction),
        csvCell(p.source),
      ].join(',')
    ),
  ].join('\n');

  const diaryRows = [
    ...insulin.map((i: InsulinEntry) => ({
      ts: i.ts,
      type: 'insulin',
      value: i.units.toFixed(1),
      unit: 'U',
      durationMin: '',
      source: 'manual',
      note: i.note ?? '',
    })),
    ...meals.map((m: MealForecastEntry) => ({
      ts: m.ts,
      type: 'meal',
      value: m.riseMmol.toFixed(1),
      unit: 'mmol_rise',
      durationMin: String(m.durationMin),
      source: m.source,
      note: m.note ?? '',
    })),
  ].sort((a, b) => a.ts - b.ts);

  const diaryCsv = [
    'timestamp_ms,datetime_local,datetime_iso,type,value,unit,duration_min,source,note',
    ...diaryRows.map((r) =>
      [
        r.ts,
        csvCell(fmtLocal(r.ts)),
        csvCell(new Date(r.ts).toISOString()),
        csvCell(r.type),
        csvCell(r.value),
        csvCell(r.unit),
        csvCell(r.durationMin),
        csvCell(r.source),
        csvCell(r.note),
      ].join(',')
    ),
  ].join('\n');

  const agpCsv = [
    'hour,count,p10_mmol,p25_mmol,p50_median_mmol,p75_mmol,p90_mmol',
    ...agpHourly.map((b) =>
      [
        `${pad2(b.hour)}:00`,
        b.count,
        b.count ? b.p10.toFixed(1) : '',
        b.count ? b.p25.toFixed(1) : '',
        b.count ? b.p50.toFixed(1) : '',
        b.count ? b.p75.toFixed(1) : '',
        b.count ? b.p90.toFixed(1) : '',
      ].join(',')
    ),
  ].join('\n');

  const jsonPayload = {
    meta: {
      app: 'SiDrip Android',
      generatedAt: new Date().toISOString(),
      periodKey: period.key,
      periodLabel: period.label,
      startTs: period.startTs,
      endTs: period.endTs,
      targetMinMmol,
      targetMaxMmol,
    },
    stats: {
      count: n,
      daysSpan: Number(spanDays.toFixed(1)),
      averageMmol: Number(avg.toFixed(1)),
      minMmol: Number(minVal.toFixed(1)),
      maxMmol: Number(maxVal.toFixed(1)),
      stdDev: Number(sd.toFixed(1)),
      cvPercent: Number(cv.toFixed(1)),
      gmiPercent: Number(gmi.toFixed(1)),
      timeVeryLowPct: pct(veryLow),
      timeBelowPct: pct(veryLow + low),
      timeInRangePct: pct(inRange),
      timeHighPct: pct(high),
      timeVeryHighPct: pct(veryHigh),
      titrPct: pct(titr),
      griScore,
      lbgi,
      hbgi,
      hypoEpisodesCount: hypoEpisodes,
    },
    agpHourly,
    cgmEntries: cgm,
    insulinEntries: insulin,
    mealEntries: meals,
  };

  const zipBytes = zipSync(
    {
      '01_svodka_ATTD.txt': strToU8(UTF8_BOM + summaryText),
      '02_pokazaniya_cgm.csv': strToU8(UTF8_BOM + cgmCsv),
      '03_insulin_i_eda.csv': strToU8(UTF8_BOM + diaryCsv),
      '04_agp_profil.csv': strToU8(UTF8_BOM + agpCsv),
      '05_full_data.json': strToU8(JSON.stringify(jsonPayload, null, 2)),
    },
    { level: 6 }
  );

  return {
    period,
    filename: `sidrip-doctor-report-${period.key}.zip`,
    zipBytes,
    summaryText,
    cgmCount: n,
    insulinCount: insulin.length,
    mealCount: meals.length,
  };
}

export async function saveMonthlyArchiveInternal(filename: string, zipBytes: Uint8Array): Promise<string> {
  const dir = getReportsDir();
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const uri = `${dir}${filename}`;
  await FileSystem.writeAsStringAsync(uri, bytesToBase64(zipBytes), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return uri;
}

export async function listMonthlyArchives(): Promise<SavedMonthlyArchive[]> {
  try {
    const dir = getReportsDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) return [];
    const names = await FileSystem.readDirectoryAsync(dir);
    const zips = names.filter((nm) => nm.endsWith('.zip')).sort().reverse();
    const out: SavedMonthlyArchive[] = [];
    for (const name of zips) {
      const uri = `${dir}${name}`;
      const fInfo = await FileSystem.getInfoAsync(uri);
      const sizeBytes = fInfo.exists && 'size' in fInfo && typeof fInfo.size === 'number' ? fInfo.size : 0;
      out.push({ name, uri, sizeKb: Math.max(1, Math.round(sizeBytes / 1024)) });
    }
    return out;
  } catch {
    return [];
  }
}

export async function exportZipToUserFolder(filename: string, base64Data: string): Promise<{ saved: boolean; message: string }> {
  const saf = FileSystem.StorageAccessFramework;
  const perm = await saf.requestDirectoryPermissionsAsync();
  if (!perm.granted) {
    return { saved: false, message: 'Папка не выбрана — архив сохранён внутри приложения.' };
  }
  const destUri = await saf.createFileAsync(perm.directoryUri, filename, 'application/zip');
  await FileSystem.writeAsStringAsync(destUri, base64Data, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return { saved: true, message: `Сохранено в выбранную папку: ${filename}` };
}

export async function saveBundleToUserFolder(filename: string, zipBytes: Uint8Array): Promise<{ saved: boolean; message: string }> {
  return exportZipToUserFolder(filename, bytesToBase64(zipBytes));
}

export async function exportSavedArchiveToUserFolder(archive: SavedMonthlyArchive): Promise<{ saved: boolean; message: string }> {
  const b64 = await FileSystem.readAsStringAsync(archive.uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return exportZipToUserFolder(archive.name, b64);
}
