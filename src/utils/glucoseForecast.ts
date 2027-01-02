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
  low50Mmol: number;
  high50Mmol: number;
}

export interface ForecastAccuracyMetrics {
  sampleCount: number;
  rmse30: number;
  mae30: number;
  zoneABPct: number;
  conformalQ80: number;
  conformalQ50: number;
}

export interface ForecastPairSample {
  anchorTs: number;
  targetTs: number;
  predicted: number;
  actual: number;
  error: number;
  correctedPred: number;
  correctedError: number;
}

export interface ForecastCalibration {
  enabled: boolean;
  applied: boolean;
  reason: 'active' | 'disabled' | 'collecting' | 'no_gain';
  sampleCount: number;
  minSamples: number;
  bias30: number;
  gainFactor: number;
  rawRmse30: number;
  correctedRmse30: number;
  rawMae30: number;
  correctedMae30: number;
  improvementPct: number;
  recentPairs: ForecastPairSample[];
}

export interface AutoCorrectOptions {
  enabled: boolean;
  resetTs?: number | null;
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
  accuracy: ForecastAccuracyMetrics | null;
  calibration: ForecastCalibration;
  modelLabel: string;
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

function insulinIobFrac(elapsedMin: number, diaMin: number): number {
  if (elapsedMin <= 0) return 1;
  if (elapsedMin >= diaMin) return 0;
  const td = Math.max(120, Math.min(480, diaMin));
  const tp = Math.min(75, Math.max(35, td * 0.25));
  const tau = (tp * (1 - tp / td)) / (1 - (2 * tp) / td);
  const a = (2 * tau) / td;
  const expTd = Math.exp(-td / tau);
  const denom = 1 - a + (1 + a) * expTd;
  if (Math.abs(denom) < 1e-9 || Math.abs(1 - a) < 1e-9) {
    return clamp(1 - elapsedMin / td, 0, 1);
  }
  const s = 1 / denom;
  const expT = Math.exp(-elapsedMin / tau);
  const term =
    ((elapsedMin * elapsedMin) / (tau * td * (1 - a)) - elapsedMin / tau - 1) * expT + 1;
  return clamp(1 - s * (1 - a) * term, 0, 1);
}

function insulinCumFrac(elapsedMin: number, diaMin: number): number {
  return 1 - insulinIobFrac(elapsedMin, diaMin);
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

interface KalmanState {
  level: number;
  velPerMin: number;
  prevVelPerMin: number;
  p00: number;
  p11: number;
  residualStd: number;
}

function runRobustKalman(points: Array<{ ts: number; val: number }>): KalmanState {
  if (points.length === 0) {
    return { level: 0, velPerMin: 0, prevVelPerMin: 0, p00: 0.25, p11: 0.002, residualStd: 0.3 };
  }
  if (points.length === 1) {
    return { level: points[0].val, velPerMin: 0, prevVelPerMin: 0, p00: 0.2, p11: 0.002, residualStd: 0.25 };
  }

  let g = points[0].val;
  const initSpan = Math.min(3, points.length - 1);
  const initDtTotal = Math.max(1, (points[initSpan].ts - points[0].ts) / 60000);
  let v = clamp(((points[initSpan].val - points[0].val) / initDtTotal) * 0.5, -0.12, 0.12);
  let prevV = v;
  let p00 = 0.25;
  let p01 = 0;
  let p11 = 0.0025;
  const qAccel = 0.00018;
  const velHistory: Array<{ ts: number; v: number }> = [{ ts: points[0].ts, v }];
  let innovSqSum = 0;
  let innovW = 0;

  for (let i = 1; i < points.length; i++) {
    const dt = clamp((points[i].ts - points[i - 1].ts) / 60000, 0.5, 30);
    const z = points[i].val;
    const gPred = g + v * dt;
    const dt2 = dt * dt;
    const dt3 = dt2 * dt;
    const p00P = p00 + 2 * dt * p01 + dt2 * p11 + (qAccel * dt3) / 3;
    const p01P = p01 + dt * p11 + (qAccel * dt2) / 2;
    const p11P = p11 + qAccel * dt;

    const measSigma = Math.max(0.2, 0.055 * Math.max(3.5, Math.abs(z)));
    const rBase = measSigma * measSigma;
    const innov = z - gPred;
    const normInnov = Math.abs(innov) / Math.sqrt(Math.max(1e-6, p00P + rBase));
    const rEff = normInnov > 2.8 ? rBase * Math.pow(normInnov / 2.8, 2) : rBase;
    const sEff = p00P + rEff;
    const k0 = p00P / sEff;
    const k1 = p01P / sEff;

    g = gPred + k0 * innov;
    v = clamp(v + k1 * innov, -0.24, 0.24);
    p00 = Math.max(1e-4, (1 - k0) * p00P);
    p01 = (1 - k0) * p01P;
    p11 = Math.max(1e-7, p11P - k1 * p01P);

    velHistory.push({ ts: points[i].ts, v });
    const w = Math.exp(-(points[points.length - 1].ts - points[i].ts) / (25 * 60000));
    const capped = Math.min(Math.abs(innov), 1.5);
    innovSqSum += w * capped * capped;
    innovW += w;
  }

  const lastTs = points[points.length - 1].ts;
  const earlier = velHistory.filter((h) => lastTs - h.ts >= 12 * 60000 && lastTs - h.ts <= 38 * 60000);
  prevV = earlier.length > 0 ? earlier.reduce((a, h) => a + h.v, 0) / earlier.length : velHistory[0].v;
  const residualStd = innovW > 0 ? Math.sqrt(innovSqSum / innovW) : 0.25;
  return { level: g, velPerMin: v, prevVelPerMin: prevV, p00, p11, residualStd };
}

function isClarkeZoneAB(actual: number, predicted: number): boolean {
  const err = Math.abs(predicted - actual);
  if (actual <= 3.9 && predicted <= 3.9) return true;
  if (err <= 1.1 || err / Math.max(1, actual) <= 0.2) return true;
  if (actual < 3.9 && predicted >= 5.5) return false;
  if (actual >= 10.0 && predicted < 4.5) return false;
  if (actual > 13.9 && predicted < 7.0) return false;
  if (actual >= 3.9 && err / actual > 0.55) return false;
  if (actual >= 3.9 && actual <= 10.0 && (predicted > 13.9 || predicted < 2.8)) return false;
  return true;
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length + 1) * q) - 1));
  return sorted[idx];
}

const MIN_CALIBRATION_SAMPLES = 8;

interface EvalResult {
  accuracy: ForecastAccuracyMetrics | null;
  calibration: ForecastCalibration;
}

let cachedEvalKey = '';
let cachedEvalValue: EvalResult | null = null;

function makeEmptyCalibration(enabled: boolean, sampleCount = 0): ForecastCalibration {
  return {
    enabled,
    applied: false,
    reason: enabled ? 'collecting' : 'disabled',
    sampleCount,
    minSamples: MIN_CALIBRATION_SAMPLES,
    bias30: 0,
    gainFactor: 1,
    rawRmse30: 0,
    correctedRmse30: 0,
    rawMae30: 0,
    correctedMae30: 0,
    improvementPct: 0,
    recentPairs: [],
  };
}

function evaluateForecastAndCalibration(
  sorted: CgmPoint[],
  insulinEntries: InsulinEntry[],
  isf: number,
  diaHours: number,
  mealEntries: MealForecastEntry[],
  autoCorrectEnabled: boolean,
  resetTs: number | null
): EvalResult {
  const n = sorted.length;
  if (n < 6) {
    return { accuracy: null, calibration: makeEmptyCalibration(autoCorrectEnabled, 0) };
  }
  const lastTs = sorted[n - 1].ts;
  const cacheKey = `${n}|${sorted[0].ts}|${lastTs}|${sorted[n - 1].mmol}|${insulinEntries.length}|${mealEntries.length}|${autoCorrectEnabled ? 1 : 0}|${resetTs ?? 0}|${isf}|${diaHours}`;
  if (cacheKey === cachedEvalKey && cachedEvalValue) return cachedEvalValue;

  const defaultCutoff = lastTs - 72 * 3600 * 1000;
  const cutoff = resetTs && resetTs > defaultCutoff ? resetTs : defaultCutoff;
  const rawStartIdx = sorted.findIndex((e) => e.ts >= cutoff);
  const startIdx = Math.max(3, rawStartIdx === -1 ? n : rawStartIdx);
  const step = Math.max(1, Math.floor(Math.max(1, n - startIdx) / 120));

  const rawAbsErrors: number[] = [];
  const corrAbsErrors: number[] = [];
  let rawSqSum = 0;
  let corrSqSum = 0;
  let rawSafeCount = 0;
  let corrSafeCount = 0;
  let ptr = startIdx;

  let sumW = 0;
  let sumWPd2 = 0;
  let sumWPdAd = 0;
  let sumWResidual = 0;
  let prevPairTs = 0;
  const halfLifeMs = 18 * 3600 * 1000;
  const ridgeReg = 6.0;
  const biasShrink = 6.0;
  let curGain = 1.0;
  let curBias = 0.0;
  let pairCount = 0;
  const recentPairs: ForecastPairSample[] = [];
  const diaMs = diaHours * 3600 * 1000;

  for (let i = startIdx; i < n - 1; i += step) {
    const anchor = sorted[i];
    const targetTs = anchor.ts + 30 * 60000;
    if (ptr <= i) ptr = i + 1;
    while (ptr < n - 1 && sorted[ptr].ts < targetTs - 4 * 60000) ptr += 1;
    const cand = sorted[ptr];
    if (!cand || Math.abs(cand.ts - targetTs) > 5 * 60000) continue;

    const winStart = anchor.ts - 45 * 60000;
    let wIdx = i;
    while (wIdx > 0 && sorted[wIdx - 1].ts >= winStart) wIdx -= 1;
    if (i - wIdx < 2) continue;

    const win: Array<{ ts: number; val: number }> = [];
    for (let k = wIdx; k <= i; k++) win.push({ ts: sorted[k].ts, val: sorted[k].mmol });
    const kf = runRobustKalman(win);
    const dt = (cand.ts - anchor.ts) / 60000;
    const accel5 = clamp((kf.velPerMin - kf.prevVelPerMin) * 5 * 0.45, -0.18, 0.18);
    const startVal = clamp(kf.level, anchor.mmol - 0.5, anchor.mmol + 0.5);
    const vel = kf.velPerMin * 38 * (1 - Math.exp(-dt / 38));
    const acc = 0.5 * (accel5 / 25) * 324 * Math.pow(1 - Math.exp(-dt / 18), 2);

    const insDrop =
      insulinEntries.length > 0 && insulinEntries.some((ins) => ins.ts < cand.ts && ins.ts + diaMs > anchor.ts)
        ? computeInsulinDropBetween(insulinEntries, anchor.ts, cand.ts, isf, diaHours)
        : 0;
    const mealRise =
      mealEntries.length > 0 && mealEntries.some((m) => m.ts < cand.ts && m.ts + Math.max(30, Math.min(300, m.durationMin || 120)) * 60000 > anchor.ts)
        ? computeMealRiseBetween(mealEntries, anchor.ts, cand.ts)
        : 0;

    const rawPred = clamp(startVal + vel + acc + mealRise - insDrop, 0.1, 30.0);
    const predDelta = rawPred - startVal;
    const actualDelta = cand.mmol - startVal;
    const rawSignedErr = cand.mmol - rawPred;

    const dtScale = Math.min(1.25, dt / 30);
    const shift = pairCount >= 4 ? clamp((curGain - 1) * predDelta + curBias * dtScale, -2.5, 2.5) : 0;
    const corrPred = clamp(rawPred + shift, 0.1, 30.0);
    const corrSignedErr = cand.mmol - corrPred;

    rawAbsErrors.push(Math.abs(rawSignedErr));
    rawSqSum += rawSignedErr * rawSignedErr;
    if (isClarkeZoneAB(cand.mmol, rawPred)) rawSafeCount += 1;

    corrAbsErrors.push(Math.abs(corrSignedErr));
    corrSqSum += corrSignedErr * corrSignedErr;
    if (isClarkeZoneAB(cand.mmol, corrPred)) corrSafeCount += 1;

    recentPairs.push({
      anchorTs: anchor.ts,
      targetTs: cand.ts,
      predicted: Number(rawPred.toFixed(1)),
      actual: Number(cand.mmol.toFixed(1)),
      error: Number(rawSignedErr.toFixed(1)),
      correctedPred: Number(corrPred.toFixed(1)),
      correctedError: Number(corrSignedErr.toFixed(1)),
    });
    if (recentPairs.length > 6) recentPairs.shift();

    if (prevPairTs > 0 && anchor.ts > prevPairTs) {
      const decay = Math.pow(0.5, (anchor.ts - prevPairTs) / halfLifeMs);
      sumW *= decay;
      sumWPd2 *= decay;
      sumWPdAd *= decay;
      sumWResidual *= decay;
    }
    prevPairTs = anchor.ts;

    const absRaw = Math.abs(rawSignedErr);
    const w = absRaw > 2.5 ? 2.5 / absRaw : 1.0;
    const clippedPd = clamp(predDelta, -5.0, 5.0);
    const clippedAd = clamp(actualDelta, -5.0, 5.0);

    sumW += w;
    sumWPd2 += w * clippedPd * clippedPd;
    sumWPdAd += w * clippedPd * clippedAd;
    const nextGain = clamp((sumWPdAd + ridgeReg * 1.0) / (sumWPd2 + ridgeReg), 0.65, 1.35);
    const residualAfterGain = clamp(cand.mmol - (startVal + nextGain * predDelta), -3.5, 3.5);
    sumWResidual += w * residualAfterGain;
    const nextBias = clamp(sumWResidual / (sumW + biasShrink), -1.8, 1.8);

    curGain = nextGain;
    curBias = nextBias;
    pairCount += 1;
  }

  let calibration: ForecastCalibration;
  let accuracy: ForecastAccuracyMetrics | null = null;

  if (pairCount === 0) {
    calibration = makeEmptyCalibration(autoCorrectEnabled, 0);
  } else {
    const rawRmse30 = Math.sqrt(rawSqSum / pairCount);
    const corrRmse30 = Math.sqrt(corrSqSum / pairCount);
    const rawMae30 = rawAbsErrors.reduce((s, e) => s + e, 0) / pairCount;
    const corrMae30 = corrAbsErrors.reduce((s, e) => s + e, 0) / pairCount;
    const improvementPct = rawRmse30 > 0.01 ? Math.round(((rawRmse30 - corrRmse30) / rawRmse30) * 100) : 0;
    const hasEnough = pairCount >= MIN_CALIBRATION_SAMPLES;
    const helps = corrRmse30 <= rawRmse30 + 0.03;
    const applied = autoCorrectEnabled && hasEnough && helps;
    const reason: ForecastCalibration['reason'] = !autoCorrectEnabled
      ? 'disabled'
      : !hasEnough
        ? 'collecting'
        : !helps
          ? 'no_gain'
          : 'active';

    calibration = {
      enabled: autoCorrectEnabled,
      applied,
      reason,
      sampleCount: pairCount,
      minSamples: MIN_CALIBRATION_SAMPLES,
      bias30: Number(curBias.toFixed(2)),
      gainFactor: Number(curGain.toFixed(2)),
      rawRmse30: Number(rawRmse30.toFixed(2)),
      correctedRmse30: Number(corrRmse30.toFixed(2)),
      rawMae30: Number(rawMae30.toFixed(2)),
      correctedMae30: Number(corrMae30.toFixed(2)),
      improvementPct,
      recentPairs: recentPairs.slice().reverse(),
    };

    if (pairCount >= 10) {
      const chosenAbs = (applied ? corrAbsErrors : rawAbsErrors).slice().sort((a, b) => a - b);
      accuracy = {
        sampleCount: pairCount,
        rmse30: Number((applied ? corrRmse30 : rawRmse30).toFixed(2)),
        mae30: Number((applied ? corrMae30 : rawMae30).toFixed(2)),
        zoneABPct: Math.round(((applied ? corrSafeCount : rawSafeCount) / pairCount) * 100),
        conformalQ80: Number(quantileSorted(chosenAbs, 0.8).toFixed(2)),
        conformalQ50: Number(quantileSorted(chosenAbs, 0.5).toFixed(2)),
      };
    }
  }

  const out: EvalResult = { accuracy, calibration };
  cachedEvalKey = cacheKey;
  cachedEvalValue = out;
  return out;
}

export function computeGlucoseForecast(
  entries: CgmPoint[],
  targetMin: number,
  targetMax: number,
  insulin?: InsulinModelParams,
  mealEntries: MealForecastEntry[] = [],
  autoCorrect?: AutoCorrectOptions
): GlucoseForecast {
  const sorted = [...entries].sort((a, b) => a.ts - b.ts);
  const insList = insulin?.entries ?? [];
  const isf = Math.max(0.5, Math.min(10, insulin?.sensitivityMmolPerU ?? 2.0));
  const diaHours = Math.max(2, Math.min(8, insulin?.durationHours ?? 4));
  const autoCorrectEnabled = autoCorrect?.enabled ?? true;
  const autoCorrectResetTs = autoCorrect?.resetTs ?? null;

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
      accuracy: null,
      calibration: makeEmptyCalibration(autoCorrectEnabled, 0),
      modelLabel: 'Kalman + LoopKit IOB',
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
  let recent = sorted.filter((e) => anchor.ts - e.ts <= 60 * 60000);
  if (recent.length < 2) recent = sorted.slice(-Math.min(4, sorted.length));
  const winStartTs = recent[0].ts;

  const kfRaw = runRobustKalman(recent.map((e) => ({ ts: e.ts, val: e.mmol })));
  const diaMs = diaHours * 3600 * 1000;
  const hasActivePhysioInWindow =
    insList.some((ins) => ins.ts < anchor.ts && ins.ts + diaMs > winStartTs) ||
    mealEntries.some((m) => m.ts < anchor.ts && m.ts + Math.max(30, Math.min(300, m.durationMin || 120)) * 60000 > winStartTs);
  const kfIntrinsic = hasActivePhysioInWindow
    ? runRobustKalman(
        recent.map((e) => {
          const insPast = insList.length
            ? computeInsulinDropBetween(insList, winStartTs, e.ts, isf, diaHours)
            : 0;
          const mealPast = mealEntries.length
            ? computeMealRiseBetween(mealEntries, winStartTs, e.ts)
            : 0;
          return { ts: e.ts, val: e.mmol + insPast - mealPast };
        })
      )
    : kfRaw;

  const rate5 = clamp(kfRaw.velPerMin * 5, -1.2, 1.2);
  const rateMin = rate5 / 5;
  const intrRateMin = clamp(kfIntrinsic.velPerMin, -0.24, 0.24);
  const accel5 = clamp((kfIntrinsic.velPerMin - kfIntrinsic.prevVelPerMin) * 5 * 0.45, -0.18, 0.18);
  const smoothedAnchor = clamp(kfRaw.level, anchor.mmol - 0.55, anchor.mmol + 0.55);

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

  const { accuracy, calibration } = evaluateForecastAndCalibration(
    sorted,
    insList,
    isf,
    diaHours,
    mealEntries,
    autoCorrectEnabled,
    autoCorrectResetTs
  );
  const iobUnits = computeTotalIob(insList, anchor.ts, diaHours);
  const insulinImpact60Mmol = Number(
    computeInsulinDropBetween(insList, anchor.ts, anchor.ts + 60 * 60000, isf, diaHours).toFixed(1)
  );
  const activeMealRiseMmol = Number(
    computeMealRiseBetween(mealEntries, anchor.ts, anchor.ts + 180 * 60000).toFixed(1)
  );
  const horizonMin = activeMealRiseMmol > 0.1 ? 120 : 60;

  const noise = Math.max(0.18, kfRaw.residualStd);
  const points: ForecastPoint[] = [];
  let minutesToLow: number | null = null;
  let minutesToHigh: number | null = null;

  for (let m = 5; m <= horizonMin; m += 5) {
    const obsVel = rateMin * 38 * (1 - Math.exp(-m / 38));
    const intrVel = intrRateMin * 38 * (1 - Math.exp(-m / 38));
    const acc = 0.5 * (accel5 / 25) * 324 * Math.pow(1 - Math.exp(-m / 18), 2);
    const baseline = clamp(smoothedAnchor + obsVel + acc, 0.1, 30.0);
    const insDrop = insList.length
      ? computeInsulinDropBetween(insList, anchor.ts, anchor.ts + m * 60000, isf, diaHours)
      : 0;
    const mealRise = mealEntries.length
      ? computeMealRiseBetween(mealEntries, anchor.ts, anchor.ts + m * 60000)
      : 0;
    const rawMmol = clamp(smoothedAnchor + intrVel + acc + mealRise - insDrop, 0.1, 30.0);
    const horizonScale = Math.min(1.25, m / 30);
    const calibShift = calibration.applied
      ? clamp((calibration.gainFactor - 1) * (rawMmol - smoothedAnchor) + calibration.bias30 * horizonScale, -2.5, 2.5)
      : 0;
    const mmol = Number(clamp(rawMmol + calibShift, 0.1, 30.0).toFixed(1));
    const extraSpread =
      (insDrop > 0 ? Math.min(1.6, insDrop * 0.25) : 0) +
      (mealRise > 0 ? Math.min(2.6, mealRise * 0.22) : 0);
    const analyticalSigma = Math.sqrt(kfRaw.p00 + kfRaw.p11 * m * m * 0.55 + (m / 30) * noise * noise);
    const scaleH = Math.sqrt(m / 30);
    const sigma80 = accuracy
      ? 0.65 * accuracy.conformalQ80 * scaleH + 0.35 * analyticalSigma * 1.28 + extraSpread
      : analyticalSigma * 1.28 + (m / 60) * 0.2 + extraSpread;
    const sigma50 = accuracy
      ? 0.65 * accuracy.conformalQ50 * scaleH + 0.35 * analyticalSigma * 0.67 + extraSpread * 0.55
      : analyticalSigma * 0.67 + (m / 60) * 0.1 + extraSpread * 0.55;
    points.push({
      ts: anchor.ts + m * 60000,
      offsetMin: m,
      mmol,
      baselineMmol: Number(baseline.toFixed(1)),
      lowMmol: Number(clamp(mmol - sigma80, 0.1, 30.0).toFixed(1)),
      highMmol: Number(clamp(mmol + sigma80, 0.1, 30.0).toFixed(1)),
      low50Mmol: Number(clamp(mmol - sigma50, 0.1, 30.0).toFixed(1)),
      high50Mmol: Number(clamp(mmol + sigma50, 0.1, 30.0).toFixed(1)),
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
  if (Math.abs(rate5) >= 0.08 && Math.sign(accel5) === Math.sign(rate5) && Math.abs(accel5) >= 0.035) {
    accelLabel = rate5 > 0 ? 'рост ускоряется' : 'снижение ускоряется';
  } else if (Math.abs(rate5) >= 0.08 && Math.sign(accel5) === -Math.sign(rate5) && Math.abs(accel5) >= 0.035) {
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
    accuracy,
    calibration,
    modelLabel: calibration.applied
      ? `${hasActivePhysioInWindow ? 'Kalman + LoopKit IOB' : 'Kalman + Conformal'} · автокорр.`
      : hasActivePhysioInWindow
        ? 'Kalman + LoopKit IOB'
        : 'Kalman + Conformal',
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
