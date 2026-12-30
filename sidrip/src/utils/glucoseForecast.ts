import { CgmPoint, InsulinEntry, MealForecastEntry } from '../db/cgmDb';

export interface InsulinModelParams {
  entries: InsulinEntry[];
  sensitivityMmolPerU: number;
  durationHours: number;
}

export interface ForecastPoint {
  ts: number;
  offsetMin: number;
  mmol: number;
  baselineMmol: number;
  lowMmol: number;
  highMmol: number;
}

export interface ParsedAiRise {
  riseMmol: number;
  label: string;
  isRange: boolean;
}

export interface GlucoseForecast {
  hasEnoughData: boolean;
  ratePer5Min: number;
  accelPer5Min: number;
  vectorAngleDeg: number;
  doubleArrow: boolean;
  direction: string;
  tendencyLabel: string;
  accelLabel: string;
  points: ForecastPoint[];
  at15: ForecastPoint | null;
  at30: ForecastPoint | null;
  at60: ForecastPoint | null;
  at120: ForecastPoint | null;
  minutesToLow: number | null;
  minutesToHigh: number | null;
  iobUnits: number;
  insulinImpact60Mmol: number;
  activeMealRiseMmol: number;
  summary: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function insulinCumFrac(elapsedMin: number, diaMin: number): number {
  if (elapsedMin <= 0) return 0;
  if (elapsedMin >= diaMin) return 1;
  const tau = Math.max(15, diaMin * 0.24);
  const raw = (t: number) => 1 - (1 + t / tau) * Math.exp(-t / tau);
  const norm = raw(diaMin);
  return norm > 1e-6 ? clamp(raw(elapsedMin) / norm, 0, 1) : 1;
}

export function computeTotalIob(entries: InsulinEntry[], refTs: number, durationHours = 4): number {
  const diaMin = Math.max(120, Math.min(480, durationHours * 60));
  let total = 0;
  for (const e of entries) {
    if (!Number.isFinite(e.units) || e.units <= 0 || !Number.isFinite(e.ts)) continue;
    const elapsedMin = (refTs - e.ts) / 60000;
    if (elapsedMin >= -15 && elapsedMin < diaMin) {
      total += e.units * (1 - insulinCumFrac(Math.max(0, elapsedMin), diaMin));
    }
  }
  return Math.round(total * 100) / 100;
}

function computeInsulinDropBetween(
  entries: InsulinEntry[],
  startTs: number,
  endTs: number,
  isf: number,
  durationHours: number
): number {
  const diaMin = Math.max(120, Math.min(480, durationHours * 60));
  let drop = 0;
  for (const e of entries) {
    if (!Number.isFinite(e.units) || e.units <= 0 || !Number.isFinite(e.ts)) continue;
    const t0 = (startTs - e.ts) / 60000;
    const t1 = (endTs - e.ts) / 60000;
    if (t0 >= diaMin || t1 <= 0) continue;
    const f0 = insulinCumFrac(Math.max(0, t0), diaMin);
    const f1 = insulinCumFrac(Math.max(0, t1), diaMin);
    drop += e.units * isf * Math.max(0, f1 - f0);
  }
  return drop;
}

function mealCumFrac(elapsedMin: number, durationMin: number): number {
  if (elapsedMin <= 0) return 0;
  if (elapsedMin >= durationMin) return 1;
  const tau = Math.max(12, durationMin * 0.28);
  const raw = (t: number) => 1 - (1 + t / tau) * Math.exp(-t / tau);
  const norm = raw(durationMin);
  return norm > 1e-6 ? clamp(raw(elapsedMin) / norm, 0, 1) : 1;
}

function computeMealRiseBetween(
  meals: MealForecastEntry[],
  startTs: number,
  endTs: number
): number {
  let rise = 0;
  for (const m of meals) {
    if (!Number.isFinite(m.riseMmol) || m.riseMmol <= 0 || !Number.isFinite(m.ts)) continue;
    const dur = Math.max(30, Math.min(300, m.durationMin || 120));
    const t0 = (startTs - m.ts) / 60000;
    const t1 = (endTs - m.ts) / 60000;
    if (t0 >= dur || t1 <= 0) continue;
    const f0 = mealCumFrac(Math.max(0, t0), dur);
    const f1 = mealCumFrac(Math.max(0, t1), dur);
    rise += m.riseMmol * Math.max(0, f1 - f0);
  }
  return rise;
}

export function parseAiPredictedRiseMmol(
  text: string,
  currentMmol: number | null
): ParsedAiRise | null {
  const clean = text.replace(/\*{1,2}/g, '').replace(/,/g, '.');

  const rangeRe = /(?:на|поднять(?:ся)?\s*(?:на)?|выраст[её]т\s*(?:на)?|рост\s*(?:на)?|\+)\s*(\d{1,2}(?:\.\d+)?)\s*[–—-]\s*(\d{1,2}(?:\.\d+)?)\s*ммоль/i;
  const rm = clean.match(rangeRe);
  if (rm) {
    const a = Number(rm[1]);
    const b = Number(rm[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b >= a && b <= 30) {
      const mid = Math.round(((a + b) / 2) * 10) / 10;
      return { riseMmol: mid, label: `${a}–${b} → +${mid.toFixed(1)} ммоль/л`, isRange: true };
    }
  }

  const singleRe = /(?:на|\+|поднять(?:ся)?\s*на|выраст[её]т\s*на|повышение\s*на)\s*(\d{1,2}(?:\.\d+)?)\s*ммоль/i;
  const sm = clean.match(singleRe);
  if (sm) {
    const val = Number(sm[1]);
    if (Number.isFinite(val) && val >= 0.3 && val <= 30) {
      const rounded = Math.round(val * 10) / 10;
      return { riseMmol: rounded, label: `+${rounded.toFixed(1)} ммоль/л`, isRange: false };
    }
  }

  if (currentMmol != null && Number.isFinite(currentMmol)) {
    const absRe = /(?:до|около|достигн[её]т)\s*(\d{1,2}(?:\.\d+)?)\s*ммоль/i;
    const am = clean.match(absRe);
    if (am) {
      const peak = Number(am[1]);
      if (Number.isFinite(peak) && peak > currentMmol + 0.3 && peak <= 30) {
        const delta = Math.round((peak - currentMmol) * 10) / 10;
        return { riseMmol: delta, label: `до ${peak.toFixed(1)} (+${delta.toFixed(1)} ммоль/л)`, isRange: false };
      }
    }
  }

  return null;
}

function weightedSlope(entries: CgmPoint[], anchorTs: number, tauMin: number) {
  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  const xs = entries.map((e) => (e.ts - anchorTs) / 60000);
  const ys = entries.map((e) => e.mmol);
  const ws = xs.map((x) => Math.exp(x / tauMin));
  for (let i = 0; i < entries.length; i++) {
    sumW += ws[i];
    sumWX += ws[i] * xs[i];
    sumWY += ws[i] * ys[i];
  }
  const meanX = sumWX / Math.max(1e-6, sumW);
  const meanY = sumWY / Math.max(1e-6, sumW);
  let cov = 0;
  let varX = 0;
  for (let i = 0; i < entries.length; i++) {
    const dx = xs[i] - meanX;
    cov += ws[i] * dx * (ys[i] - meanY);
    varX += ws[i] * dx * dx;
  }
  const slopePerMin = varX > 1e-6 ? cov / varX : 0;
  const intercept = meanY - slopePerMin * meanX;
  let residSq = 0;
  for (let i = 0; i < entries.length; i++) {
    residSq += ws[i] * (ys[i] - (intercept + slopePerMin * xs[i])) ** 2;
  }
  return { slopePerMin, residualStd: Math.sqrt(residSq / Math.max(1e-6, sumW)) };
}

export function computeGlucoseForecast(
  entries: CgmPoint[],
  targetMin: number,
  targetMax: number,
  insulin?: InsulinModelParams,
  mealEntries: MealForecastEntry[] = []
): GlucoseForecast {
  const sorted = [...entries].sort((a, b) => a.ts - b.ts);
  const insList = insulin?.entries ?? [];
  const isf = Math.max(0.5, Math.min(10, insulin?.sensitivityMmolPerU ?? 2.0));
  const diaHours = Math.max(2, Math.min(8, insulin?.durationHours ?? 4));

  if (sorted.length < 2) {
    const iobNow = computeTotalIob(insList, Date.now(), diaHours);
    return {
      hasEnoughData: false,
      ratePer5Min: 0,
      accelPer5Min: 0,
      vectorAngleDeg: 0,
      doubleArrow: false,
      direction: 'Flat',
      tendencyLabel: 'Нет данных',
      accelLabel: 'нужно ≥ 2 точек',
      points: [],
      at15: null,
      at30: null,
      at60: null,
      at120: null,
      minutesToLow: null,
      minutesToHigh: null,
      iobUnits: iobNow,
      insulinImpact60Mmol: 0,
      activeMealRiseMmol: 0,
      summary: 'Добавьте замеры или подключите xDrip+ для расчёта прогноза.',
    };
  }

  const anchor = sorted[sorted.length - 1];
  let recent = sorted.filter((e) => anchor.ts - e.ts <= 45 * 60000);
  if (recent.length < 2) recent = sorted.slice(-Math.min(4, sorted.length));

  const { slopePerMin, residualStd } = weightedSlope(recent, anchor.ts, 16);
  const rate5 = clamp(slopePerMin * 5, -1.2, 1.2);
  const rateMin = rate5 / 5;

  let accel5 = 0;
  const spanMin = Math.max(1, (anchor.ts - recent[0].ts) / 60000);
  if (recent.length >= 4 && spanMin >= 15) {
    const mid = anchor.ts - Math.min(20, spanMin * 0.5) * 60000;
    const oldPart = recent.filter((e) => e.ts <= mid);
    const newPart = recent.filter((e) => e.ts >= mid - 5 * 60000);
    if (oldPart.length >= 2 && newPart.length >= 2) {
      const sOld = weightedSlope(oldPart, oldPart[oldPart.length - 1].ts, 20).slopePerMin * 5;
      const sNew = weightedSlope(newPart, anchor.ts, 12).slopePerMin * 5;
      accel5 = clamp((sNew - sOld) * 0.55, -0.22, 0.22);
    }
  }

  let direction = 'Flat';
  let tendencyLabel = 'Стабильно';
  let angleDeg = clamp(-rate5 * 160, -16, 16);
  let doubleArrow = false;

  if (rate5 >= 0.5) { direction = 'DoubleUp'; tendencyLabel = 'Быстрый рост'; angleDeg = -86; doubleArrow = true; }
  else if (rate5 >= 0.3) { direction = 'SingleUp'; tendencyLabel = 'Рост'; angleDeg = -58 - clamp((rate5 - 0.3) / 0.2, 0, 1) * 20; }
  else if (rate5 >= 0.1) { direction = 'FortyFiveUp'; tendencyLabel = 'Умеренный рост'; angleDeg = -20 - clamp((rate5 - 0.1) / 0.2, 0, 1) * 32; }
  else if (rate5 <= -0.5) { direction = 'DoubleDown'; tendencyLabel = 'Быстрое снижение'; angleDeg = 86; doubleArrow = true; }
  else if (rate5 <= -0.3) { direction = 'SingleDown'; tendencyLabel = 'Снижение'; angleDeg = 58 + clamp((-rate5 - 0.3) / 0.2, 0, 1) * 20; }
  else if (rate5 <= -0.1) { direction = 'FortyFiveDown'; tendencyLabel = 'Умеренное снижение'; angleDeg = 20 + clamp((-rate5 - 0.1) / 0.2, 0, 1) * 32; }

  const iobUnits = computeTotalIob(insList, anchor.ts, diaHours);
  const insulinImpact60Mmol = Number(
    computeInsulinDropBetween(insList, anchor.ts, anchor.ts + 60 * 60000, isf, diaHours).toFixed(1)
  );
  const activeMealRiseMmol = Number(
    computeMealRiseBetween(mealEntries, anchor.ts, anchor.ts + 180 * 60000).toFixed(1)
  );
  const horizonMin = activeMealRiseMmol > 0.1 ? 120 : 60;

  const noise = Math.max(0.22, residualStd);
  const points: ForecastPoint[] = [];
  let minutesToLow: number | null = null;
  let minutesToHigh: number | null = null;

  for (let m = 5; m <= horizonMin; m += 5) {
    const vel = rateMin * 42 * (1 - Math.exp(-m / 42));
    const acc = 0.5 * (accel5 / 25) * 400 * Math.pow(1 - Math.exp(-m / 20), 2);
    const baseline = clamp(anchor.mmol + vel + acc, 0.1, 30.0);
    const insDrop = insList.length
      ? computeInsulinDropBetween(insList, anchor.ts, anchor.ts + m * 60000, isf, diaHours)
      : 0;
    const mealRise = mealEntries.length
      ? computeMealRiseBetween(mealEntries, anchor.ts, anchor.ts + m * 60000)
      : 0;
    const mmol = Number(clamp(baseline + mealRise - insDrop, 0.1, 30.0).toFixed(1));
    const extraSpread =
      (insDrop > 0 ? Math.min(1.5, insDrop * 0.25) : 0) +
      (mealRise > 0 ? Math.min(2.5, mealRise * 0.2) : 0);
    const sigma = noise * Math.sqrt(m / 5) * 0.75 + (m / 60) * 0.25 + extraSpread;
    points.push({
      ts: anchor.ts + m * 60000,
      offsetMin: m,
      mmol,
      baselineMmol: Number(baseline.toFixed(1)),
      lowMmol: Number(clamp(mmol - sigma, 0.1, 30.0).toFixed(1)),
      highMmol: Number(clamp(mmol + sigma, 0.1, 30.0).toFixed(1)),
    });
    if (minutesToLow === null && anchor.mmol >= targetMin && mmol < targetMin) minutesToLow = m;
    if (minutesToHigh === null && anchor.mmol <= targetMax && mmol > targetMax) minutesToHigh = m;
  }

  const pick = (o: number) => points.find((p) => p.offsetMin === o) ?? null;
  const at15 = pick(15);
  const at30 = pick(30);
  const at60 = pick(60);
  const at120 = pick(120);

  let accelLabel = 'ровный темп';
  if (Math.abs(rate5) >= 0.08 && Math.sign(accel5) === Math.sign(rate5) && Math.abs(accel5) >= 0.04) {
    accelLabel = rate5 > 0 ? 'рост ускоряется' : 'снижение ускоряется';
  } else if (Math.abs(rate5) >= 0.08 && Math.sign(accel5) === -Math.sign(rate5) && Math.abs(accel5) >= 0.04) {
    accelLabel = rate5 > 0 ? 'рост замедляется' : 'снижение замедляется';
  }

  const mealNote = activeMealRiseMmol > 0.1 ? ` Еда (+${activeMealRiseMmol.toFixed(1)} ммоль/л, ориентир).` : '';
  const iobNote = iobUnits > 0.04 ? ` IOB ${iobUnits.toFixed(1)} ЕД (−${insulinImpact60Mmol.toFixed(1)} ммоль/л за 60 мин).` : '';
  let summary = `${tendencyLabel} (${accelLabel}). Через 30 мин ~${at30?.mmol.toFixed(1) ?? '—'} ммоль/л.${mealNote}${iobNote}`;
  if (minutesToLow !== null) summary = `Возможный выход ниже ${targetMin.toFixed(1)} примерно через ${minutesToLow} мин.${mealNote}${iobNote}`;
  else if (minutesToHigh !== null) summary = `Возможный выход выше ${targetMax.toFixed(1)} примерно через ${minutesToHigh} мин.${mealNote}${iobNote}`;

  return {
    hasEnoughData: true,
    ratePer5Min: Number(rate5.toFixed(2)),
    accelPer5Min: Number(accel5.toFixed(2)),
    vectorAngleDeg: Math.round(angleDeg),
    doubleArrow,
    direction,
    tendencyLabel,
    accelLabel,
    points,
    at15,
    at30,
    at60,
    at120,
    minutesToLow,
    minutesToHigh,
    iobUnits,
    insulinImpact60Mmol,
    activeMealRiseMmol,
    summary,
  };
}
