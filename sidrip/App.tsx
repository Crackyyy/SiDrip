import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  AppStateStatus,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  Share,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import {
  CgmPoint,
  InsulinEntry,
  MealForecastEntry,
  addInsulinEntry,
  addMealForecast,
  clearCgmHistory,
  deleteInsulinEntry,
  deleteMealForecast,
  getCgmHistory,
  getRecentInsulinEntries,
  getRecentMealForecasts,
  importXdripExportFile,
  upsertCgmPoints,
} from './src/db/cgmDb';
import { CgmSnapshot, syncXdripSnapshot } from './src/services/xdripService';
import {
  ApiKeysMap,
  AppSettings,
  DEFAULT_SETTINGS,
  loadApiKeys,
  loadAppSettings,
  saveApiKey,
  saveAppSettings,
} from './src/services/secureConfig';
import { computeGlucoseForecast, parseAiPredictedRiseMmol } from './src/utils/glucoseForecast';
import { XdripVectorDial } from './src/components/XdripVectorDial';
import { ALL_AI_MODELS, TEXT_REVIEW_MODELS } from './src/config/visionModels';
import { ClarificationTurn, ModelResponseCard, MultiAiClient } from './src/services/ai/multiAiClient';

type Tab = 'home' | 'history' | 'ai' | 'settings';

const CHART_H = 170;
const aiClient = new MultiAiClient(28_000);

export default function App() {
  const [tab, setTab] = useState<Tab>('home');
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [keys, setKeys] = useState<ApiKeysMap>({ openrouter: '', gemini: '', mistral: '', groq: '' });
  const [insulinEntries, setInsulinEntries] = useState<InsulinEntry[]>([]);
  const [mealEntries, setMealEntries] = useState<MealForecastEntry[]>([]);
  const [showInsulin, setShowInsulin] = useState(false);
  const [showMeal, setShowMeal] = useState(false);
  const [insulinInput, setInsulinInput] = useState('4.0');
  const [insulinAgoMin, setInsulinAgoMin] = useState(0);
  const [insulinNote, setInsulinNote] = useState('');
  const [mealMode, setMealMode] = useState<'delta' | 'target'>('delta');
  const [mealRiseInput, setMealRiseInput] = useState('6.0');
  const [mealDurMin, setMealDurMin] = useState(120);
  const [mealAgoMin, setMealAgoMin] = useState(0);
  const [mealNote, setMealNote] = useState('');
  const [customRiseDrafts, setCustomRiseDrafts] = useState<Record<string, string>>({});
  const [snap, setSnap] = useState<CgmSnapshot>({
    currentMmol: null,
    deltaMmol: null,
    direction: 'Flat',
    lastTs: null,
    source: 'sqlite',
    history: [],
    offlineFallback: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [bgPaused, setBgPaused] = useState(false);
  const [manualInput, setManualInput] = useState('');
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [mealComment, setMealComment] = useState('');
  const [eatenAgoMin, setEatenAgoMin] = useState(0);
  const [aiCards, setAiCards] = useState<ModelResponseCard[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStageText, setAiStageText] = useState('');
  const [peerBusy, setPeerBusy] = useState<Record<string, boolean>>({});
  const [dialogs, setDialogs] = useState<Record<string, ClarificationTurn[]>>({});
  const [dialogDrafts, setDialogDrafts] = useState<Record<string, string>>({});
  const [dialogBusy, setDialogBusy] = useState<Record<string, boolean>>({});
  const [dialogErr, setDialogErr] = useState<Record<string, string>>({});
  const [hypoTimerEndTs, setHypoTimerEndTs] = useState<number | null>(null);
  const [nowTs, setNowTs] = useState<number>(() => Date.now());
  const [showReportPreview, setShowReportPreview] = useState(false);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [xdripTestBusy, setXdripTestBusy] = useState(false);
  const [xdripTestResult, setXdripTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const appStateRef = useRef<AppStateStatus>((AppState.currentState as AppStateStatus | null | undefined) ?? 'active');

  useEffect(() => {
    void (async () => {
      const [s, k, h, ins, meals] = await Promise.all([
        loadAppSettings(),
        loadApiKeys(),
        getCgmHistory(24),
        getRecentInsulinEntries(24),
        getRecentMealForecasts(24),
      ]);
      setSettings(s);
      setKeys(k);
      setInsulinEntries(ins);
      setMealEntries(meals);
      const last = h[h.length - 1] ?? null;
      const prev = h.length > 1 ? h[h.length - 2] : null;
      setSnap({
        currentMmol: last?.mmol ?? null,
        deltaMmol: last && prev ? Number((last.mmol - prev.mmol).toFixed(1)) : null,
        direction: last?.direction ?? 'Flat',
        lastTs: last?.ts ?? null,
        source: last?.source ?? 'sqlite',
        history: h,
        offlineFallback: false,
      });
    })();
  }, []);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRefreshing(true);
    try {
      const next = await syncXdripSnapshot(settings.xdripUrl, 24, ctrl.signal);
      setSnap(next);
    } finally {
      inFlightRef.current = false;
      abortRef.current = null;
      setRefreshing(false);
    }
  }, [settings.xdripUrl]);

  const handleTestXdrip = useCallback(async () => {
    setXdripTestBusy(true);
    setXdripTestResult(null);
    try {
      const next = await syncXdripSnapshot(settings.xdripUrl, 24);
      setSnap(next);
      if (!next.offlineFallback) {
        const lastText = next.currentMmol !== null ? `${next.currentMmol.toFixed(1)} ммоль/л` : 'нет значений';
        setXdripTestResult({
          ok: true,
          text: `Подключено · записей: ${next.history.length} · последний: ${lastText}`,
        });
      } else {
        setXdripTestResult({
          ok: false,
          text: next.error ?? 'Нет связи с xDrip+.',
        });
      }
    } finally {
      setXdripTestBusy(false);
    }
  }, [settings.xdripUrl]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      const wasBg = appStateRef.current.match(/inactive|background/);
      appStateRef.current = nextState;
      const isBg = nextState === 'background' || nextState === 'inactive';
      setBgPaused(isBg);
      if (isBg && abortRef.current) abortRef.current.abort();
      if (wasBg && nextState === 'active') void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  useEffect(() => {
    if (bgPaused) return;
    const ms = Math.max(5, settings.pollIntervalSec) * 1000;
    const id = setInterval(() => void refresh(), ms);
    return () => clearInterval(id);
  }, [bgPaused, settings.pollIntervalSec, refresh]);

  useEffect(() => {
    const intervalMs = hypoTimerEndTs !== null ? 1000 : 30_000;
    const id = setInterval(() => setNowTs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [hypoTimerEndTs]);

  const forecast = useMemo(
    () =>
      computeGlucoseForecast(
        snap.history,
        settings.targetMinMmol,
        settings.targetMaxMmol,
        {
          entries: insulinEntries,
          sensitivityMmolPerU: settings.insulinSensitivity,
          durationHours: settings.insulinDurationHours,
        },
        mealEntries
      ),
    [snap.history, insulinEntries, mealEntries, settings.targetMinMmol, settings.targetMaxMmol, settings.insulinSensitivity, settings.insulinDurationHours]
  );

  const clinicalStats = useMemo(() => {
    const list = [...snap.history].sort((a, b) => a.ts - b.ts);
    const n = list.length;
    if (!n) {
      return {
        count: 0,
        avg: 0,
        min: 0,
        max: 0,
        gmi: 0,
        cv: 0,
        veryLowPct: 0,
        lowPct: 0,
        inRangePct: 0,
        highPct: 0,
        veryHighPct: 0,
        belowPct: 0,
        hypoEpisodes: 0,
        daysSpan: 0,
        agpBlocks: [] as Array<{ label: string; count: number; median: number }>,
        peakBlock: null as { label: string; count: number; median: number } | null,
        lowBlock: null as { label: string; count: number; median: number } | null,
      };
    }
    let sum = 0;
    let minVal = Infinity;
    let maxVal = -Infinity;
    let veryLow = 0;
    let low = 0;
    let inRange = 0;
    let high = 0;
    let veryHigh = 0;
    let hypoEpisodes = 0;
    let inHypo = false;
    let lastHypoTs = -Infinity;
    const buckets: number[][] = Array.from({ length: 12 }, () => []);

    for (const p of list) {
      sum += p.mmol;
      if (p.mmol < minVal) minVal = p.mmol;
      if (p.mmol > maxVal) maxVal = p.mmol;
      if (p.mmol < 3.0) veryLow++;
      else if (p.mmol < settings.targetMinMmol) low++;
      else if (p.mmol <= settings.targetMaxMmol) inRange++;
      else if (p.mmol <= 13.9) high++;
      else veryHigh++;

      if (p.mmol < settings.targetMinMmol) {
        if (!inHypo && p.ts - lastHypoTs >= 20 * 60 * 1000) hypoEpisodes++;
        inHypo = true;
        lastHypoTs = p.ts;
      } else if (p.mmol >= settings.targetMinMmol + 0.3) {
        inHypo = false;
      }

      const bIdx = Math.min(11, Math.max(0, Math.floor(new Date(p.ts).getHours() / 2)));
      buckets[bIdx].push(p.mmol);
    }

    const avg = sum / n;
    let varSum = 0;
    for (const p of list) varSum += (p.mmol - avg) ** 2;
    const sd = Math.sqrt(varSum / n);
    const cv = avg > 0 ? (sd / avg) * 100 : 0;
    const gmi = 3.31 + 0.02392 * (avg * 18.0182);
    const spanMs = Math.max(0, list[n - 1].ts - list[0].ts);
    const daysSpan = Math.max(0.1, Math.round((spanMs / (24 * 3600 * 1000)) * 10) / 10);

    const agpBlocks = buckets.map((vals, i) => {
      const label = `${String(i * 2).padStart(2, '0')}ч`;
      if (!vals.length) return { label, count: 0, median: 0 };
      const sorted = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      return { label, count: sorted.length, median: Number(median.toFixed(1)) };
    });

    const nonEmpty = agpBlocks.filter((b) => b.count > 0);
    const peakBlock = nonEmpty.reduce<{ label: string; count: number; median: number } | null>(
      (best, cur) => (!best || cur.median > best.median ? cur : best),
      null
    );
    const lowBlock = nonEmpty.reduce<{ label: string; count: number; median: number } | null>(
      (best, cur) => (!best || cur.median < best.median ? cur : best),
      null
    );

    const veryLowPct = Math.round((veryLow / n) * 100);
    const lowPct = Math.round((low / n) * 100);
    const inRangePct = Math.round((inRange / n) * 100);
    const highPct = Math.round((high / n) * 100);
    const veryHighPct = Math.round((veryHigh / n) * 100);
    return {
      count: n,
      avg: Number(avg.toFixed(1)),
      min: Number(minVal.toFixed(1)),
      max: Number(maxVal.toFixed(1)),
      gmi: Number(gmi.toFixed(1)),
      cv: Number(cv.toFixed(1)),
      veryLowPct,
      lowPct,
      inRangePct,
      highPct,
      veryHighPct,
      belowPct: veryLowPct + lowPct,
      hypoEpisodes,
      daysSpan,
      agpBlocks,
      peakBlock,
      lowBlock,
    };
  }, [snap.history, settings.targetMinMmol, settings.targetMaxMmol]);

  const readingAgeMin = snap.lastTs ? Math.max(0, Math.floor((nowTs - snap.lastTs) / 60000)) : null;
  const isStaleReading = readingAgeMin !== null && readingAgeMin > 15;
  const hypoSecLeft = hypoTimerEndTs ? Math.max(0, Math.ceil((hypoTimerEndTs - nowTs) / 1000)) : 0;
  const showRule15 =
    (snap.currentMmol !== null && snap.currentMmol < settings.targetMinMmol) ||
    forecast.minutesToLow !== null ||
    hypoTimerEndTs !== null;

  const buildReportText = useCallback(() => {
    if (!clinicalStats.count) return 'SiDrip — данных CGM пока нет.';
    const sorted = [...snap.history].sort((a, b) => a.ts - b.ts);
    const from = new Date(sorted[0].ts).toLocaleDateString('ru-RU');
    const to = new Date(sorted[sorted.length - 1].ts).toLocaleDateString('ru-RU');
    return [
      `SiDrip — Сводка CGM (${from} – ${to}, ${clinicalStats.daysSpan.toFixed(1)} дн., ${clinicalStats.count} замеров)`,
      `Средняя глюкоза: ${clinicalStats.avg.toFixed(1)} ммоль/л (мин ${clinicalStats.min.toFixed(1)} / макс ${clinicalStats.max.toFixed(1)})`,
      `GMI (оценка HbA1c): ${clinicalStats.gmi.toFixed(1)}% · CV: ${clinicalStats.cv.toFixed(1)}% (цель ≤36%)`,
      `ATTD (цель ${settings.targetMinMmol.toFixed(1)}–${settings.targetMaxMmol.toFixed(1)}):`,
      `  • <3.0: ${clinicalStats.veryLowPct}% (цель <1%)`,
      `  • 3.0–${(settings.targetMinMmol - 0.1).toFixed(1)}: ${clinicalStats.lowPct}% (всего низких: ${clinicalStats.belowPct}%, цель <4%)`,
      `  • Норма (TIR): ${clinicalStats.inRangePct}% (цель ≥70%)`,
      `  • ${(settings.targetMaxMmol + 0.1).toFixed(1)}–13.9: ${clinicalStats.highPct}% (цель <25%)`,
      `  • >13.9: ${clinicalStats.veryHighPct}% (цель <5%)`,
      `Эпизодов ниже ${settings.targetMinMmol.toFixed(1)}: ${clinicalStats.hypoEpisodes}`,
      clinicalStats.peakBlock ? `Пик AGP: ~${clinicalStats.peakBlock.label} (медиана ${clinicalStats.peakBlock.median.toFixed(1)} ммоль/л)` : '',
      clinicalStats.lowBlock ? `Минимум AGP: ~${clinicalStats.lowBlock.label} (медиана ${clinicalStats.lowBlock.median.toFixed(1)} ммоль/л)` : '',
      'Справочный отчёт дневника самоконтроля; не является медицинским диагнозом.',
    ].filter(Boolean).join('\n');
  }, [clinicalStats, snap.history, settings.targetMinMmol, settings.targetMaxMmol]);

  const handleImport = async () => {
    try {
      const pick = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
      if (pick.canceled || !pick.assets?.[0]?.uri) return;
      const res = await importXdripExportFile(pick.assets[0].uri);
      const history = await getCgmHistory(24);
      setSnap((prev) => ({ ...prev, history, currentMmol: history[history.length - 1]?.mmol ?? prev.currentMmol }));
      setImportMsg(`Импортировано записей: ${res.imported} (${res.mode})`);
    } catch (err) {
      setImportMsg(err instanceof Error ? err.message : 'Ошибка импорта');
    }
  };

  const handleAddManual = async () => {
    const v = Number(manualInput.replace(',', '.'));
    if (!Number.isFinite(v) || v < 0.1 || v > 30) return;
    await upsertCgmPoints([{ ts: Date.now(), mmol: v, direction: 'Flat', source: 'manual' }]);
    const history = await getCgmHistory(24);
    const last = history[history.length - 1] ?? null;
    setManualInput('');
    setSnap((prev) => ({ ...prev, history, currentMmol: last?.mmol ?? v, lastTs: last?.ts ?? Date.now(), source: 'manual' }));
  };

  const handleAddInsulin = async () => {
    const units = Number(insulinInput.replace(',', '.'));
    if (!Number.isFinite(units) || units <= 0 || units > 60) return;
    await addInsulinEntry(units, insulinAgoMin, insulinNote);
    const list = await getRecentInsulinEntries(24);
    setInsulinEntries(list);
    setInsulinNote('');
    setInsulinAgoMin(0);
  };

  const handleDeleteInsulin = async (id: string) => {
    await deleteInsulinEntry(id);
    setInsulinEntries((prev) => prev.filter((e) => e.id !== id));
  };

  const handleAddMealForecast = async () => {
    const raw = Number(mealRiseInput.replace(',', '.'));
    if (!Number.isFinite(raw) || raw <= 0 || raw > 30) return;
    const base = snap.currentMmol ?? 0;
    const delta = mealMode === 'target' ? raw - base : raw;
    if (delta < 0.3) return;
    await addMealForecast(delta, mealDurMin, mealNote || 'Еда (вручную)', 'manual', mealAgoMin);
    const list = await getRecentMealForecasts(24);
    setMealEntries(list);
    setMealNote('');
    setMealAgoMin(0);
    setShowMeal(false);
  };

  const handleApplyAiRise = async (riseMmol: number, note: string) => {
    if (!Number.isFinite(riseMmol) || riseMmol < 0.3) return;
    await addMealForecast(riseMmol, 120, note, 'ai', eatenAgoMin);
    const list = await getRecentMealForecasts(24);
    setMealEntries(list);
    setTab('home');
  };

  const handleDeleteMeal = async (id: string) => {
    await deleteMealForecast(id);
    setMealEntries((prev) => prev.filter((m) => m.id !== id));
  };

  const handleRule15Rescue = async () => {
    await addMealForecast(3.5, 45, 'Купирование гипо (~15 г)', 'manual', 0);
    const list = await getRecentMealForecasts(24);
    setMealEntries(list);
    const end = Date.now() + 15 * 60 * 1000;
    setHypoTimerEndTs(end);
    setNowTs(Date.now());
  };

  const handleShareReport = async () => {
    try {
      await Share.share({ message: buildReportText() });
    } catch {
      setShowReportPreview(true);
    }
  };

  const handleAiAdvice = async () => {
    setAiBusy(true);
    setAiStageText('Опрашиваем все модели…');
    setDialogs({});
    setDialogDrafts({});
    setDialogErr({});
    try {
      const cards = await aiClient.requestAdviceAll(ALL_AI_MODELS, keys, {
        currentMmol: snap.currentMmol,
        direction: forecast.direction,
        params: settings,
      });
      setAiCards(cards);
    } finally {
      setAiBusy(false);
      setAiStageText('');
    }
  };

  const handleMealText = async () => {
    if (!mealComment.trim()) return;
    setAiBusy(true);
    setAiStageText('Сравниваем ответы моделей…');
    setDialogs({});
    setDialogDrafts({});
    setDialogErr({});
    try {
      const cards = await aiClient.requestMealPhotoAll(ALL_AI_MODELS, keys, {
        currentMmol: snap.currentMmol,
        comment: mealComment.trim(),
        minutesAgo: eatenAgoMin,
        params: settings,
        clarifications: [],
      });
      setAiCards(cards);
    } finally {
      setAiBusy(false);
      setAiStageText('');
    }
  };

  const handleMealPhoto = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({ base64: true, quality: 0.7 });
    if (res.canceled || !res.assets?.[0]?.base64) return;
    setAiBusy(true);
    setAiStageText('Шаг 1: фото → Шаг 2: текстовые ИИ…');
    setDialogs({});
    setDialogDrafts({});
    setDialogErr({});
    try {
      const cards = await aiClient.requestMealPhotoAll(ALL_AI_MODELS, keys, {
        currentMmol: snap.currentMmol,
        imageBase64: res.assets[0].base64,
        comment: mealComment,
        minutesAgo: eatenAgoMin,
        params: settings,
        clarifications: [],
      });
      setAiCards(cards);
    } finally {
      setAiBusy(false);
      setAiStageText('');
    }
  };

  const handlePeerReview = async (sourceCard: ModelResponseCard) => {
    if (peerBusy[sourceCard.modelId]) return;
    setPeerBusy((p) => ({ ...p, [sourceCard.modelId]: true }));
    try {
      const turns = dialogs[sourceCard.modelId] ?? [];
      const lastBot = turns.filter((t) => t.role === 'assistant').slice(-1)[0]?.text;
      const summary = lastBot ? `${sourceCard.summary}\nУточнение: ${lastBot}` : sourceCard.summary;
      const reviews = await aiClient.requestTextReviewAll(TEXT_REVIEW_MODELS, keys, {
        currentMmol: snap.currentMmol,
        comment: mealComment,
        minutesAgo: eatenAgoMin,
        params: settings,
        visionReport: {
          label: sourceCard.label,
          summary,
          carbsGrams: sourceCard.carbsGrams,
          xeEstimate: sourceCard.xeEstimate,
        },
      });
      setAiCards((prev) => {
        const byId = new Map<string, ModelResponseCard>();
        for (const c of prev) byId.set(c.modelId, c);
        for (const r of reviews) byId.set(r.modelId, r);
        return Array.from(byId.values());
      });
    } finally {
      setPeerBusy((p) => ({ ...p, [sourceCard.modelId]: false }));
    }
  };

  const handleFollowUp = async (card: ModelResponseCard) => {
    const text = (dialogDrafts[card.modelId] ?? '').trim();
    if (!text || dialogBusy[card.modelId]) return;
    const model = ALL_AI_MODELS.find((m) => m.id === card.modelId);
    if (!model) return;
    const prev = dialogs[card.modelId] ?? [];
    setDialogs((d) => ({ ...d, [card.modelId]: [...prev, { role: 'user', text }] }));
    setDialogDrafts((d) => ({ ...d, [card.modelId]: '' }));
    setDialogErr((d) => ({ ...d, [card.modelId]: '' }));
    setDialogBusy((d) => ({ ...d, [card.modelId]: true }));
    try {
      const reply = await aiClient.followUp(model, keys, {
        currentMmol: snap.currentMmol,
        direction: forecast.direction,
        initialSummary: card.summary,
        history: prev,
        userMessage: text,
      });
      setDialogs((d) => ({
        ...d,
        [card.modelId]: [...(d[card.modelId] ?? []), { role: 'assistant', text: reply }],
      }));
    } catch (err) {
      setDialogErr((d) => ({ ...d, [card.modelId]: err instanceof Error ? err.message : 'Ошибка отправки' }));
    } finally {
      setDialogBusy((d) => ({ ...d, [card.modelId]: false }));
    }
  };

  const chartPoints = useMemo(() => {
    const hist: CgmPoint[] = snap.history.slice(-30);
    const pred = forecast.points;
    const allVals = [
      ...hist.map((p) => p.mmol),
      ...pred.map((p) => p.mmol),
      ...pred.map((p) => p.baselineMmol),
      settings.targetMinMmol,
      settings.targetMaxMmol,
    ];
    const minY = Math.max(0.1, Math.min(...allVals) - 0.8);
    const maxY = Math.min(30, Math.max(...allVals) + 1.0);
    const span = Math.max(1, maxY - minY);
    const toBottom = (v: number) => Math.max(4, Math.min(CHART_H - 10, ((v - minY) / span) * (CHART_H - 14)));
    return { hist, pred, minY, maxY, toBottom };
  }, [snap.history, forecast.points, settings.targetMinMmol, settings.targetMaxMmol]);

  return (
    <SafeAreaView style={styles.safe}>
      <ExpoStatusBar style="light" />
      <ScrollView contentContainerStyle={styles.container}>
        <View style={styles.header}>
          <Text style={styles.brand}>SiDrip · Дневник CGM</Text>
          <Text style={styles.badge}>{bgPaused ? 'Пауза (фон)' : `${settings.pollIntervalSec}с`}</Text>
        </View>

        {tab === 'home' && (
          <>
            {isStaleReading && (
              <View style={styles.staleBanner}>
                <Text style={styles.staleText}>
                  Нет свежих данных сенсора ({readingAgeMin} мин назад). Проверьте xDrip+ или связь с датчиком.
                </Text>
              </View>
            )}

            {showRule15 && (
              <View style={styles.rule15Card}>
                <Text style={styles.rule15Title}>
                  {snap.currentMmol !== null && snap.currentMmol < settings.targetMinMmol
                    ? 'Правило 15 · Низкий сахар'
                    : forecast.minutesToLow !== null
                      ? `Правило 15 · Риск снижения через ~${forecast.minutesToLow} мин`
                      : 'Правило 15 · Таймер перепроверки'}
                </Text>
                <Text style={styles.muted}>
                  При подтверждённой гипогликемии обычно принимают ~15 г быстрых углеводов и перепроверяют глюкозу глюкометром через 15 мин. Ориентир самоконтроля, не назначение врача.
                </Text>
                {hypoTimerEndTs !== null ? (
                  <View style={styles.row}>
                    <View style={styles.timerBadge}>
                      <Text style={styles.timerText}>
                        {hypoSecLeft > 0
                          ? `Перепроверить через ${String(Math.floor(hypoSecLeft / 60)).padStart(2, '0')}:${String(hypoSecLeft % 60).padStart(2, '0')}`
                          : 'Время перепроверить глюкозу!'}
                      </Text>
                    </View>
                    <Pressable style={styles.btnDark} onPress={() => setHypoTimerEndTs(null)}>
                      <Text style={styles.btnText}>Сброс</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable style={styles.btnRule15} onPress={() => void handleRule15Rescue()}>
                    <Text style={styles.btnText}>Съел(а) ~15 г угл. (таймер 15м)</Text>
                  </Pressable>
                )}
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.muted}>
                Текущая глюкоза{readingAgeMin !== null ? ` · ${readingAgeMin === 0 ? 'только что' : `${readingAgeMin} мин назад`}` : ''}
              </Text>
              <View style={styles.heroRow}>
                <Text style={[styles.bigVal, { color: snap.currentMmol == null ? '#94A3B8' : snap.currentMmol < settings.targetMinMmol ? '#F87171' : snap.currentMmol > settings.targetMaxMmol ? '#FBBF24' : '#34D399' }]}>
                  {snap.currentMmol != null ? snap.currentMmol.toFixed(1) : '—'}
                </Text>
                <Text style={styles.unit}>ммоль/л</Text>
              </View>
              {forecast.hasEnoughData && <XdripVectorDial forecast={forecast} />}
              {snap.error && <Text style={styles.errText}>{snap.error}</Text>}
              <View style={styles.row}>
                <Pressable disabled={refreshing} style={[styles.btnDark, { flex: 1 }]} onPress={() => void refresh()}>
                  {refreshing ? <ActivityIndicator color="#F8FAFC" /> : <Text style={styles.btnText}>Обновить</Text>}
                </Pressable>
                <Pressable style={[styles.btnInsulin, { flex: 1 }]} onPress={() => { setShowInsulin((v) => !v); setShowMeal(false); }}>
                  <Text style={styles.btnText}>
                    Инсулин{forecast.iobUnits > 0.04 ? ` · ${forecast.iobUnits.toFixed(1)}` : ''}
                  </Text>
                </Pressable>
                <Pressable style={[styles.btnMeal, { flex: 1 }]} onPress={() => { setShowMeal((v) => !v); setShowInsulin(false); }}>
                  <Text style={styles.btnText}>
                    Еда{forecast.activeMealRiseMmol > 0.1 ? ` · +${forecast.activeMealRiseMmol.toFixed(1)}` : ''}
                  </Text>
                </Pressable>
              </View>
            </View>

            {showInsulin && (
              <View style={styles.insulinCard}>
                <Text style={styles.cardTitle}>Внести вколотый инсулин</Text>
                <Text style={styles.muted}>
                  IOB: {forecast.iobUnits.toFixed(1)} ЕД · ISF {settings.insulinSensitivity.toFixed(1)} · DIA {settings.insulinDurationHours} ч (ориентировочно, не расчёт дозы)
                </Text>
                <View style={styles.row}>
                  <TextInput
                    style={styles.input}
                    value={insulinInput}
                    onChangeText={setInsulinInput}
                    placeholder="4.0"
                    placeholderTextColor="#64748B"
                    keyboardType="decimal-pad"
                  />
                  <Pressable style={styles.btnInsulin} onPress={() => void handleAddInsulin()}>
                    <Text style={styles.btnText}>Записать</Text>
                  </Pressable>
                </View>
                <View style={styles.row}>
                  {([
                    [0, 'Сейчас'],
                    [15, '-15м'],
                    [30, '-30м'],
                    [60, '-1ч'],
                  ] as const).map(([m, label]) => (
                    <Pressable
                      key={m}
                      onPress={() => setInsulinAgoMin(m)}
                      style={[styles.agoChip, insulinAgoMin === m && styles.agoChipActive]}
                    >
                      <Text style={styles.agoText}>{label}</Text>
                    </Pressable>
                  ))}
                </View>
                <TextInput
                  style={styles.input}
                  value={insulinNote}
                  onChangeText={setInsulinNote}
                  placeholder="Заметка (на обед, коррекция...)"
                  placeholderTextColor="#64748B"
                />
                {insulinEntries.slice(0, 5).map((ins) => (
                  <View key={ins.id} style={styles.histRow}>
                    <Text style={styles.insVal}>{ins.units.toFixed(1)} ЕД</Text>
                    <Text style={styles.muted}>{new Date(ins.ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</Text>
                    <Pressable onPress={() => void handleDeleteInsulin(ins.id)}>
                      <Text style={styles.errText}>Удалить</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            )}

            {showMeal && (
              <View style={styles.mealCard}>
                <Text style={styles.cardTitle}>Прогноз подъёма от еды</Text>
                <Text style={styles.muted}>
                  Введите предполагаемый рост или пиковый сахар (из ответа ИИ или вручную). Кривая строится ориентировочно до 120 мин.
                </Text>
                <View style={styles.row}>
                  <Pressable
                    onPress={() => {
                      setMealMode('delta');
                      setMealRiseInput('6.0');
                    }}
                    style={[styles.agoChip, mealMode === 'delta' && styles.mealChipActive]}
                  >
                    <Text style={styles.agoText}>+ Подъём</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setMealMode('target');
                      setMealRiseInput(String(((snap.currentMmol ?? 6) + 6).toFixed(1)));
                    }}
                    style={[styles.agoChip, mealMode === 'target' && styles.mealChipActive]}
                  >
                    <Text style={styles.agoText}>До пика</Text>
                  </Pressable>
                </View>
                <View style={styles.row}>
                  <TextInput
                    style={styles.input}
                    value={mealRiseInput}
                    onChangeText={setMealRiseInput}
                    placeholder={mealMode === 'delta' ? '+6.0 ммоль/л' : '12.5 ммоль/л'}
                    placeholderTextColor="#64748B"
                    keyboardType="decimal-pad"
                  />
                  <Pressable style={styles.btnMeal} onPress={() => void handleAddMealForecast()}>
                    <Text style={styles.btnText}>На график</Text>
                  </Pressable>
                </View>
                <View style={styles.row}>
                  {([60, 90, 120, 180] as const).map((dur) => (
                    <Pressable
                      key={dur}
                      onPress={() => setMealDurMin(dur)}
                      style={[styles.agoChip, mealDurMin === dur && styles.mealChipActive]}
                    >
                      <Text style={styles.agoText}>{dur}м</Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={styles.muted}>Когда съедено:</Text>
                <View style={styles.row}>
                  {([
                    [0, 'Сейчас'],
                    [15, '-15м'],
                    [30, '-30м'],
                    [60, '-1ч'],
                  ] as const).map(([m, label]) => (
                    <Pressable
                      key={m}
                      onPress={() => setMealAgoMin(m)}
                      style={[styles.agoChip, mealAgoMin === m && styles.mealChipActive]}
                    >
                      <Text style={styles.agoText}>{label}</Text>
                    </Pressable>
                  ))}
                </View>
                <TextInput
                  style={styles.input}
                  value={mealNote}
                  onChangeText={setMealNote}
                  placeholder="Блюдо или комментарий..."
                  placeholderTextColor="#64748B"
                />
                {mealEntries.slice(0, 5).map((m) => {
                  const elapsedMin = Math.max(0, Math.round((nowTs - m.ts) / 60000));
                  const remMin = Math.max(0, m.durationMin - elapsedMin);
                  return (
                    <View key={m.id} style={styles.histRow}>
                      <Text style={styles.mealVal}>+{m.riseMmol.toFixed(1)} ммоль/л</Text>
                      <Text style={styles.muted}>
                        {m.source === 'ai' ? 'ИИ · ' : ''}{remMin > 0 ? `осталось ~${remMin}м` : 'завершено'}
                      </Text>
                      <Pressable onPress={() => void handleDeleteMeal(m.id)}>
                        <Text style={styles.errText}>Удалить</Text>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                График + прогноз {forecast.activeMealRiseMmol > 0.1 ? '120' : '60'} мин
              </Text>
              <View style={styles.chartBox}>
                <View style={[styles.line, { bottom: chartPoints.toBottom(settings.targetMaxMmol), borderColor: '#F59E0B' }]} />
                <View style={[styles.line, { bottom: chartPoints.toBottom(settings.targetMinMmol), borderColor: '#EF4444' }]} />
                <View style={styles.dotsRow}>
                  {chartPoints.hist.map((p, i) => (
                    <View key={`h-${p.ts}-${i}`} style={styles.slot}>
                      <View style={[styles.dot, { bottom: chartPoints.toBottom(p.mmol), backgroundColor: '#38BDF8' }]} />
                    </View>
                  ))}
                  {chartPoints.pred.map((p, i) => (
                    <View key={`p-${p.ts}-${i}`} style={styles.slot}>
                      {Math.abs(p.baselineMmol - p.mmol) >= 0.15 && (
                        <View style={[styles.baseDot, { bottom: chartPoints.toBottom(p.baselineMmol) }]} />
                      )}
                      <View style={[styles.predDot, { bottom: chartPoints.toBottom(p.mmol) }]} />
                    </View>
                  ))}
                </View>
              </View>
              <Text style={styles.muted}>{forecast.summary}</Text>
              {forecast.hasEnoughData && (
                <View style={styles.predRow}>
                  <Text style={styles.predChip}>+15м: {forecast.at15?.mmol.toFixed(1) ?? '—'}</Text>
                  <Text style={styles.predChip}>+30м: {forecast.at30?.mmol.toFixed(1) ?? '—'}</Text>
                  <Text style={styles.predChip}>+60м: {forecast.at60?.mmol.toFixed(1) ?? '—'}</Text>
                  {forecast.at120 && (
                    <Text style={[styles.predChip, { color: '#FBBF24' }]}>
                      +120м: {forecast.at120.mmol.toFixed(1)}
                    </Text>
                  )}
                </View>
              )}
            </View>

            {clinicalStats.count > 0 && (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>ATTD · Время в диапазонах ({clinicalStats.daysSpan.toFixed(1)} дн.)</Text>
                <View style={styles.tirBar}>
                  {clinicalStats.veryLowPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.veryLowPct, backgroundColor: '#991B1B' }]} />}
                  {clinicalStats.lowPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.lowPct, backgroundColor: '#EF4444' }]} />}
                  {clinicalStats.inRangePct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.inRangePct, backgroundColor: '#10B981' }]} />}
                  {clinicalStats.highPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.highPct, backgroundColor: '#F59E0B' }]} />}
                  {clinicalStats.veryHighPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.veryHighPct, backgroundColor: '#EA580C' }]} />}
                </View>
                <View style={styles.predRow}>
                  <Text style={[styles.tirChip, { color: '#FCA5A5' }]}>&lt;3.0: {clinicalStats.veryLowPct}%</Text>
                  <Text style={[styles.tirChip, { color: '#F87171' }]}>3.0–{(settings.targetMinMmol - 0.1).toFixed(1)}: {clinicalStats.lowPct}%</Text>
                  <Text style={[styles.tirChip, { color: '#34D399' }]}>Норма: {clinicalStats.inRangePct}% (≥70%)</Text>
                  <Text style={[styles.tirChip, { color: '#FBBF24' }]}>до 13.9: {clinicalStats.highPct}%</Text>
                  <Text style={[styles.tirChip, { color: '#FB923C' }]}>&gt;13.9: {clinicalStats.veryHighPct}%</Text>
                </View>
                <View style={styles.predRow}>
                  <Text style={styles.predChip}>Средн.: {clinicalStats.avg.toFixed(1)}</Text>
                  <Text style={styles.predChip}>GMI: {clinicalStats.gmi.toFixed(1)}%</Text>
                  <Text style={[styles.predChip, { color: clinicalStats.cv <= 36 ? '#34D399' : '#FBBF24' }]}>
                    CV: {clinicalStats.cv.toFixed(1)}% (≤36%)
                  </Text>
                  <Text style={styles.predChip}>Гипо: {clinicalStats.hypoEpisodes}</Text>
                </View>
              </View>
            )}

            {clinicalStats.count >= 6 && (
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Профиль AGP · 24 часа (медианы по 2 ч)</Text>
                <View style={styles.agpWrap}>
                  {clinicalStats.agpBlocks.map((b) => {
                    const hPct = b.count ? Math.min(100, Math.max(8, ((b.median - 2) / 14) * 100)) : 4;
                    const color = !b.count
                      ? '#334155'
                      : b.median < settings.targetMinMmol
                        ? '#EF4444'
                        : b.median > settings.targetMaxMmol
                          ? '#F59E0B'
                          : '#10B981';
                    return (
                      <View key={b.label} style={styles.agpCol}>
                        <Text style={styles.agpVal}>{b.count ? b.median.toFixed(0) : ''}</Text>
                        <View style={styles.agpTrack}>
                          <View style={[styles.agpBar, { height: `${Math.round(hPct)}%`, backgroundColor: color }]} />
                        </View>
                        <Text style={styles.agpLbl}>{b.label.replace('ч', '')}</Text>
                      </View>
                    );
                  })}
                </View>
                <Text style={styles.muted}>
                  {clinicalStats.peakBlock ? `Пик: ~${clinicalStats.peakBlock.label} (${clinicalStats.peakBlock.median.toFixed(1)})` : ''}
                  {clinicalStats.peakBlock && clinicalStats.lowBlock ? ' · ' : ''}
                  {clinicalStats.lowBlock ? `Минимум: ~${clinicalStats.lowBlock.label} (${clinicalStats.lowBlock.median.toFixed(1)})` : ''}
                </Text>
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Добавить замер вручную</Text>
              <View style={styles.row}>
                <TextInput
                  style={styles.input}
                  value={manualInput}
                  onChangeText={setManualInput}
                  placeholder="6.4"
                  placeholderTextColor="#64748B"
                  keyboardType="decimal-pad"
                />
                <Pressable style={styles.btnPrimary} onPress={() => void handleAddManual()}>
                  <Text style={styles.btnText}>+</Text>
                </Pressable>
              </View>
            </View>
          </>
        )}

        {tab === 'history' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Сводка для врача</Text>
            <View style={styles.row}>
              <Pressable disabled={!clinicalStats.count} style={[styles.btnAccent, { flex: 1 }]} onPress={() => void handleShareReport()}>
                <Text style={styles.btnText}>Поделиться сводкой</Text>
              </Pressable>
              <Pressable disabled={!clinicalStats.count} style={styles.btnDark} onPress={() => setShowReportPreview((v) => !v)}>
                <Text style={styles.btnText}>{showReportPreview ? 'Скрыть' : 'Текст'}</Text>
              </Pressable>
            </View>
            {showReportPreview && clinicalStats.count > 0 && (
              <View style={styles.reportBox}>
                <Text style={styles.reportText}>{buildReportText()}</Text>
              </View>
            )}
            <Text style={styles.cardTitle}>Импорт xDrip+ (JSON / ZIP / SQLite)</Text>
            <Pressable style={styles.btnPrimary} onPress={() => void handleImport()}>
              <Text style={styles.btnText}>Выбрать файл экспорта</Text>
            </Pressable>
            {importMsg && <Text style={styles.muted}>{importMsg}</Text>}
            <Text style={styles.cardTitle}>Всего записей: {snap.history.length}</Text>
            {snap.history.slice(-20).reverse().map((p) => (
              <View key={p.ts} style={styles.histRow}>
                <Text style={styles.muted}>{new Date(p.ts).toLocaleTimeString('ru-RU')}</Text>
                <Text style={styles.histVal}>{p.mmol.toFixed(1)} ммоль/л</Text>
                <Text style={styles.muted}>{p.source}</Text>
              </View>
            ))}
          </View>
        )}

        {tab === 'ai' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>ИИ-анализ еды (фото или текст)</Text>
            <TextInput
              style={styles.input}
              value={mealComment}
              onChangeText={setMealComment}
              placeholder="Например: съел чупа-чупс, сколько поднимется?"
              placeholderTextColor="#64748B"
            />
            <Text style={styles.muted}>Когда съедено:</Text>
            <View style={styles.row}>
              {([
                [0, 'Сейчас'],
                [15, '-15м'],
                [30, '-30м'],
                [45, '-45м'],
                [60, '-1ч'],
              ] as const).map(([m, label]) => (
                <Pressable
                  key={m}
                  onPress={() => setEatenAgoMin(m)}
                  style={[styles.agoChip, eatenAgoMin === m && styles.mealChipActive]}
                >
                  <Text style={styles.agoText}>{label}</Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.row}>
              <Pressable disabled={aiBusy || !mealComment.trim()} style={[styles.btnMeal, { flex: 1 }]} onPress={() => void handleMealText()}>
                <Text style={styles.btnText}>По тексту</Text>
              </Pressable>
              <Pressable disabled={aiBusy} style={[styles.btnAccent, { flex: 1 }]} onPress={() => void handleMealPhoto()}>
                <Text style={styles.btnText}>С фото</Text>
              </Pressable>
              <Pressable disabled={aiBusy} style={[styles.btnPrimary, { flex: 1 }]} onPress={() => void handleAiAdvice()}>
                <Text style={styles.btnText}>Совет</Text>
              </Pressable>
            </View>
            {aiBusy && (
              <View style={styles.thinkingRow}>
                <ActivityIndicator color="#38BDF8" />
                <Text style={styles.muted}>{aiStageText || 'Опрашиваем модели…'}</Text>
              </View>
            )}
            {aiCards.filter((c) => c.ok).length >= 2 && (
              <View style={styles.reportBox}>
                <Text style={styles.cardTitle}>Сравнение ответов ({aiCards.filter((c) => c.ok).length} ИИ)</Text>
                {aiCards.filter((c) => c.ok).map((c) => (
                  <View key={`cmp-${c.modelId}`} style={styles.histRow}>
                    <Text style={styles.msgText}>{c.label}</Text>
                    <Text style={styles.muted}>{c.reviewedFromLabel ? 'проверка' : c.modality === 'vision' ? 'фото' : 'текст'}</Text>
                    <Text style={styles.predChip}>
                      {c.carbsGrams != null ? `${c.carbsGrams}г · ${c.xeEstimate ?? '—'}ХЕ` : '—'}
                    </Text>
                  </View>
                ))}
              </View>
            )}
            {aiCards.map((c) => {
              const historyTurns = dialogs[c.modelId] ?? [];
              let detectedRise = null;
              for (let i = historyTurns.length - 1; i >= 0; i--) {
                if (historyTurns[i].role === 'assistant') {
                  const found = parseAiPredictedRiseMmol(historyTurns[i].text, snap.currentMmol);
                  if (found) {
                    detectedRise = found;
                    break;
                  }
                }
              }
              if (!detectedRise && c.summary) {
                detectedRise = parseAiPredictedRiseMmol(c.summary, snap.currentMmol);
              }
              const draftRise = customRiseDrafts[c.modelId] ?? (detectedRise ? String(detectedRise.riseMmol) : '');

              return (
                <View key={c.modelId} style={styles.aiCard}>
                  <Text style={styles.cardTitle}>
                    {c.label} ({c.ok ? 'OK' : c.error})
                  </Text>
                  <Text style={styles.muted}>
                    {c.modality === 'vision' ? 'фото + текст' : 'только текст'}
                    {c.reviewedFromLabel ? ` · анализ ответа ${c.reviewedFromLabel}` : ''}
                  </Text>
                  {c.ok && c.modality === 'vision' && (
                    <Pressable
                      disabled={peerBusy[c.modelId]}
                      style={styles.btnDark}
                      onPress={() => void handlePeerReview(c)}
                    >
                      <Text style={styles.btnText}>
                        {peerBusy[c.modelId] ? 'Передаём…' : 'Передать текстовым ИИ'}
                      </Text>
                    </Pressable>
                  )}
                  {c.carbsGrams != null && <Text style={styles.predChip}>Углеводы: {c.carbsGrams} г · {c.xeEstimate ?? '—'} ХЕ</Text>}
                  {c.summary ? <Text style={styles.muted}>{c.summary.replace(/\*{1,2}/g, '')}</Text> : null}

                  {c.ok && (
                    <View style={styles.dialogWrap}>
                      {historyTurns.map((msg, i) => (
                        <View
                          key={`${c.modelId}-m-${i}`}
                          style={[styles.msgBubble, msg.role === 'user' ? styles.msgUser : styles.msgBot]}
                        >
                          <Text style={styles.msgAuthor}>{msg.role === 'user' ? 'Вы' : c.label}</Text>
                          <Text style={styles.msgText}>{msg.text.replace(/\*{1,2}/g, '')}</Text>
                        </View>
                      ))}
                      {dialogBusy[c.modelId] && (
                        <View style={styles.thinkingRow}>
                          <ActivityIndicator size="small" color="#38BDF8" />
                          <Text style={styles.muted}>Модель отвечает…</Text>
                        </View>
                      )}
                      {dialogErr[c.modelId] ? <Text style={styles.errText}>{dialogErr[c.modelId]}</Text> : null}
                      <View style={styles.row}>
                        <TextInput
                          style={styles.input}
                          value={dialogDrafts[c.modelId] ?? ''}
                          onChangeText={(val) => setDialogDrafts((prev) => ({ ...prev, [c.modelId]: val }))}
                          placeholder="Уточнить или исправить..."
                          placeholderTextColor="#64748B"
                        />
                        <Pressable
                          disabled={dialogBusy[c.modelId]}
                          style={styles.btnAccent}
                          onPress={() => void handleFollowUp(c)}
                        >
                          {dialogBusy[c.modelId] ? (
                            <ActivityIndicator color="#F8FAFC" />
                          ) : (
                            <Text style={styles.btnText}>→</Text>
                          )}
                        </Pressable>
                      </View>

                      <View style={styles.aiRiseBox}>
                        <Text style={styles.aiRiseTitle}>Построить предполагаемый график</Text>
                        {detectedRise && (
                          <Pressable
                            style={styles.aiRiseBtn}
                            onPress={() =>
                              void handleApplyAiRise(detectedRise.riseMmol, `${c.label}: ${detectedRise.label}`)
                            }
                          >
                            <Text style={styles.btnText}>Нанести {detectedRise.label}</Text>
                          </Pressable>
                        )}
                        <View style={styles.row}>
                          <TextInput
                            style={styles.input}
                            value={draftRise}
                            onChangeText={(val) => setCustomRiseDrafts((prev) => ({ ...prev, [c.modelId]: val }))}
                            placeholder="+ммоль/л (например 14)"
                            placeholderTextColor="#64748B"
                            keyboardType="decimal-pad"
                          />
                          <Pressable
                            style={styles.btnMeal}
                            onPress={() => {
                              const n = Number(draftRise.replace(',', '.'));
                              if (Number.isFinite(n) && n >= 0.3 && n <= 30) {
                                void handleApplyAiRise(n, `${c.label}: +${n.toFixed(1)} ммоль/л`);
                              }
                            }}
                          >
                            <Text style={styles.btnText}>На график</Text>
                          </Pressable>
                        </View>
                        <Text style={styles.muted}>Ориентировочная кривая на 120 мин, не мед. расчёт.</Text>
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}

        {tab === 'settings' && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>xDrip+ сервер</Text>
              <TextInput
                style={styles.input}
                autoCapitalize="none"
                autoCorrect={false}
                value={settings.xdripUrl}
                placeholder="http://127.0.0.1:17580"
                placeholderTextColor="#64748B"
                onChangeText={(xdripUrl) => {
                  const next = { ...settings, xdripUrl };
                  setSettings(next);
                  setXdripTestResult(null);
                  void saveAppSettings(next);
                }}
              />
              <Text style={styles.muted}>
                Настройки → ПРОЧИЕ НАСТРОЙКИ → Настройки интеграций с прил... → Веб служба xDrip (ВКЛ), Открытая веб служба (ВЫКЛ).
              </Text>
              <Pressable
                disabled={xdripTestBusy}
                style={styles.btnPrimary}
                onPress={() => void handleTestXdrip()}
              >
                {xdripTestBusy ? (
                  <ActivityIndicator color="#F8FAFC" />
                ) : (
                  <Text style={styles.btnText}>Проверить связь с xDrip+</Text>
                )}
              </Pressable>
              {xdripTestResult && (
                <Text style={{ color: xdripTestResult.ok ? '#34D399' : '#F87171', fontSize: 12, lineHeight: 17 }}>
                  {xdripTestResult.text}
                </Text>
              )}
              <Text style={styles.cardTitle}>Ориентир для модели инсулина</Text>
              <View style={styles.row}>
                <TextInput
                  style={styles.input}
                  keyboardType="decimal-pad"
                  value={String(settings.insulinSensitivity)}
                  placeholder="ISF (2.0)"
                  placeholderTextColor="#64748B"
                  onChangeText={(val) => {
                    const n = Number(val.replace(',', '.'));
                    if (Number.isFinite(n) && n >= 0.5 && n <= 10) {
                      const next = { ...settings, insulinSensitivity: n };
                      setSettings(next);
                      void saveAppSettings(next);
                    }
                  }}
                />
                <TextInput
                  style={styles.input}
                  keyboardType="decimal-pad"
                  value={String(settings.insulinDurationHours)}
                  placeholder="DIA (4 ч)"
                  placeholderTextColor="#64748B"
                  onChangeText={(val) => {
                    const n = Number(val.replace(',', '.'));
                    if (Number.isFinite(n) && n >= 2 && n <= 8) {
                      const next = { ...settings, insulinDurationHours: n };
                      setSettings(next);
                      void saveAppSettings(next);
                    }
                  }}
                />
              </View>
              <Text style={styles.cardTitle}>Ключи ИИ (expo-secure-store)</Text>
              <Text style={styles.muted}>
                Gemini и OpenRouter поддерживают фото; Mistral Small и Groq — бесплатные текстовые модели, проверяющие вывод по фото.
              </Text>
              {([
                ['gemini', 'Gemini (фото + текст)'],
                ['openrouter', 'OpenRouter (Qwen VL + Free текст)'],
                ['mistral', 'Mistral Small (только текст)'],
                ['groq', 'Groq GPT-OSS 120B (только текст)'],
              ] as const).map(([p, label]) => (
                <TextInput
                  key={p}
                  style={styles.input}
                  secureTextEntry
                  value={keys[p]}
                  placeholder={label}
                  placeholderTextColor="#64748B"
                  onChangeText={(val) => {
                    setKeys((prev) => ({ ...prev, [p]: val }));
                    void saveApiKey(p, val);
                  }}
                />
              ))}
              <Pressable
                style={styles.btnDanger}
                onPress={() =>
                  void (async () => {
                    await clearCgmHistory();
                    setSnap((prev) => ({ ...prev, history: [], currentMmol: null }));
                  })()
                }
              >
                <Text style={styles.btnText}>Очистить историю SQLite</Text>
              </Pressable>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Памятка: как подключить xDrip+ к измерению</Text>
              {[
                '1. Откройте xDrip+ на этом же телефоне и убедитесь, что источник данных активен (например, Li3) и приходят свежие замеры.',
                '2. Меню ≡ → «Настройки» → блок «ПРОЧИЕ НАСТРОЙКИ» → выберите «Настройки интеграций с прил...».',
                '3. Прокрутите вниз и включите «Веб служба xDrip» (ВКЛ) — запустится локальный сервер http://127.0.0.1:17580.',
                '4. «Открытая веб служба» оставьте ВЫКЛ (галочка снята), если оба приложения на одном смартфоне. Если всё же включите — обязательно задайте «Secret веб-службы xDrip+».',
                '5. «Локальная трансляция данных» (для NightWatch) и «API службы трансляции» для SiDrip не обязательны. «Включить IoB сообщения в API» можно оставить ВКЛ.',
                '6. В настройках батареи Android для xDrip+ и SiDrip выберите «Без ограничений», чтобы система не усыпляла сервер в фоне.',
                '7. В SiDrip оставьте http://127.0.0.1:17580 и нажмите «Обновить» (или импортируйте JSON / ZIP / SQLite во вкладке «История»).',
              ].map((line) => (
                <Text key={line} style={styles.muted}>{line}</Text>
              ))}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Частые вопросы (FAQ)</Text>
              {[
                {
                  q: 'Почему SiDrip не видит xDrip+ (таймаут или 404)?',
                  a: 'Проверьте путь в xDrip+: Настройки → ПРОЧИЕ НАСТРОЙКИ → Настройки интеграций с прил... → «Веб служба xDrip» (ВКЛ). В SiDrip URL должен начинаться с http:// (не https://): http://127.0.0.1:17580.',
                },
                {
                  q: 'Нужно ли включать «Открытая веб служба» и «Secret веб-службы xDrip+»?',
                  a: 'Нет, если xDrip+ и SiDrip стоят на одном телефоне. «Открытая веб служба» открывает доступ из сети и требует пароль. Пока галочка снята, SiDrip работает локально по 127.0.0.1:17580.',
                },
                {
                  q: 'Обязательна ли «Локальная трансляция данных» и «API службы трансляции»?',
                  a: 'Нет. SiDrip читает стандартную «Веб служба xDrip» (/sgv.json). Эти два переключателя нужны в основном для NightWatch/AAPS и часов, но включённые не мешают.',
                },
                {
                  q: 'Нужен ли интернет для получения сахара?',
                  a: 'Нет. xDrip+ и SiDrip обмениваются данными локально внутри смартфона. Интернет нужен только для ИИ.',
                },
                {
                  q: 'Как работают фото + бесплатные текстовые ИИ?',
                  a: 'Сначала Gemini или OpenRouter Qwen VL описывает фото. Затем этот текст автоматически проверяют OpenRouter Free, Mistral Small и Groq GPT-OSS 120B. Один ключ OpenRouter подходит сразу для Qwen VL и openrouter/free.',
                },
                {
                  q: 'Прогноз и «Правило 15» — это мед. расчёт?',
                  a: 'Нет. Все кривые, IOB и таймер — ориентировочные инструменты дневника самоконтроля. При сомнениях перепроверяйте сахар глюкометром.',
                },
              ].map((item, idx) => {
                const isOpen = openFaq === idx;
                return (
                  <View key={item.q} style={styles.faqItem}>
                    <Pressable onPress={() => setOpenFaq(isOpen ? null : idx)}>
                      <Text style={styles.faqQ}>{isOpen ? '▾ ' : '▸ '}{item.q}</Text>
                    </Pressable>
                    {isOpen && <Text style={styles.faqA}>{item.a}</Text>}
                  </View>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>

      <View style={styles.tabBar}>
        {([
          ['home', 'Обзор'],
          ['history', 'История'],
          ['ai', 'ИИ'],
          ['settings', 'Настройки'],
        ] as const).map(([id, label]) => (
          <Pressable key={id} style={styles.tabBtn} onPress={() => setTab(id)}>
            <Text style={[styles.tabText, tab === id && styles.tabActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>
    </SafeAreaView>
  );
}

const topInset = Platform.OS === 'android' ? Math.max(StatusBar.currentHeight ?? 28, 28) + 8 : 12;

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0F172A', paddingTop: topInset },
  container: { padding: 16, gap: 14, paddingBottom: 80 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  brand: { color: '#F8FAFC', fontSize: 20, fontWeight: '800' },
  badge: { color: '#94A3B8', fontSize: 12 },
  card: { backgroundColor: '#1E293B', borderRadius: 16, padding: 16, gap: 10, borderWidth: 1, borderColor: '#334155' },
  insulinCard: { backgroundColor: '#1E1B4B', borderRadius: 16, padding: 16, gap: 10, borderWidth: 1, borderColor: '#6D28D9' },
  mealCard: { backgroundColor: '#271A0A', borderRadius: 16, padding: 16, gap: 10, borderWidth: 1, borderColor: '#D97706' },
  cardTitle: { color: '#F8FAFC', fontSize: 14, fontWeight: '700' },
  muted: { color: '#94A3B8', fontSize: 12, lineHeight: 17 },
  heroRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  bigVal: { fontSize: 48, fontWeight: '800' },
  unit: { color: '#94A3B8', fontSize: 14 },
  errText: { color: '#FCA5A5', fontSize: 12 },
  chartBox: { height: CHART_H, backgroundColor: '#0F172A', borderRadius: 12, borderWidth: 1, borderColor: '#334155', position: 'relative', overflow: 'hidden', paddingHorizontal: 6 },
  line: { position: 'absolute', left: 0, right: 0, borderTopWidth: 1, borderStyle: 'dashed' },
  dotsRow: { flex: 1, flexDirection: 'row', alignItems: 'flex-end' },
  slot: { flex: 1, height: '100%', alignItems: 'center', position: 'relative' },
  dot: { position: 'absolute', width: 5, height: 5, borderRadius: 3 },
  baseDot: { position: 'absolute', width: 3, height: 3, borderRadius: 2, backgroundColor: '#64748B' },
  predDot: { position: 'absolute', width: 4, height: 4, borderRadius: 2, backgroundColor: '#FBBF24' },
  predRow: { flexDirection: 'row', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
  predChip: { color: '#F8FAFC', fontSize: 12, fontWeight: '700' },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  agoChip: { flex: 1, backgroundColor: '#0F172A', borderWidth: 1, borderColor: '#475569', borderRadius: 8, paddingVertical: 8, alignItems: 'center' },
  agoChipActive: { backgroundColor: '#6D28D9', borderColor: '#A78BFA' },
  mealChipActive: { backgroundColor: '#B45309', borderColor: '#FBBF24' },
  agoText: { color: '#F8FAFC', fontSize: 12, fontWeight: '600' },
  insVal: { color: '#C4B5FD', fontSize: 13, fontWeight: '700' },
  mealVal: { color: '#FCD34D', fontSize: 13, fontWeight: '700' },
  input: { flex: 1, backgroundColor: '#0F172A', color: '#F8FAFC', borderWidth: 1, borderColor: '#334155', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 },
  histRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#334155' },
  histVal: { color: '#34D399', fontSize: 13, fontWeight: '700' },
  aiCard: { backgroundColor: '#0F172A', borderRadius: 10, padding: 12, gap: 6, borderWidth: 1, borderColor: '#334155' },
  dialogWrap: { marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: '#334155', gap: 6 },
  thinkingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  aiRiseBox: { marginTop: 6, padding: 10, borderRadius: 10, backgroundColor: '#271A0A', borderWidth: 1, borderColor: '#B45309', gap: 8 },
  aiRiseTitle: { color: '#FCD34D', fontSize: 12, fontWeight: '700' },
  aiRiseBtn: { backgroundColor: '#B45309', padding: 10, borderRadius: 8, alignItems: 'center' },
  msgBubble: { borderRadius: 10, padding: 8, gap: 2 },
  msgUser: { backgroundColor: '#0C4A6E', marginLeft: 20 },
  msgBot: { backgroundColor: '#1E293B', marginRight: 20 },
  msgAuthor: { color: '#94A3B8', fontSize: 10, fontWeight: '700' },
  msgText: { color: '#F8FAFC', fontSize: 12, lineHeight: 17 },
  btnDark: { backgroundColor: '#334155', padding: 12, borderRadius: 10, alignItems: 'center' },
  btnInsulin: { backgroundColor: '#6D28D9', padding: 12, paddingHorizontal: 10, borderRadius: 10, alignItems: 'center' },
  btnMeal: { backgroundColor: '#D97706', padding: 12, paddingHorizontal: 10, borderRadius: 10, alignItems: 'center' },
  btnPrimary: { backgroundColor: '#059669', padding: 12, paddingHorizontal: 16, borderRadius: 10, alignItems: 'center' },
  btnAccent: { backgroundColor: '#1D4ED8', padding: 12, paddingHorizontal: 16, borderRadius: 10, alignItems: 'center' },
  btnDanger: { backgroundColor: '#991B1B', padding: 12, borderRadius: 10, alignItems: 'center' },
  btnRule15: { backgroundColor: '#DC2626', padding: 12, borderRadius: 10, alignItems: 'center' },
  btnText: { color: '#F8FAFC', fontWeight: '700', fontSize: 13 },
  staleBanner: { backgroundColor: '#451A03', borderWidth: 1, borderColor: '#D97706', borderRadius: 12, padding: 12 },
  staleText: { color: '#FDE68A', fontSize: 12, fontWeight: '600', lineHeight: 17 },
  rule15Card: { backgroundColor: '#3B0A0A', borderRadius: 16, padding: 14, gap: 8, borderWidth: 1, borderColor: '#EF4444' },
  rule15Title: { color: '#FECACA', fontSize: 14, fontWeight: '800' },
  timerBadge: { flex: 1, backgroundColor: '#7F1D1D', borderRadius: 10, paddingVertical: 10, paddingHorizontal: 12, alignItems: 'center' },
  timerText: { color: '#FEE2E2', fontSize: 13, fontWeight: '800' },
  tirBar: { flexDirection: 'row', height: 12, borderRadius: 6, overflow: 'hidden', backgroundColor: '#0F172A', gap: 1 },
  tirSeg: { height: '100%' },
  tirChip: { fontSize: 11, fontWeight: '700' },
  agpWrap: { flexDirection: 'row', height: 92, alignItems: 'flex-end', gap: 4, paddingTop: 4 },
  agpCol: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'flex-end', gap: 2 },
  agpTrack: { flex: 1, width: '100%', justifyContent: 'flex-end', alignItems: 'center', backgroundColor: '#0F172A', borderRadius: 4, overflow: 'hidden' },
  agpBar: { width: '100%', borderRadius: 3 },
  agpVal: { color: '#CBD5E1', fontSize: 9, fontWeight: '700' },
  agpLbl: { color: '#94A3B8', fontSize: 9 },
  reportBox: { backgroundColor: '#0F172A', borderRadius: 10, padding: 10, borderWidth: 1, borderColor: '#334155' },
  reportText: { color: '#E2E8F0', fontSize: 11, lineHeight: 16 },
  faqItem: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: '#334155', gap: 4 },
  faqQ: { color: '#F8FAFC', fontSize: 12, fontWeight: '700' },
  faqA: { color: '#94A3B8', fontSize: 12, lineHeight: 17 },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderTopColor: '#334155', backgroundColor: '#0F172A', paddingVertical: 8 },
  tabBtn: { flex: 1, alignItems: 'center', paddingVertical: 8 },
  tabText: { color: '#94A3B8', fontSize: 12, fontWeight: '600' },
  tabActive: { color: '#38BDF8' },
});
