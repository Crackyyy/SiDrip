import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  AppStateStatus,
  LayoutChangeEvent,
  Linking,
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
  BroadcastStatus,
  EMPTY_BROADCAST_STATUS,
  clearBroadcastBuffer,
  subscribeBroadcastUpdates,
  syncBroadcastSnapshot,
} from './src/services/broadcastService';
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
import {
  SavedMonthlyArchive,
  buildMonthlyExportFromDb,
  exportSavedArchiveToUserFolder,
  getLast30DaysPeriod,
  getPreviousMonthPeriod,
  listMonthlyArchives,
  saveBundleToUserFolder,
  saveMonthlyArchiveInternal,
} from './src/utils/monthlyReport';
import { useResponsive } from './src/utils/responsive';
import { XdripVectorDial } from './src/components/XdripVectorDial';
import { ALL_AI_MODELS, TEXT_REVIEW_MODELS } from './src/config/visionModels';
import { ClarificationTurn, ModelResponseCard, MultiAiClient } from './src/services/ai/multiAiClient';

type Tab = 'home' | 'history' | 'ai' | 'settings';

const FONT_SANS = Platform.select({ android: 'sans-serif', ios: 'System', default: undefined });
const FONT_MEDIUM = Platform.select({ android: 'sans-serif-medium', ios: 'System', default: undefined });
const FONT_MONO = Platform.select({ android: 'monospace', ios: 'Menlo', default: 'monospace' });

const WINDOWS: Array<{ hours: number; label: string }> = [
  { hours: 3, label: '3ч' },
  { hours: 6, label: '6ч' },
  { hours: 12, label: '12ч' },
  { hours: 24, label: '24ч' },
  { hours: 0, label: 'Все' },
];

const aiClient = new MultiAiClient(28_000);

function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatElapsed(ts: number | null, nowTs: number): string {
  if (!ts) return 'нет замеров';
  const diffMin = Math.max(0, Math.floor((nowTs - ts) / 60000));
  if (diffMin === 0) return 'только что';
  if (diffMin < 60) return `${diffMin} мин назад`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return `${h} ч ${m} мин назад`;
}

function downsample<T>(items: T[], maxItems: number): T[] {
  if (items.length <= maxItems) return items;
  const step = (items.length - 1) / (maxItems - 1);
  const out: T[] = [];
  for (let i = 0; i < maxItems; i++) {
    out.push(items[Math.round(i * step)]);
  }
  return out;
}

interface AndroidErrorGuide {
  title: string;
  hint: string;
  steps: string[];
  needsSettings?: boolean;
}

function getAndroidErrorGuide(
  rawError: string | null | undefined,
  context: 'ai' | 'cgm' | 'general' = 'general',
): AndroidErrorGuide {
  const low = String(rawError ?? '').trim().toLowerCase();

  if (/missing_key|ключ не указан|ключ api не добавлен/.test(low)) {
    return {
      title: 'Не добавлен ключ доступа к ИИ',
      hint: 'Без ключа эта модель не может отвечать на запросы.',
      steps: [
        'Откройте «Настройки» → «Как получить API-ключ».',
        'Создайте бесплатный ключ (OpenRouter подходит сразу для фото и текста).',
        'Вставьте ключ в «Настройки» и сохраните.',
        'Вернитесь в «ИИ-анализ» и повторите запрос.',
      ],
      needsSettings: true,
    };
  }

  if (
    /unknownhostexception|unable to resolve host|no address associated|network request failed|failed to fetch|enotfound|eai_again|не удаётся связаться|нет связи с сервером/.test(
      low,
    )
  ) {
    return {
      title: 'Не удаётся связаться с сервером',
      hint: 'Нет стабильного интернета или блокируется адрес сервиса.',
      steps: [
        'Проверьте, включён ли Wi-Fi или мобильный интернет и открываются ли сайты.',
        'Если включён VPN — переподключите его или выберите другой сервер.',
        'Включите и выключите режим «В самолёте» на 5–10 секунд.',
        'Если включён «Частный DNS» в настройках Android, временно отключите его.',
      ],
    };
  }

  if (/http 503|high demand|unavailable|overloaded|502|504|500|перегружен/.test(low)) {
    return {
      title: 'Сервис ИИ временно перегружен',
      hint: 'На стороне сервера сейчас много запросов — обычно это быстро проходит.',
      steps: [
        'Подождите 30–60 секунд и повторите попытку.',
        'Если ошибка повторяется, попробуйте отправить описание текстом вместо фото.',
        'Добавьте запасной бесплатный ключ OpenRouter, Mistral или Groq в «Настройках».',
      ],
      needsSettings: true,
    };
  }

  if (/http 429|resource_exhausted|rate limit|quota|лимит/.test(low)) {
    return {
      title: 'Временный лимит запросов исчерпан',
      hint: 'На бесплатном тарифе ограниченное число запросов в минуту.',
      steps: [
        'Подождите 1–2 минуты перед следующей попыткой.',
        'Не отправляйте несколько фото подряд без паузы.',
        'Добавьте ключ другого бесплатного сервиса в «Настройках».',
      ],
      needsSettings: true,
    };
  }

  if (/http 401|http 403|api_key_invalid|permission_denied|неверный ключ|не принят/.test(low)) {
    return {
      title: 'Ключ API не принят или заблокирован',
      hint: 'Сервер отклонил ключ либо доступ ограничен по региону.',
      steps: [
        'Проверьте, что ключ скопирован полностью, без пробелов и переносов строк.',
        'Убедитесь в личном кабинете сервиса, что ключ активен.',
        'Для Gemini проверьте, что VPN подключён к поддерживаемой стране.',
        'Сохраните актуальный ключ в «Настройках» и повторите.',
      ],
      needsSettings: true,
    };
  }

  if (/aborterror|aborted|timeout|таймаут|не успел прийти|время ожидания/.test(low)) {
    return {
      title: 'Ответ не успел прийти вовремя',
      hint: 'Соединение медленное или сервер долго обрабатывает запрос.',
      steps: [
        'Проверьте сигнал сети или переподключите VPN.',
        'Попробуйте отправить текст вместо большого фото.',
        'Повторите запрос через 15–30 секунд.',
      ],
    };
  }

  if (
    context === 'cgm' ||
    /127.0.0.1:17580|xdrip|sgv.json|econnrefused|http 404|broadcast|sibiglucopro/.test(low)
  ) {
    return {
      title: 'Нет связи с источником замеров',
      hint: 'SiDrip не получил свежие данные от xDrip+ или SibiGlucoPro.',
      steps: [
        'Откройте xDrip+ / SibiGlucoPro и проверьте, что приходят свежие показания датчика.',
        'Для xDrip+: ≡ → Настройки → Прочие настройки → Настройки интеграций с прил... → включите «Веб служба xDrip».',
        'Проверьте адрес http://127.0.0.1:17580 в «Настройках» SiDrip.',
        'В настройках батареи Android выберите «Без ограничений» для обоих приложений.',
      ],
      needsSettings: true,
    };
  }

  return {
    title: 'Не удалось выполнить запрос',
    hint: 'Произошёл временный сбой связи или сервиса.',
    steps: [
      'Проверьте интернет и переподключите VPN (если используется).',
      'Подождите 15–30 секунд и повторите действие.',
      'Если ошибка не проходит, проверьте настройки в разделе «Настройки».',
    ],
    needsSettings: true,
  };
}

const ErrorFixNotice: React.FC<{
  rawError: string;
  context?: 'ai' | 'cgm' | 'general';
  onOpenSettings?: () => void;
}> = ({ rawError, context = 'general', onOpenSettings }) => {
  const [open, setOpen] = useState(false);
  const guide = getAndroidErrorGuide(rawError, context);
  return (
    <View style={styles.errHelpBox}>
      <View style={styles.errHelpTop}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text maxFontSizeMultiplier={1.2} style={styles.errHelpTitle}>
            {guide.title}
          </Text>
          <Text maxFontSizeMultiplier={1.2} style={styles.errHelpHint}>
            {guide.hint}
          </Text>
        </View>
        <Pressable
          style={styles.errFixBtn}
          onPress={() => setOpen((v) => !v)}
          hitSlop={6}
        >
          <Text maxFontSizeMultiplier={1.15} style={styles.errFixBtnText}>
            {open ? 'Скрыть ▲' : 'Как это исправить'}
          </Text>
        </Pressable>
      </View>
      {open && (
        <View style={styles.errFixSteps}>
          {guide.steps.map((step, idx) => (
            <View key={idx} style={styles.errStepRow}>
              <View style={styles.errStepNum}>
                <Text style={styles.errStepNumText}>{idx + 1}</Text>
              </View>
              <Text maxFontSizeMultiplier={1.2} style={styles.errStepText}>
                {step}
              </Text>
            </View>
          ))}
          {guide.needsSettings && onOpenSettings && (
            <Pressable style={[styles.btnOutline, { marginTop: 4, minHeight: 40 }]} onPress={onOpenSettings}>
              <Text style={[styles.btnOutlineText, { color: '#7DD3FC', fontSize: 11.5 }]}>
                Открыть Настройки →
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
};

interface LineSeg {
  key: string;
  left: number;
  top: number;
  width: number;
  angle: number;
  color: string;
  thickness: number;
  opacity?: number;
}

function makeSegment(
  key: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  thickness: number,
  opacity = 1
): LineSeg | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.sqrt(dx * dx + dy * dy);
  if (!Number.isFinite(len) || len < 0.5) return null;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  return {
    key,
    left: cx - len / 2,
    top: cy - thickness / 2,
    width: len,
    angle: Math.atan2(dy, dx),
    color,
    thickness,
    opacity,
  };
}

export default function App() {
  const r = useResponsive();
  const CHART_H = r.chartH;
  const AGP_H = r.agpH;
  const Y_AXIS_W = r.yAxisW;
  const dyn = useMemo(
    () => ({
      topBar: { paddingHorizontal: r.padH + 2, paddingVertical: r.isCompact ? 9 : 11 },
      container: {
        paddingHorizontal: r.padH,
        paddingTop: r.padH,
        paddingBottom: Math.max(24, r.ms(28, 0.4)),
        gap: r.cardGap,
        width: '100%' as const,
        maxWidth: r.contentMaxWidth,
        alignSelf: 'center' as const,
      },
      card: { padding: r.cardPad, gap: r.isCompact ? 9 : 11 },
      heroVal: { fontSize: r.heroFontSize, letterSpacing: r.isCompact ? -1.2 : -1.5 },
      actionBtn: { minWidth: r.isCompact ? ('46%' as const) : ('22%' as const), paddingVertical: r.isCompact ? 10 : 9, paddingHorizontal: r.isCompact ? 8 : 10 },
      milestoneCard: { minWidth: r.isCompact ? ('44%' as const) : ('28%' as const), padding: r.isCompact ? 8 : 9 },
      chartOuter: { height: r.chartH },
      yAxis: { width: r.yAxisW, height: r.chartH },
      chartCanvas: { height: r.chartH },
      agpOuter: { height: r.agpH },
      yAxisAgp: { width: r.yAxisW, height: r.agpH },
      agpCanvas: { height: r.agpH },
      tirVal: { fontSize: r.fs(12.5) },
      tirLbl: { fontSize: r.fs(9.5) },
      kpiVal: { fontSize: r.fs(14) },
      cardTitle: { fontSize: r.fs(14) },
      tabBtn: { minHeight: Math.max(48, r.ms(50, 0.35)), paddingVertical: r.isCompact ? 10 : 12 },
      tabText: { fontSize: r.fs(12) },
    }),
    [r.padH, r.cardPad, r.cardGap, r.chartH, r.agpH, r.yAxisW, r.heroFontSize, r.isCompact, r.contentMaxWidth, r.ms, r.fs]
  );

  const [tab, setTab] = useState<Tab>('home');
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [keys, setKeys] = useState<ApiKeysMap>({ openrouter: '', gemini: '', mistral: '', groq: '' });
  const [insulinEntries, setInsulinEntries] = useState<InsulinEntry[]>([]);
  const [mealEntries, setMealEntries] = useState<MealForecastEntry[]>([]);
  const [showInsulin, setShowInsulin] = useState(false);
  const [showMeal, setShowMeal] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [windowHours, setWindowHours] = useState<number>(6);
  const [showForecast, setShowForecast] = useState<boolean>(true);
  const [chartFullScale, setChartFullScale] = useState<boolean>(false);
  const [plotWidth, setPlotWidth] = useState<number>(() => Math.max(200, Math.round(r.contentMaxWidth - r.padH * 2 - r.cardPad * 2 - r.yAxisW - 2)));
  const [agpPlotWidth, setAgpPlotWidth] = useState<number>(() => Math.max(200, Math.round(r.contentMaxWidth - r.padH * 2 - r.cardPad * 2 - r.yAxisW - 2)));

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
  const [manualFeedback, setManualFeedback] = useState<string | null>(null);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [mealComment, setMealComment] = useState('');
  const [eatenAgoMin, setEatenAgoMin] = useState(0);
  const [aiCards, setAiCards] = useState<ModelResponseCard[]>([]);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiStageText, setAiStageText] = useState('');
  const [aiError, setAiError] = useState<string | null>(null);
  const [peerBusy, setPeerBusy] = useState<Record<string, boolean>>({});
  const [dialogs, setDialogs] = useState<Record<string, ClarificationTurn[]>>({});
  const [dialogDrafts, setDialogDrafts] = useState<Record<string, string>>({});
  const [dialogBusy, setDialogBusy] = useState<Record<string, boolean>>({});
  const [dialogErr, setDialogErr] = useState<Record<string, string>>({});
  const [hypoTimerEndTs, setHypoTimerEndTs] = useState<number | null>(null);
  const [nowTs, setNowTs] = useState<number>(() => Date.now());
  const [showReportPreview, setShowReportPreview] = useState(false);
  const [monthlyArchives, setMonthlyArchives] = useState<SavedMonthlyArchive[]>([]);
  const [monthlyBusy, setMonthlyBusy] = useState(false);
  const [monthlyMsg, setMonthlyMsg] = useState<string | null>(null);
  const [openKeyGuide, setOpenKeyGuide] = useState<string | null>(null);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [xdripTestBusy, setXdripTestBusy] = useState(false);
  const [xdripTestResult, setXdripTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [broadcastStatus, setBroadcastStatus] = useState<BroadcastStatus>(EMPTY_BROADCAST_STATUS);
  const [lastSyncOkTs, setLastSyncOkTs] = useState<number | null>(null);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const autoMonthlyInFlightRef = useRef<string | null>(null);
  const appStateRef = useRef<AppStateStatus>((AppState.currentState as AppStateStatus | null | undefined) ?? 'active');

  useEffect(() => {
    void (async () => {
      const [s, k, h, ins, meals, archives] = await Promise.all([
        loadAppSettings(),
        loadApiKeys(),
        getCgmHistory(72),
        getRecentInsulinEntries(24),
        getRecentMealForecasts(24),
        listMonthlyArchives(),
      ]);
      setSettings(s);
      setKeys(k);
      setInsulinEntries(ins);
      setMealEntries(meals);
      setMonthlyArchives(archives);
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
      if (s.dataSource === 'direct_broadcast') {
        const res = await syncBroadcastSnapshot(72);
        setBroadcastStatus(res.status);
        setSnap(res.snapshot);
        if (res.status.lastReceivedAt) setLastSyncOkTs(res.status.lastReceivedAt);
      }
    })();
  }, []);

  const checkAutoMonthlyExport = useCallback(async (cfg: AppSettings) => {
    if (!cfg.autoMonthlyExportEnabled) return;
    const now = new Date();
    if (now.getDate() < cfg.autoMonthlyExportDay) return;
    const prevMonth = getPreviousMonthPeriod(now.getTime());
    if (cfg.lastAutoExportMonth === prevMonth.key) return;
    if (autoMonthlyInFlightRef.current === prevMonth.key) return;
    autoMonthlyInFlightRef.current = prevMonth.key;
    try {
      const bundle = await buildMonthlyExportFromDb({
        period: prevMonth,
        targetMinMmol: cfg.targetMinMmol,
        targetMaxMmol: cfg.targetMaxMmol,
      });
      if (bundle.cgmCount === 0) return;
      const savedUri = await saveMonthlyArchiveInternal(bundle.filename, bundle.zipBytes);
      const nextCfg: AppSettings = {
        ...cfg,
        lastAutoExportMonth: prevMonth.key,
        lastAutoExportPath: savedUri,
      };
      setSettings(nextCfg);
      await saveAppSettings(nextCfg);
      setMonthlyArchives(await listMonthlyArchives());
      setMonthlyMsg(`Автоархив за ${prevMonth.label} готов: ${bundle.cgmCount} замеров CGM (${bundle.filename}).`);
    } catch {
      autoMonthlyInFlightRef.current = null;
    }
  }, []);

  useEffect(() => {
    void checkAutoMonthlyExport(settings);
  }, [
    settings.autoMonthlyExportEnabled,
    settings.autoMonthlyExportDay,
    settings.lastAutoExportMonth,
    checkAutoMonthlyExport,
  ]);

  const refresh = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRefreshing(true);
    try {
      if (settings.dataSource === 'direct_broadcast') {
        const res = await syncBroadcastSnapshot(72);
        setBroadcastStatus(res.status);
        setSnap(res.snapshot);
        if (res.status.lastReceivedAt) setLastSyncOkTs(res.status.lastReceivedAt);
      } else {
        const next = await syncXdripSnapshot(settings.xdripUrl, 72, ctrl.signal);
        setSnap(next);
        if (!next.offlineFallback) setLastSyncOkTs(Date.now());
      }
    } finally {
      inFlightRef.current = false;
      abortRef.current = null;
      setRefreshing(false);
    }
  }, [settings.dataSource, settings.xdripUrl]);

  const handleTestXdrip = useCallback(async () => {
    setXdripTestBusy(true);
    setXdripTestResult(null);
    try {
      if (settings.dataSource === 'direct_broadcast') {
        const res = await syncBroadcastSnapshot(72);
        setBroadcastStatus(res.status);
        setSnap(res.snapshot);
        if (res.status.lastReceivedAt) setLastSyncOkTs(res.status.lastReceivedAt);
        if (!res.status.available) {
          setXdripTestResult({
            ok: false,
            text: 'Нативный приёмник доступен только в собранном APK (Android).',
          });
        } else if (res.status.totalCount > 0) {
          const lastText = res.status.lastMmol ? `${res.status.lastMmol} ммоль/л` : 'пакет принят (см. поля ниже)';
          setXdripTestResult({
            ok: true,
            text: `Принято пакетов: ${res.status.totalCount} · последний: ${lastText}`,
          });
        } else {
          setXdripTestResult({
            ok: false,
            text: 'Приёмник слушает, но пакетов пока не было. Подождите 1–5 мин до следующего замера в SibiGlucoPro.',
          });
        }
        return;
      }

      const next = await syncXdripSnapshot(settings.xdripUrl, 72);
      setSnap(next);
      if (!next.offlineFallback) {
        setLastSyncOkTs(Date.now());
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
  }, [settings.dataSource, settings.xdripUrl]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      const wasBg = appStateRef.current.match(/inactive|background/);
      appStateRef.current = nextState;
      const isBg = nextState === 'background' || nextState === 'inactive';
      setBgPaused(isBg);
      if (isBg && abortRef.current) abortRef.current.abort();
      if (wasBg && nextState === 'active') {
        void refresh();
        void checkAutoMonthlyExport(settings);
      }
    });
    return () => sub.remove();
  }, [refresh, checkAutoMonthlyExport, settings]);

  useEffect(() => {
    if (settings.dataSource !== 'direct_broadcast') return;
    return subscribeBroadcastUpdates(() => {
      void refresh();
    });
  }, [settings.dataSource, refresh]);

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

  useEffect(() => {
    if (hypoTimerEndTs !== null && nowTs >= hypoTimerEndTs) {
      setHypoTimerEndTs(null);
    }
  }, [hypoTimerEndTs, nowTs]);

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
        mealEntries,
        {
          enabled: settings.autoCorrectForecast,
          resetTs: settings.autoCorrectResetTs || null,
        }
      ),
    [snap.history, insulinEntries, mealEntries, settings.targetMinMmol, settings.targetMaxMmol, settings.insulinSensitivity, settings.insulinDurationHours, settings.autoCorrectForecast, settings.autoCorrectResetTs]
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
        titrPct: 0,
        griScore: 0,
        lbgi: 0,
        hbgi: 0,
        agpBlocks: [] as Array<{ label: string; count: number; p10: number; p25: number; p50: number; p75: number; p90: number; median: number }>,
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
    let titrCount = 0;
    let attdVLow = 0;
    let attdLow = 0;
    let attdHigh = 0;
    let attdVHigh = 0;
    let lbgiSum = 0;
    let hbgiSum = 0;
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

      if (p.mmol >= 3.9 && p.mmol <= 7.8) titrCount++;
      if (p.mmol < 3.0) attdVLow++;
      else if (p.mmol < 3.9) attdLow++;
      else if (p.mmol > 13.9) attdVHigh++;
      else if (p.mmol > 10.0) attdHigh++;

      const xMg = Math.max(1.0, p.mmol * 18.0182);
      const f = 1.509 * (Math.pow(Math.log(xMg), 1.084) - 5.381);
      if (f < 0) lbgiSum += 10 * f * f;
      else if (f > 0) hbgiSum += 10 * f * f;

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
      if (!vals.length) return { label, count: 0, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, median: 0 };
      const sorted = [...vals].sort((a, b) => a - b);
      const p10 = Number(quantile(sorted, 0.1).toFixed(1));
      const p25 = Number(quantile(sorted, 0.25).toFixed(1));
      const p50 = Number(quantile(sorted, 0.5).toFixed(1));
      const p75 = Number(quantile(sorted, 0.75).toFixed(1));
      const p90 = Number(quantile(sorted, 0.9).toFixed(1));
      return { label, count: sorted.length, p10, p25, p50, p75, p90, median: p50 };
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
    const griHypo = (attdVLow / n) * 100 + 0.8 * ((attdLow / n) * 100);
    const griHyper = (attdVHigh / n) * 100 + 0.5 * ((attdHigh / n) * 100);
    const griScore = Math.min(100, Math.round(3.0 * griHypo + 1.6 * griHyper));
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
      titrPct: Math.round((titrCount / n) * 100),
      griScore,
      lbgi: Number((lbgiSum / n).toFixed(1)),
      hbgi: Number((hbgiSum / n).toFixed(1)),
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

  const statusInfo = useMemo(() => {
    if (snap.currentMmol == null) {
      return { glyph: '—', label: 'Нет данных', color: '#94A3B8', numberColor: '#E2E8F0' };
    }
    if (snap.currentMmol < settings.targetMinMmol) {
      return { glyph: '↓', label: 'Ниже целевого коридора', color: '#F87171', numberColor: '#F87171' };
    }
    if (snap.currentMmol > settings.targetMaxMmol) {
      return { glyph: '↑', label: 'Выше целевого коридора', color: '#FBBF24', numberColor: '#FBBF24' };
    }
    return { glyph: '✓', label: 'В целевом коридоре', color: '#34D399', numberColor: '#F8FAFC' };
  }, [snap.currentMmol, settings.targetMinMmol, settings.targetMaxMmol]);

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
      settings.targetMinMmol > 3.0
        ? `  • 3.0–${(settings.targetMinMmol - 0.1).toFixed(1)}: ${clinicalStats.lowPct}% (всего низких: ${clinicalStats.belowPct}%, цель <4%)`
        : `  • <${settings.targetMinMmol.toFixed(1)}: ${clinicalStats.belowPct}% (цель <4%)`,
      `  • Норма (TIR): ${clinicalStats.inRangePct}% (цель ≥70%)`,
      `  • ${(settings.targetMaxMmol + 0.1).toFixed(1)}–13.9: ${clinicalStats.highPct}% (цель <25%)`,
      `  • >13.9: ${clinicalStats.veryHighPct}% (цель <5%)`,
      `TITR (3.9–7.8): ${clinicalStats.titrPct}% · GRI: ${clinicalStats.griScore}/100 · LBGI: ${clinicalStats.lbgi.toFixed(1)} · HBGI: ${clinicalStats.hbgi.toFixed(1)}`,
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
      const history = await getCgmHistory(72);
      const last = history[history.length - 1] ?? null;
      const prevPt = history.length > 1 ? history[history.length - 2] : null;
      setSnap((prev) => ({
        ...prev,
        history,
        currentMmol: last?.mmol ?? prev.currentMmol,
        deltaMmol: last && prevPt ? Number((last.mmol - prevPt.mmol).toFixed(1)) : prev.deltaMmol,
        direction: last?.direction ?? prev.direction,
        lastTs: last?.ts ?? prev.lastTs,
        source: last?.source ?? prev.source,
      }));
      setImportMsg(`Импортировано записей: ${res.imported} (${res.mode})`);
    } catch (err) {
      setImportMsg(err instanceof Error ? err.message : 'Ошибка импорта');
    }
  };

  const handleAddManual = async () => {
    const v = Number(manualInput.replace(',', '.'));
    if (!Number.isFinite(v) || v < 0.1 || v > 30) {
      setManualFeedback('Введите значение от 0.1 до 30.0 ммоль/л.');
      return;
    }
    await upsertCgmPoints([{ ts: Date.now(), mmol: v, direction: 'Flat', source: 'manual' }]);
    const history = await getCgmHistory(72);
    const last = history[history.length - 1] ?? null;
    const prevPt = history.length > 1 ? history[history.length - 2] : null;
    setManualInput('');
    setManualFeedback(`Замер ${v.toFixed(1)} ммоль/л сохранён.`);
    setSnap((prev) => ({
      ...prev,
      history,
      currentMmol: last?.mmol ?? v,
      deltaMmol: last && prevPt ? Number((last.mmol - prevPt.mmol).toFixed(1)) : null,
      direction: last?.direction ?? 'Flat',
      lastTs: last?.ts ?? Date.now(),
      source: 'manual',
    }));
    setTimeout(() => setManualFeedback(null), 3500);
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
    const base = snap.currentMmol ?? 6.0;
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

  const handleExportMonthlyZip = async (mode: 'last30' | 'prevMonth') => {
    if (monthlyBusy) return;
    setMonthlyBusy(true);
    setMonthlyMsg(null);
    try {
      const period = mode === 'last30' ? getLast30DaysPeriod() : getPreviousMonthPeriod();
      const bundle = await buildMonthlyExportFromDb({
        period,
        targetMinMmol: settings.targetMinMmol,
        targetMaxMmol: settings.targetMaxMmol,
      });
      if (bundle.cgmCount === 0) {
        setMonthlyMsg(`За период «${period.label}» пока нет замеров CGM в базе SQLite.`);
        return;
      }
      const savedUri = await saveMonthlyArchiveInternal(bundle.filename, bundle.zipBytes);
      setMonthlyArchives(await listMonthlyArchives());
      if (mode === 'prevMonth') {
        const nextCfg: AppSettings = { ...settings, lastAutoExportMonth: period.key, lastAutoExportPath: savedUri };
        setSettings(nextCfg);
        await saveAppSettings(nextCfg);
      }
      const folderRes = await saveBundleToUserFolder(bundle.filename, bundle.zipBytes);
      setMonthlyMsg(`${folderRes.message} (${bundle.cgmCount} замеров CGM, ${bundle.insulinCount} инъекций, ${bundle.mealCount} еды).`);
    } catch (err) {
      setMonthlyMsg(err instanceof Error ? err.message : 'Ошибка формирования ежемесячного архива.');
    } finally {
      setMonthlyBusy(false);
    }
  };

  const handleShareMonthlySummary = async () => {
    if (monthlyBusy) return;
    setMonthlyBusy(true);
    try {
      const bundle = await buildMonthlyExportFromDb({
        period: getLast30DaysPeriod(),
        targetMinMmol: settings.targetMinMmol,
        targetMaxMmol: settings.targetMaxMmol,
      });
      await Share.share({ message: bundle.summaryText });
    } catch {
      setMonthlyMsg('Не удалось открыть меню отправки.');
    } finally {
      setMonthlyBusy(false);
    }
  };

  const handleExportSavedArchive = async (archive: SavedMonthlyArchive) => {
    if (monthlyBusy) return;
    setMonthlyBusy(true);
    try {
      const res = await exportSavedArchiveToUserFolder(archive);
      setMonthlyMsg(res.message);
    } catch (err) {
      setMonthlyMsg(err instanceof Error ? err.message : 'Не удалось сохранить архив.');
    } finally {
      setMonthlyBusy(false);
    }
  };

  const handleAiAdvice = async () => {
    setAiError(null);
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
    setAiError(null);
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

  const runMealPhotoAnalysis = async (base64: string) => {
    setAiError(null);
    setAiBusy(true);
    setAiStageText('Шаг 1: фото → Шаг 2: текстовые ИИ…');
    setDialogs({});
    setDialogDrafts({});
    setDialogErr({});
    try {
      const cards = await aiClient.requestMealPhotoAll(ALL_AI_MODELS, keys, {
        currentMmol: snap.currentMmol,
        imageBase64: base64,
        comment: mealComment,
        minutesAgo: eatenAgoMin,
        params: settings,
        clarifications: [],
      });
      setAiCards(cards);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Не удалось проанализировать фото.');
    } finally {
      setAiBusy(false);
      setAiStageText('');
    }
  };

  const handleMealCamera = async () => {
    setAiError(null);
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        setAiError('Нет доступа к камере. Разрешите камеру для SiDrip в настройках Android.');
        return;
      }
      const res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        base64: true,
        quality: 0.7,
      });
      if (res.canceled || !res.assets?.[0]?.base64) return;
      await runMealPhotoAnalysis(res.assets[0].base64);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Не удалось открыть камеру.');
    }
  };

  const handleMealPhoto = async () => {
    setAiError(null);
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        base64: true,
        quality: 0.7,
      });
      if (res.canceled || !res.assets?.[0]?.base64) return;
      await runMealPhotoAnalysis(res.assets[0].base64);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Не удалось открыть галерею.');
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

  const onPlotLayout = useCallback((e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 40) setPlotWidth(w);
  }, []);

  const onAgpLayout = useCallback((e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 40) setAgpPlotWidth(w);
  }, []);

  // Build full line-segment glucose chart matching Web Preview
  const chartModel = useMemo(() => {
    const sorted = [...snap.history].sort((a, b) => a.ts - b.ts);
    const padTop = 10;
    const padBottom = 10;
    const innerH = CHART_H - padTop - padBottom;

    if (!sorted.length) {
      return {
        empty: true,
        yTicks: [3.9, 10.0],
        toY: (v: number) => padTop + innerH * (1 - (v - 2) / 14),
        minTs: 0,
        maxTs: 1,
        nowX: plotWidth * 0.72,
        histSegments: [] as LineSeg[],
        baseSegments: [] as LineSeg[],
        predSegments: [] as LineSeg[],
        coneBars: [] as Array<{ key: string; left: number; width: number; top: number; height: number }>,
        markers: [] as Array<{ key: string; x: number; color: string; label: string }>,
        lastPoint: null as { x: number; y: number; color: string } | null,
        sparseDots: [] as Array<{ key: string; x: number; y: number }>,
        xLabels: [] as Array<{ key: string; left: number; text: string; muted?: boolean }>,
        predColor: '#38BDF8',
        coneColor: 'rgba(56, 189, 248, 0.16)',
      };
    }

    const last = sorted[sorted.length - 1];
    const filteredRaw = windowHours > 0
      ? sorted.filter((p) => last.ts - p.ts <= windowHours * 3600 * 1000)
      : sorted;
    const histFull = filteredRaw.length >= 2 ? filteredRaw : sorted.slice(-Math.min(20, sorted.length));
    const hist = downsample(histFull, 85);
    const pred = showForecast && forecast.hasEnoughData ? forecast.points : [];
    const lastPred = pred[pred.length - 1] ?? null;

    const minTs = hist[0].ts;
    const maxTs = lastPred ? lastPred.ts : last.ts + 5 * 60000;
    const spanTs = Math.max(10 * 60000, maxTs - minTs);

    const toX = (ts: number) => Math.max(0, Math.min(plotWidth, ((ts - minTs) / spanTs) * plotWidth));

    let minY = 0.1;
    let maxY = 30.0;
    let yTicks = [30, 20, 10, 3.9, 0.1];
    if (!chartFullScale) {
      const vals = [
        ...hist.map((p) => p.mmol),
        ...pred.map((p) => p.lowMmol),
        ...pred.map((p) => p.highMmol),
        ...pred.map((p) => p.baselineMmol),
        settings.targetMinMmol,
        settings.targetMaxMmol,
      ];
      minY = Math.max(0.1, Math.floor((Math.min(...vals) - 0.8) * 2) / 2);
      maxY = Math.min(30, Math.ceil((Math.max(...vals) + 0.9) * 2) / 2);
      if (maxY - minY < 4) maxY = Math.min(30, minY + 4);
      const step = (maxY - minY) / 4;
      yTicks = [maxY, maxY - step, maxY - step * 2, maxY - step * 3, minY].map((v) => Math.round(v * 10) / 10);
    }
    const spanY = Math.max(1, maxY - minY);
    const toY = (v: number) => {
      const clamped = Math.max(minY, Math.min(maxY, v));
      return padTop + innerH * (1 - (clamped - minY) / spanY);
    };

    const histSegments: LineSeg[] = [];
    for (let i = 1; i < hist.length; i++) {
      const a = hist[i - 1];
      const b = hist[i];
      if (b.ts - a.ts > 25 * 60000) continue;
      const seg = makeSegment(`hs-${i}`, toX(a.ts), toY(a.mmol), toX(b.ts), toY(b.mmol), '#38BDF8', 2.2, 1);
      if (seg) histSegments.push(seg);
    }

    const predColor = forecast.minutesToLow !== null
      ? '#F87171'
      : forecast.minutesToHigh !== null
        ? '#FBBF24'
        : '#38BDF8';
    const coneColor = forecast.minutesToLow !== null
      ? 'rgba(248, 113, 113, 0.16)'
      : forecast.minutesToHigh !== null
        ? 'rgba(251, 191, 36, 0.15)'
        : 'rgba(56, 189, 248, 0.15)';

    const baseSegments: LineSeg[] = [];
    const predSegments: LineSeg[] = [];
    const coneBars: Array<{ key: string; left: number; width: number; top: number; height: number }> = [];

    if (pred.length > 0) {
      const anchorX = toX(last.ts);
      const anchorY = toY(last.mmol);
      let prevX = anchorX;
      let prevY = anchorY;
      let prevBaseY = anchorY;
      const hasDiversion = pred.some((p) => Math.abs(p.baselineMmol - p.mmol) >= 0.25);

      for (let i = 0; i < pred.length; i++) {
        const p = pred[i];
        const px = toX(p.ts);
        const py = toY(p.mmol);
        const by = toY(p.baselineMmol);
        const seg = makeSegment(`ps-${i}`, prevX, prevY, px, py, predColor, 2.2, 0.92);
        if (seg) predSegments.push(seg);
        if (hasDiversion) {
          const bSeg = makeSegment(`bs-${i}`, prevX, prevBaseY, px, by, '#64748B', 1.2, 0.65);
          if (bSeg) baseSegments.push(bSeg);
        }
        const hiY = toY(p.highMmol);
        const loY = toY(p.lowMmol);
        const barW = Math.max(3, px - prevX + 1);
        coneBars.push({
          key: `cb-${i}`,
          left: prevX,
          width: barW,
          top: Math.min(hiY, loY),
          height: Math.max(2, Math.abs(loY - hiY)),
        });
        prevX = px;
        prevY = py;
        prevBaseY = by;
      }
    }

    const markers: Array<{ key: string; x: number; color: string; label: string }> = [];
    for (const ins of insulinEntries) {
      if (ins.ts >= minTs && ins.ts <= maxTs) {
        markers.push({ key: `ins-${ins.id}`, x: toX(ins.ts), color: '#A78BFA', label: `${ins.units.toFixed(1)}ЕД` });
      }
    }
    for (const m of mealEntries) {
      if (m.ts >= minTs && m.ts <= maxTs) {
        markers.push({ key: `meal-${m.id}`, x: toX(m.ts), color: '#FBBF24', label: `+${m.riseMmol.toFixed(0)}` });
      }
    }

    const lastColor = last.mmol < settings.targetMinMmol ? '#F87171' : last.mmol > settings.targetMaxMmol ? '#FBBF24' : '#34D399';
    const lastPoint = { x: toX(last.ts), y: toY(last.mmol), color: lastColor };
    const sparseDots = hist.length <= 24
      ? hist.slice(0, -1).map((p, i) => ({ key: `sd-${i}`, x: toX(p.ts), y: toY(p.mmol) }))
      : [];

    const nowX = toX(last.ts);
    const xLabels: Array<{ key: string; left: number; text: string; muted?: boolean }> = [
      { key: 'start', left: 0, text: fmtTime(minTs) },
    ];
    if (nowX > 52 && nowX < plotWidth - 54) {
      xLabels.push({ key: 'now', left: Math.max(0, Math.min(plotWidth - 38, nowX - 19)), text: fmtTime(last.ts) });
    }
    if (pred.length > 0 && lastPred) {
      const endOffset = lastPred.offsetMin;
      xLabels.push({ key: 'end', left: Math.max(0, plotWidth - 40), text: `+${endOffset}м`, muted: true });
    } else {
      xLabels.push({ key: 'end', left: Math.max(0, plotWidth - 38), text: fmtTime(last.ts) });
    }

    return {
      empty: false,
      yTicks,
      toY,
      minTs,
      maxTs,
      nowX,
      histSegments,
      baseSegments,
      predSegments,
      coneBars,
      markers,
      lastPoint,
      sparseDots,
      xLabels,
      predColor,
      coneColor,
    };
  }, [snap.history, forecast, insulinEntries, mealEntries, settings.targetMinMmol, settings.targetMaxMmol, windowHours, showForecast, chartFullScale, plotWidth, CHART_H]);

  // Build AGP percentile band chart geometry
  const agpModel = useMemo(() => {
    const blocks = clinicalStats.agpBlocks;
    const nonEmpty = blocks.filter((b) => b.count > 0);
    const padTop = 8;
    const padBottom = 8;
    const innerH = AGP_H - padTop - padBottom;
    if (!nonEmpty.length) {
      return { minY: 2, maxY: 14, yTicks: [14, 10, 3.9, 2], toY: (v: number) => padTop + innerH * (1 - (v - 2) / 12), medianSegs: [] as LineSeg[], colW: 20 };
    }
    const vals = [...nonEmpty.map((b) => b.p10), ...nonEmpty.map((b) => b.p90), settings.targetMinMmol, settings.targetMaxMmol];
    const minY = Math.max(1.0, Math.floor(Math.min(...vals) - 0.8));
    const maxY = Math.min(24.0, Math.ceil(Math.max(...vals) + 1.0));
    const spanY = Math.max(4, maxY - minY);
    const toY = (v: number) => {
      const clamped = Math.max(minY, Math.min(maxY, v));
      return padTop + innerH * (1 - (clamped - minY) / spanY);
    };
    const yTicks = [maxY, Math.round(((maxY + minY) / 2) * 10) / 10, minY];
    const colW = agpPlotWidth / 12;
    const medianSegs: LineSeg[] = [];
    for (let i = 1; i < blocks.length; i++) {
      const a = blocks[i - 1];
      const b = blocks[i];
      if (!a.count || !b.count) continue;
      const seg = makeSegment(
        `agpm-${i}`,
        (i - 0.5) * colW,
        toY(a.p50),
        (i + 0.5) * colW,
        toY(b.p50),
        '#38BDF8',
        2.2,
        1
      );
      if (seg) medianSegs.push(seg);
    }
    return { minY, maxY, yTicks, toY, medianSegs, colW };
  }, [clinicalStats.agpBlocks, settings.targetMinMmol, settings.targetMaxMmol, agpPlotWidth, AGP_H]);

  const forecastBannerStyle =
    forecast.minutesToLow !== null
      ? styles.forecastBannerLow
      : forecast.minutesToHigh !== null
        ? styles.forecastBannerHigh
        : styles.forecastBannerNeutral;
  const forecastBannerTextColor =
    forecast.minutesToLow !== null
      ? '#FECACA'
      : forecast.minutesToHigh !== null
        ? '#FDE68A'
        : '#CBD5E1';

  return (
    <SafeAreaView style={styles.safe}>
      <ExpoStatusBar style="light" />
      <View style={[styles.topBar, dyn.topBar]}>
        <View style={styles.topBrandWrap}>
          <Text maxFontSizeMultiplier={1.25} style={styles.brand}>SiDrip</Text>
          <Text maxFontSizeMultiplier={1.15} style={styles.brandSub}>
            {bgPaused ? '· пауза' : snap.error ? '· нет связи' : `· ${settings.pollIntervalSec}с`}
          </Text>
        </View>
        <Pressable
          disabled={refreshing}
          style={styles.topRefreshBtn}
          onPress={() => void refresh()}
          hitSlop={6}
        >
          {refreshing ? (
            <ActivityIndicator size="small" color="#38BDF8" />
          ) : (
            <Text maxFontSizeMultiplier={1.2} style={styles.topRefreshText}>↻ Обновить</Text>
          )}
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={dyn.container} showsVerticalScrollIndicator={false}>
        {tab === 'home' && (
          <>
            {isStaleReading && (
              <View style={styles.staleBanner}>
                <Text style={styles.staleText}>
                  Последний замер CGM устарел ({readingAgeMin} мин назад). Проверьте связь с xDrip+ или измерьте глюкометром.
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
                <Text style={styles.rule15Desc}>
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
                    <Pressable style={styles.btnOutline} onPress={() => setHypoTimerEndTs(null)}>
                      <Text style={styles.btnOutlineText}>Сброс</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable style={styles.btnRule15} onPress={() => void handleRule15Rescue()}>
                    <Text style={styles.btnSolidText}>Съел(а) ~15 г угл. (таймер 15м)</Text>
                  </Pressable>
                )}
              </View>
            )}

            {/* Hero Card matching Web Preview */}
            <View style={[styles.card, dyn.card]}>
              <View style={styles.heroMetaRow}>
                <Text maxFontSizeMultiplier={1.2} style={[styles.mutedSmall, { flexShrink: 1 }]}>
                  Текущая глюкоза · Коридор {settings.targetMinMmol.toFixed(1)}–{settings.targetMaxMmol.toFixed(1)}
                </Text>
                <Text maxFontSizeMultiplier={1.2} style={styles.monoSmall}>{formatElapsed(snap.lastTs, nowTs)}</Text>
              </View>

              <View style={styles.heroMainRow}>
                <View style={styles.heroValWrap}>
                  <Text
                    maxFontSizeMultiplier={1.15}
                    adjustsFontSizeToFit
                    numberOfLines={1}
                    style={[styles.bigVal, dyn.heroVal, { color: statusInfo.numberColor }]}
                  >
                    {snap.currentMmol != null ? snap.currentMmol.toFixed(1) : '—'}
                  </Text>
                  <Text maxFontSizeMultiplier={1.2} style={styles.unit}>ммоль/л</Text>
                </View>
                {forecast.hasEnoughData && <XdripVectorDial forecast={forecast} />}
              </View>

              <View style={styles.heroFooter}>
                <View style={styles.heroStatusRow}>
                  <Text style={[styles.heroStatusText, { color: statusInfo.color }]}>
                    {statusInfo.glyph} {statusInfo.label}
                  </Text>
                  {snap.deltaMmol != null && (
                    <Text style={styles.monoSmall}>
                      Δ {snap.deltaMmol >= 0 ? '+' : ''}{snap.deltaMmol.toFixed(1)}
                    </Text>
                  )}
                </View>

                <View style={styles.actionsGrid}>
                  <Pressable style={[styles.actionBtn, dyn.actionBtn, styles.actionBtnSky]} onPress={() => setTab('ai')}>
                    <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={styles.actionBtnSkyText}>Оценить еду</Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.actionBtn,
                      dyn.actionBtn,
                      showMeal || forecast.activeMealRiseMmol > 0.1 ? styles.actionBtnMealActive : styles.actionBtnMeal,
                    ]}
                    onPress={() => { setShowMeal((v) => !v); setShowInsulin(false); setShowManual(false); }}
                  >
                    <Text
                      maxFontSizeMultiplier={1.2}
                      numberOfLines={1}
                      style={[
                        styles.actionBtnText,
                        { color: showMeal || forecast.activeMealRiseMmol > 0.1 ? '#FFFFFF' : '#FCD34D' },
                      ]}
                    >
                      Еда{forecast.activeMealRiseMmol > 0.1 ? ` · +${forecast.activeMealRiseMmol.toFixed(1)}` : ''}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.actionBtn,
                      dyn.actionBtn,
                      showInsulin || forecast.iobUnits > 0.04 ? styles.actionBtnInsulinActive : styles.actionBtnInsulin,
                    ]}
                    onPress={() => { setShowInsulin((v) => !v); setShowMeal(false); setShowManual(false); }}
                  >
                    <Text
                      maxFontSizeMultiplier={1.2}
                      numberOfLines={1}
                      style={[
                        styles.actionBtnText,
                        { color: showInsulin || forecast.iobUnits > 0.04 ? '#FFFFFF' : '#C4B5FD' },
                      ]}
                    >
                      Инсулин{forecast.iobUnits > 0.04 ? ` · ${forecast.iobUnits.toFixed(1)}` : ''}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[styles.actionBtn, dyn.actionBtn, showManual ? styles.actionBtnOutlineActive : styles.actionBtnOutline]}
                    onPress={() => { setShowManual((v) => !v); setShowInsulin(false); setShowMeal(false); }}
                  >
                    <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={styles.actionBtnOutlineText}>+ Замер</Text>
                  </Pressable>
                </View>
              </View>
            </View>

            {/* Show connection error banner on Home only when something actually fails */}
            {(settings.dataSource === 'direct_broadcast' ? broadcastStatus.lastError : snap.error) && (
              <ErrorFixNotice
                rawError={settings.dataSource === 'direct_broadcast' ? broadcastStatus.lastError || '' : snap.error || ''}
                context="cgm"
                onOpenSettings={() => setTab('settings')}
              />
            )}

            {showInsulin && (
              <View style={styles.insulinCard}>
                <View style={styles.drawerHeader}>
                  <Text style={styles.cardTitle}>Внести вколотый инсулин</Text>
                  <Pressable onPress={() => setShowInsulin(false)}>
                    <Text style={styles.mutedSmall}>Скрыть</Text>
                  </Pressable>
                </View>
                <Text style={styles.muted}>
                  IOB: {forecast.iobUnits.toFixed(1)} ЕД · ISF {settings.insulinSensitivity.toFixed(1)} · DIA {settings.insulinDurationHours} ч (ориентир, не расчёт дозы)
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
                  <Pressable style={styles.btnInsulinSolid} onPress={() => void handleAddInsulin()}>
                    <Text style={styles.btnSolidText}>Записать</Text>
                  </Pressable>
                </View>
                <View style={styles.segBar}>
                  {([
                    [0, 'Сейчас'],
                    [15, '-15м'],
                    [30, '-30м'],
                    [60, '-1ч'],
                  ] as const).map(([m, label]) => (
                    <Pressable
                      key={m}
                      onPress={() => setInsulinAgoMin(m)}
                      style={[styles.segItem, insulinAgoMin === m && styles.segItemActiveViolet]}
                    >
                      <Text style={[styles.segText, insulinAgoMin === m && styles.segTextActive]}>{label}</Text>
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
                  <View key={ins.id} style={styles.listRow}>
                    <Text style={styles.insVal}>{ins.units.toFixed(1)} ЕД</Text>
                    <Text style={styles.monoSmall}>{fmtTime(ins.ts)}</Text>
                    <Pressable onPress={() => void handleDeleteInsulin(ins.id)}>
                      <Text style={styles.errText}>Удалить</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            )}

            {showMeal && (
              <View style={styles.mealCard}>
                <View style={styles.drawerHeader}>
                  <Text style={styles.cardTitle}>Прогноз подъёма от еды</Text>
                  <Pressable onPress={() => setShowMeal(false)}>
                    <Text style={styles.mutedSmall}>Скрыть</Text>
                  </Pressable>
                </View>
                <Text style={styles.muted}>
                  Введите предполагаемый рост или пиковый сахар (из ответа ИИ или вручную). Ориентировочная кривая до 120 мин.
                </Text>
                <View style={styles.segBar}>
                  <Pressable
                    onPress={() => { setMealMode('delta'); setMealRiseInput('6.0'); }}
                    style={[styles.segItem, mealMode === 'delta' && styles.segItemActiveAmber]}
                  >
                    <Text style={[styles.segText, mealMode === 'delta' && styles.segTextActive]}>+ Подъём</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => { setMealMode('target'); setMealRiseInput(String(((snap.currentMmol ?? 6) + 6).toFixed(1))); }}
                    style={[styles.segItem, mealMode === 'target' && styles.segItemActiveAmber]}
                  >
                    <Text style={[styles.segText, mealMode === 'target' && styles.segTextActive]}>До пика</Text>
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
                  <Pressable style={styles.btnMealSolid} onPress={() => void handleAddMealForecast()}>
                    <Text style={styles.btnSolidText}>На график</Text>
                  </Pressable>
                </View>
                <View style={styles.segBar}>
                  {([60, 90, 120, 180] as const).map((dur) => (
                    <Pressable
                      key={dur}
                      onPress={() => setMealDurMin(dur)}
                      style={[styles.segItem, mealDurMin === dur && styles.segItemActiveAmber]}
                    >
                      <Text style={[styles.segText, mealDurMin === dur && styles.segTextActive]}>{dur}м</Text>
                    </Pressable>
                  ))}
                </View>
                <Text style={styles.mutedSmall}>Когда съедено:</Text>
                <View style={styles.segBar}>
                  {([
                    [0, 'Сейчас'],
                    [15, '-15м'],
                    [30, '-30м'],
                    [60, '-1ч'],
                  ] as const).map(([m, label]) => (
                    <Pressable
                      key={m}
                      onPress={() => setMealAgoMin(m)}
                      style={[styles.segItem, mealAgoMin === m && styles.segItemActiveAmber]}
                    >
                      <Text style={[styles.segText, mealAgoMin === m && styles.segTextActive]}>{label}</Text>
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
                    <View key={m.id} style={styles.listRow}>
                      <Text style={styles.mealVal}>+{m.riseMmol.toFixed(1)} ммоль/л</Text>
                      <Text style={styles.mutedSmall}>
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

            {showManual && (
              <View style={styles.card}>
                <View style={styles.drawerHeader}>
                  <Text style={styles.cardTitle}>Добавить замер вручную</Text>
                  <Pressable onPress={() => setShowManual(false)}>
                    <Text style={styles.mutedSmall}>Скрыть</Text>
                  </Pressable>
                </View>
                <View style={styles.row}>
                  <TextInput
                    style={styles.input}
                    value={manualInput}
                    onChangeText={setManualInput}
                    placeholder="6.4"
                    placeholderTextColor="#64748B"
                    keyboardType="decimal-pad"
                  />
                  <Pressable style={styles.btnSkySolid} onPress={() => void handleAddManual()}>
                    <Text style={styles.btnSolidText}>Сохранить</Text>
                  </Pressable>
                </View>
                {manualFeedback && <Text style={styles.pollOkText}>{manualFeedback}</Text>}
              </View>
            )}

            {/* Main Glucose Chart + Forecast & Confidence Cone */}
            <View style={[styles.card, dyn.card]}>
              <View style={{ gap: 2 }}>
                <Text maxFontSizeMultiplier={1.25} style={[styles.cardTitle, dyn.cardTitle]}>График глюкозы и прогноз тенденции</Text>
                <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>
                  Коридор {settings.targetMinMmol.toFixed(1)}–{settings.targetMaxMmol.toFixed(1)} ммоль/л · {chartFullScale ? '0.1–30.0 (полная)' : 'автомасштаб'}
                </Text>
              </View>

              <View style={styles.chartControls}>
                <View style={styles.windowSeg}>
                  {WINDOWS.map((w) => (
                    <Pressable
                      key={w.hours}
                      onPress={() => setWindowHours(w.hours)}
                      style={[styles.windowBtn, windowHours === w.hours && styles.windowBtnActive]}
                    >
                      <Text maxFontSizeMultiplier={1.2} style={[styles.windowBtnText, windowHours === w.hours && styles.windowBtnTextActive]}>
                        {w.label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <Pressable
                  onPress={() => setShowForecast((v) => !v)}
                  style={[styles.ctrlChip, showForecast && styles.ctrlChipSky]}
                >
                  <Text maxFontSizeMultiplier={1.2} style={[styles.ctrlChipText, showForecast && { color: '#7DD3FC' }]}>
                    {showForecast ? 'Прогноз: вкл' : 'Прогноз: выкл'}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setChartFullScale((v) => !v)}
                  style={styles.ctrlChip}
                >
                  <Text maxFontSizeMultiplier={1.2} style={styles.ctrlChipText}>{chartFullScale ? 'Авто' : '0.1–30'}</Text>
                </Pressable>
              </View>

              <View style={[styles.chartOuter, dyn.chartOuter]}>
                <View style={[styles.yAxis, dyn.yAxis]}>
                  {chartModel.yTicks.map((tv, i) => (
                    <Text
                      key={`yt-${i}`}
                      maxFontSizeMultiplier={1.15}
                      style={[styles.axisTickText, { top: Math.max(0, Math.min(CHART_H - 13, chartModel.toY(tv) - 6)) }]}
                    >
                      {tv.toFixed(tv % 1 === 0 ? 0 : 1)}
                    </Text>
                  ))}
                </View>

                <View style={[styles.chartCanvas, dyn.chartCanvas]} onLayout={onPlotLayout}>
                  {/* Horizontal gridlines */}
                  {chartModel.yTicks.map((tv, i) => (
                    <View key={`gl-${i}`} style={[styles.gridLine, { top: chartModel.toY(tv) }]} />
                  ))}

                  {/* Shaded target corridor */}
                  {!chartModel.empty && (
                    <View
                      style={[
                        styles.targetBand,
                        {
                          top: chartModel.toY(settings.targetMaxMmol),
                          height: Math.max(
                            4,
                            chartModel.toY(settings.targetMinMmol) - chartModel.toY(settings.targetMaxMmol)
                          ),
                        },
                      ]}
                    />
                  )}

                  {/* Dashed target lines */}
                  <View style={[styles.targetLine, { top: chartModel.toY(settings.targetMaxMmol), borderColor: 'rgba(245, 158, 11, 0.7)' }]} />
                  <View style={[styles.targetLine, { top: chartModel.toY(settings.targetMinMmol), borderColor: 'rgba(244, 63, 94, 0.75)' }]} />

                  {/* Future forecast backdrop & now divider */}
                  {!chartModel.empty && showForecast && (
                    <>
                      <View style={[styles.futureZone, { left: chartModel.nowX, right: 0 }]} />
                      <View style={[styles.nowDivider, { left: chartModel.nowX }]} />
                      <Text
                        style={[
                          styles.nowLabel,
                          { left: Math.max(2, Math.min(plotWidth - 40, chartModel.nowX - 18)) },
                        ]}
                      >
                        сейчас
                      </Text>
                    </>
                  )}

                  {/* Insulin & meal markers */}
                  {chartModel.markers.map((mk) => (
                    <View key={mk.key} style={[styles.eventLine, { left: mk.x, borderColor: mk.color }]}>
                      <Text style={[styles.eventLabel, { color: mk.color }]}>{mk.label}</Text>
                    </View>
                  ))}

                  {/* Forecast confidence cone */}
                  {chartModel.coneBars.map((cb) => (
                    <View
                      key={cb.key}
                      style={{
                        position: 'absolute',
                        left: cb.left,
                        width: cb.width,
                        top: cb.top,
                        height: cb.height,
                        backgroundColor: chartModel.coneColor,
                      }}
                    />
                  ))}

                  {/* Baseline trend curve (if insulin/meal shifts forecast) */}
                  {chartModel.baseSegments.map((s) => (
                    <View
                      key={s.key}
                      style={{
                        position: 'absolute',
                        left: s.left,
                        top: s.top,
                        width: s.width,
                        height: s.thickness,
                        backgroundColor: s.color,
                        opacity: s.opacity,
                        borderRadius: 1,
                        transform: [{ rotate: `${s.angle}rad` }],
                      }}
                    />
                  ))}

                  {/* Historical curve segments */}
                  {chartModel.histSegments.map((s) => (
                    <View
                      key={s.key}
                      style={{
                        position: 'absolute',
                        left: s.left,
                        top: s.top,
                        width: s.width,
                        height: s.thickness,
                        backgroundColor: s.color,
                        borderRadius: 1.5,
                        transform: [{ rotate: `${s.angle}rad` }],
                      }}
                    />
                  ))}

                  {/* Sparse history dots */}
                  {chartModel.sparseDots.map((d) => (
                    <View key={d.key} style={[styles.sparseDot, { left: d.x - 2, top: d.y - 2 }]} />
                  ))}

                  {/* Forecast curve segments */}
                  {chartModel.predSegments.map((s) => (
                    <View
                      key={s.key}
                      style={{
                        position: 'absolute',
                        left: s.left,
                        top: s.top,
                        width: s.width,
                        height: s.thickness,
                        backgroundColor: s.color,
                        opacity: s.opacity,
                        borderRadius: 1.5,
                        transform: [{ rotate: `${s.angle}rad` }],
                      }}
                    />
                  ))}

                  {/* Current value halo dot */}
                  {chartModel.lastPoint && (
                    <>
                      <View
                        style={[
                          styles.currentHalo,
                          {
                            left: chartModel.lastPoint.x - 9,
                            top: chartModel.lastPoint.y - 9,
                            borderColor: chartModel.lastPoint.color,
                          },
                        ]}
                      />
                      <View
                        style={[
                          styles.currentDot,
                          {
                            left: chartModel.lastPoint.x - 4.5,
                            top: chartModel.lastPoint.y - 4.5,
                            backgroundColor: chartModel.lastPoint.color,
                          },
                        ]}
                      />
                    </>
                  )}
                </View>
              </View>

              {/* X-axis labels */}
              <View style={styles.xAxisRow}>
                <View style={{ width: Y_AXIS_W }} />
                <View style={styles.xAxisLabelsWrap}>
                  {chartModel.xLabels.map((xl) => (
                    <Text
                      key={xl.key}
                      style={[
                        styles.axisTickTextBottom,
                        { left: xl.left, color: xl.muted ? '#7DD3FC' : '#64748B' },
                      ]}
                    >
                      {xl.text}
                    </Text>
                  ))}
                </View>
              </View>

              {/* Forecast summary banner + milestone cards */}
              {forecast.hasEnoughData && (
                <View style={styles.forecastSection}>
                  <View style={[styles.forecastBanner, forecastBannerStyle]}>
                    <Text style={[styles.forecastBannerText, { color: forecastBannerTextColor }]}>
                      {forecast.summary}
                    </Text>
                    <Text style={styles.mutedSmall}>
                      {forecast.modelLabel}
                      {forecast.accuracy
                        ? ` · RMSE₃₀ ${forecast.accuracy.rmse30.toFixed(2)} · A+B ${forecast.accuracy.zoneABPct}%`
                        : ''}
                      {forecast.calibration.applied
                        ? ` · ${forecast.calibration.bias30 >= 0 ? '+' : ''}${forecast.calibration.bias30.toFixed(2)} (k=${forecast.calibration.gainFactor.toFixed(2)})`
                        : ''}
                    </Text>
                  </View>

                  <View style={styles.milestoneGrid}>
                    {[
                      { label: 'Через 15 мин', pt: forecast.at15 },
                      { label: 'Через 30 мин', pt: forecast.at30 },
                      { label: 'Через 60 мин', pt: forecast.at60 },
                      ...(forecast.at120 ? [{ label: 'Через 120 мин', pt: forecast.at120 }] : []),
                    ].map(({ label, pt }) => (
                      <View key={label} style={[styles.milestoneCard, dyn.milestoneCard]}>
                        <Text maxFontSizeMultiplier={1.2} style={styles.milestoneLabel}>{label}</Text>
                        <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={styles.milestoneVal}>
                          {pt ? `~${pt.mmol.toFixed(1)}` : '—'}
                          <Text style={styles.milestoneUnit}> ммоль/л</Text>
                        </Text>
                        {pt && (
                          <Text maxFontSizeMultiplier={1.15} style={styles.milestoneRange}>
                            {pt.lowMmol.toFixed(1)}–{pt.highMmol.toFixed(1)}
                          </Text>
                        )}
                      </View>
                    ))}
                  </View>
                </View>
              )}
            </View>

          </>
        )}

        {tab === 'history' && (
          <>
            <View style={[styles.card, dyn.card]}>
              <Text maxFontSizeMultiplier={1.2} style={[styles.cardTitle, dyn.cardTitle]}>Сводка для врача</Text>
              <View style={styles.row}>
                <Pressable disabled={!clinicalStats.count} style={[styles.btnSkySolid, { flex: 1 }]} onPress={() => void handleShareReport()}>
                  <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnSolidText}>Поделиться сводкой</Text>
                </Pressable>
                <Pressable disabled={monthlyBusy} style={[styles.btnOutline, { flex: 1 }]} onPress={() => void handleExportMonthlyZip('last30')}>
                  <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnOutlineText}>
                    {monthlyBusy ? 'Сборка…' : 'За 30 дней (.zip)'}
                  </Text>
                </Pressable>
              </View>
              {monthlyMsg && <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>{monthlyMsg}</Text>}
              <Text maxFontSizeMultiplier={1.15} style={styles.mutedSmall}>
                Настройка автовыгрузки, прошлый месяц и импорт xDrip+ находятся в «Настройки → Расширенные настройки».
              </Text>
            </View>

            <View style={styles.card}>
              <View style={styles.cardHeaderRow}>
                <Text style={styles.cardTitle}>Журнал замеров</Text>
                <Text style={styles.monoSmall}>всего: {snap.history.length}</Text>
              </View>
              {snap.history.slice(-25).reverse().map((p) => {
                const c = p.mmol < settings.targetMinMmol ? '#F87171' : p.mmol > settings.targetMaxMmol ? '#FBBF24' : '#34D399';
                return (
                  <View key={p.ts} style={styles.listRow}>
                    <Text style={styles.monoSmall}>{fmtTime(p.ts)}</Text>
                    <Text style={[styles.histVal, { color: c }]}>{p.mmol.toFixed(1)} ммоль/л</Text>
                    <Text style={styles.mutedSmall}>{p.source}</Text>
                  </View>
                );
              })}
            </View>
          </>
        )}

        {tab === 'ai' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>ИИ-анализ еды (фото или текст)</Text>
            <Text style={styles.muted}>
              Ориентировочная оценка углеводов и вероятного отклика глюкозы. Не является медицинской рекомендацией.
            </Text>
            <TextInput
              style={styles.input}
              value={mealComment}
              onChangeText={setMealComment}
              placeholder="Например: съел чупа-чупс, сколько поднимется?"
              placeholderTextColor="#64748B"
            />
            <Text style={styles.mutedSmall}>Когда съедено:</Text>
            <View style={styles.segBar}>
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
                  style={[styles.segItem, eatenAgoMin === m && styles.segItemActiveAmber]}
                >
                  <Text style={[styles.segText, eatenAgoMin === m && styles.segTextActive]}>{label}</Text>
                </Pressable>
              ))}
            </View>
            <View style={{ gap: 9 }}>
              <Pressable disabled={aiBusy} style={[styles.btnSkySolid, { minHeight: 50 }]} onPress={() => void handleMealCamera()}>
                <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={[styles.btnSolidText, { fontSize: 14 }]}>Снять фото блюда</Text>
              </Pressable>
              <View style={styles.row}>
                <Pressable disabled={aiBusy} style={[styles.btnOutline, { flex: 1, minHeight: 46 }]} onPress={() => void handleMealPhoto()}>
                  <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnOutlineText}>Галерея</Text>
                </Pressable>
                <Pressable disabled={aiBusy || !mealComment.trim()} style={[styles.btnOutline, { flex: 1, minHeight: 46, borderColor: mealComment.trim() ? '#D97706' : '#233147', opacity: mealComment.trim() ? 1 : 0.6 }]} onPress={() => void handleMealText()}>
                  <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={[styles.btnOutlineText, { color: mealComment.trim() ? '#FCD34D' : '#94A3B8' }]}>По тексту</Text>
                </Pressable>
                <Pressable disabled={aiBusy} style={[styles.btnOutline, { flex: 1, minHeight: 46 }]} onPress={() => void handleAiAdvice()}>
                  <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnOutlineText}>Совет</Text>
                </Pressable>
              </View>
            </View>
            {aiError && (
              <ErrorFixNotice
                rawError={aiError}
                context="ai"
                onOpenSettings={() => setTab('settings')}
              />
            )}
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
                  <View key={`cmp-${c.modelId}`} style={styles.listRow}>
                    <Text style={styles.msgText}>{c.label}</Text>
                    <Text style={styles.mutedSmall}>{c.reviewedFromLabel ? 'проверка' : c.modality === 'vision' ? 'фото' : 'текст'}</Text>
                    <Text style={styles.monoSmallBold}>
                      {c.carbsGrams != null ? `${c.carbsGrams}г · ${c.xeEstimate ?? '—'}ХЕ` : '—'}
                    </Text>
                  </View>
                ))}
              </View>
            )}
            {aiCards.filter((c) => c.error !== 'MISSING_KEY').map((c) => {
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
                  <View style={styles.cardHeaderRow}>
                    <Text style={styles.cardTitle}>{c.label}</Text>
                    <Text style={[styles.monoSmall, { color: c.ok ? '#34D399' : '#F87171' }]}>
                      {c.ok ? '● Готово' : 'Ошибка'}
                    </Text>
                  </View>
                  <Text style={styles.mutedSmall}>
                    {c.modality === 'vision' ? 'фото + текст' : 'только текст'}
                    {c.reviewedFromLabel ? ` · анализ ответа ${c.reviewedFromLabel}` : ''}
                  </Text>
                  {!c.ok && c.error ? (
                    <ErrorFixNotice
                      rawError={c.error}
                      context="ai"
                      onOpenSettings={() => setTab('settings')}
                    />
                  ) : null}
                  {c.ok && c.modality === 'vision' && (
                    <Pressable
                      disabled={peerBusy[c.modelId]}
                      style={styles.btnOutline}
                      onPress={() => void handlePeerReview(c)}
                    >
                      <Text style={styles.btnOutlineText}>
                        {peerBusy[c.modelId] ? 'Передаём…' : 'Передать текстовым ИИ'}
                      </Text>
                    </Pressable>
                  )}
                  {c.carbsGrams != null && (
                    <Text style={styles.monoSmallBold}>
                      Углеводы: {c.carbsGrams} г · {c.xeEstimate ?? '—'} ХЕ
                    </Text>
                  )}
                  {c.summary ? <Text style={styles.msgText}>{c.summary.replace(/\*{1,2}/g, '')}</Text> : null}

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
                          <Text style={styles.mutedSmall}>Модель отвечает…</Text>
                        </View>
                      )}
                      {dialogErr[c.modelId] ? (
                        <ErrorFixNotice
                          rawError={dialogErr[c.modelId]}
                          context="ai"
                          onOpenSettings={() => setTab('settings')}
                        />
                      ) : null}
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
                          style={styles.btnSkySolid}
                          onPress={() => void handleFollowUp(c)}
                        >
                          {dialogBusy[c.modelId] ? (
                            <ActivityIndicator color="#FFFFFF" />
                          ) : (
                            <Text style={styles.btnSolidText}>→</Text>
                          )}
                        </Pressable>
                      </View>

                      <View style={styles.aiRiseBox}>
                        <Text style={styles.aiRiseTitle}>Построить предполагаемый график</Text>
                        {detectedRise && (
                          <Pressable
                            style={styles.btnMealSolid}
                            onPress={() =>
                              void handleApplyAiRise(detectedRise.riseMmol, `${c.label}: ${detectedRise.label}`)
                            }
                          >
                            <Text style={styles.btnSolidText}>Нанести {detectedRise.label}</Text>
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
                            style={styles.btnOutline}
                            onPress={() => {
                              const n = Number(draftRise.replace(',', '.'));
                              if (Number.isFinite(n) && n >= 0.3 && n <= 30) {
                                void handleApplyAiRise(n, `${c.label}: +${n.toFixed(1)} ммоль/л`);
                              }
                            }}
                          >
                            <Text style={styles.btnOutlineText}>На график</Text>
                          </Pressable>
                        </View>
                        <Text style={styles.mutedSmall}>Ориентировочная кривая на 120 мин, не мед. расчёт.</Text>
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
            {aiCards.some((c) => c.error === 'MISSING_KEY') && (
              <View style={styles.unconfiguredBox}>
                <Text style={styles.unconfiguredTitle}>
                  Не подключены ключи: {aiCards.filter((c) => c.error === 'MISSING_KEY').map((c) => c.label).join(', ')}
                </Text>
                <Text style={styles.mutedSmall}>
                  Чтобы эти модели отвечали, добавьте бесплатный API-ключ (OpenRouter, Mistral или Groq) в разделе «Настройки».
                </Text>
                <Pressable style={[styles.btnOutline, { marginTop: 4, minHeight: 44 }]} onPress={() => setTab('settings')}>
                  <Text style={[styles.btnOutlineText, { color: '#7DD3FC' }]}>Открыть Настройки →</Text>
                </Pressable>
              </View>
            )}
          </View>
        )}

        {tab === 'settings' && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Источник данных CGM</Text>
              <View style={styles.segBar}>
                <Pressable
                  onPress={() => {
                    const next: AppSettings = { ...settings, dataSource: 'xdrip_http' };
                    setSettings(next);
                    setXdripTestResult(null);
                    void saveAppSettings(next);
                  }}
                  style={[styles.segItem, settings.dataSource === 'xdrip_http' && styles.ctrlChipSky]}
                >
                  <Text style={[styles.segText, settings.dataSource === 'xdrip_http' && styles.segTextActive]}>
                    xDrip+ HTTP
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    const next: AppSettings = { ...settings, dataSource: 'direct_broadcast' };
                    setSettings(next);
                    setXdripTestResult(null);
                    void saveAppSettings(next);
                    void syncBroadcastSnapshot(72).then((res) => {
                      setBroadcastStatus(res.status);
                      setSnap(res.snapshot);
                      if (res.status.lastReceivedAt) setLastSyncOkTs(res.status.lastReceivedAt);
                    });
                  }}
                  style={[styles.segItem, settings.dataSource === 'direct_broadcast' && styles.ctrlChipSky]}
                >
                  <Text style={[styles.segText, settings.dataSource === 'direct_broadcast' && styles.segTextActive]}>
                    Прямой (SibiGlucoPro)
                  </Text>
                </Pressable>
              </View>

              {settings.dataSource === 'direct_broadcast' ? (
                <>
                  <Text style={styles.mutedSmall}>
                    Приём данных напрямую от SibiGlucoPro (xDrip+ можно отключить).
                  </Text>
                  <Pressable
                    disabled={xdripTestBusy}
                    style={styles.btnRefreshLight}
                    onPress={() => void handleTestXdrip()}
                  >
                    {xdripTestBusy ? (
                      <ActivityIndicator size="small" color="#0B0F17" />
                    ) : (
                      <Text style={styles.btnRefreshLightText}>Проверить приём</Text>
                    )}
                  </Pressable>
                </>
              ) : (
                <>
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
                  <Pressable
                    disabled={xdripTestBusy}
                    style={styles.btnRefreshLight}
                    onPress={() => void handleTestXdrip()}
                  >
                    {xdripTestBusy ? (
                      <ActivityIndicator size="small" color="#0B0F17" />
                    ) : (
                      <Text style={styles.btnRefreshLightText}>Проверить связь с xDrip+</Text>
                    )}
                  </Pressable>
                </>
              )}

              {xdripTestResult && (
                <Text style={{ fontFamily: FONT_SANS, color: xdripTestResult.ok ? '#34D399' : '#F87171', fontSize: 12, lineHeight: 17 }}>
                  {xdripTestResult.text}
                </Text>
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>Ключи ИИ (expo-secure-store)</Text>
              <Text style={styles.mutedSmall}>
                Gemini и OpenRouter — фото + текст; Mistral и Groq — текстовая проверка.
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
            </View>

            {/* Collapsible Advanced Settings */}
            <Pressable
              style={[styles.card, { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderColor: showAdvanced ? '#0284C7' : '#1E293B' }]}
              onPress={() => setShowAdvanced((v) => !v)}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text maxFontSizeMultiplier={1.2} style={[styles.cardTitle, { color: showAdvanced ? '#38BDF8' : '#F8FAFC' }]}>
                  {showAdvanced ? '▾ ' : '▸ '}Расширенные настройки
                </Text>
                <Text maxFontSizeMultiplier={1.15} style={styles.mutedSmall}>
                  ATTD/AGP, автовыгрузка, автокоррекция прогноза, импорт, ISF/DIA, памятки, FAQ и база
                </Text>
              </View>
            </Pressable>

            {showAdvanced && (
              <>
                {/* ATTD 5-tier TIR Card */}
                {clinicalStats.count > 0 && (
                  <View style={[styles.card, dyn.card]}>
                    <View style={styles.cardHeaderRow}>
                      <Text maxFontSizeMultiplier={1.2} style={[styles.cardTitle, dyn.cardTitle]}>Диапазоны ATTD ({clinicalStats.daysSpan.toFixed(1)} дн.)</Text>
                      <Text maxFontSizeMultiplier={1.15} style={styles.monoSmall}>цель TIR ≥70%</Text>
                    </View>
                    <View style={styles.tirBar}>
                      {clinicalStats.veryLowPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.veryLowPct, backgroundColor: '#9F1239' }]} />}
                      {clinicalStats.lowPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.lowPct, backgroundColor: '#F43F5E' }]} />}
                      {clinicalStats.inRangePct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.inRangePct, backgroundColor: '#10B981' }]} />}
                      {clinicalStats.highPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.highPct, backgroundColor: '#F59E0B' }]} />}
                      {clinicalStats.veryHighPct > 0 && <View style={[styles.tirSeg, { flex: clinicalStats.veryHighPct, backgroundColor: '#EA580C' }]} />}
                    </View>
                    <View style={styles.tirGrid}>
                      {[
                        { key: 'vlow', color: '#9F1239', label: '<3.0', val: `${clinicalStats.veryLowPct}%`, goal: '<1%' },
                        { key: 'low', color: '#F43F5E', label: settings.targetMinMmol > 3.0 ? `3.0–${(settings.targetMinMmol - 0.1).toFixed(1)}` : `<${settings.targetMinMmol.toFixed(1)}`, val: `${clinicalStats.lowPct}%`, goal: '<4%' },
                        { key: 'tir', color: '#10B981', label: 'Норма', val: `${clinicalStats.inRangePct}%`, goal: '≥70%' },
                        { key: 'high', color: '#F59E0B', label: `${(settings.targetMaxMmol + 0.1).toFixed(1)}–13.9`, val: `${clinicalStats.highPct}%`, goal: '<25%' },
                        { key: 'vhigh', color: '#EA580C', label: '>13.9', val: `${clinicalStats.veryHighPct}%`, goal: '<5%' },
                      ].map((item) => (
                        <View key={item.key} style={styles.tirCell}>
                          <View style={styles.tirLabelRow}>
                            <View style={[styles.tirDot, { backgroundColor: item.color }]} />
                            <Text maxFontSizeMultiplier={1.15} adjustsFontSizeToFit style={[styles.tirLbl, dyn.tirLbl]} numberOfLines={1}>{item.label}</Text>
                          </View>
                          <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={[styles.tirVal, dyn.tirVal]}>{item.val}</Text>
                          <Text maxFontSizeMultiplier={1.15} style={styles.tirGoal}>{item.goal}</Text>
                        </View>
                      ))}
                    </View>
                    <View style={styles.kpiRow}>
                      <View style={styles.kpiTile}>
                        <Text maxFontSizeMultiplier={1.15} style={styles.kpiLabel}>Средняя</Text>
                        <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={[styles.kpiVal, dyn.kpiVal]}>{clinicalStats.avg.toFixed(1)}</Text>
                      </View>
                      <View style={styles.kpiTile}>
                        <Text maxFontSizeMultiplier={1.15} style={styles.kpiLabel}>GMI</Text>
                        <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={[styles.kpiVal, dyn.kpiVal]}>{clinicalStats.gmi.toFixed(1)}%</Text>
                      </View>
                      <View style={styles.kpiTile}>
                        <Text maxFontSizeMultiplier={1.15} style={styles.kpiLabel}>CV%</Text>
                        <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={[styles.kpiVal, dyn.kpiVal, { color: clinicalStats.cv <= 36 ? '#34D399' : '#FBBF24' }]}>
                          {clinicalStats.cv.toFixed(1)}%
                        </Text>
                      </View>
                      <View style={styles.kpiTile}>
                        <Text maxFontSizeMultiplier={1.15} style={styles.kpiLabel}>Гипо</Text>
                        <Text maxFontSizeMultiplier={1.2} adjustsFontSizeToFit numberOfLines={1} style={[styles.kpiVal, dyn.kpiVal, { color: clinicalStats.hypoEpisodes > 0 ? '#F87171' : '#F8FAFC' }]}>
                          {clinicalStats.hypoEpisodes}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.mutedSmall}>
                      TITR (3.9–7.8): {clinicalStats.titrPct}% · GRI: {clinicalStats.griScore}/100 · LBGI {clinicalStats.lbgi.toFixed(1)} · HBGI {clinicalStats.hbgi.toFixed(1)}
                    </Text>
                    <View style={styles.row}>
                      <Pressable style={[styles.btnOutline, { flex: 1 }]} onPress={() => setShowReportPreview((v) => !v)}>
                        <Text style={styles.btnOutlineText}>{showReportPreview ? 'Скрыть текст отчёта' : 'Показать текст отчёта'}</Text>
                      </Pressable>
                    </View>
                    {showReportPreview && (
                      <View style={styles.reportBox}>
                        <Text style={styles.reportText}>{buildReportText()}</Text>
                      </View>
                    )}
                  </View>
                )}

                {/* AGP 24h Percentile Band Profile */}
                {clinicalStats.count >= 6 && (
                  <View style={[styles.card, dyn.card]}>
                    <View style={styles.cardHeaderRow}>
                      <Text maxFontSizeMultiplier={1.25} style={[styles.cardTitle, dyn.cardTitle]}>Профиль AGP · 24 часа</Text>
                      <Text maxFontSizeMultiplier={1.15} style={styles.monoSmall}>10–90% · 25–75% · p50</Text>
                    </View>
                    <View style={[styles.agpOuter, dyn.agpOuter]}>
                      <View style={[styles.yAxisAgp, dyn.yAxisAgp]}>
                        {agpModel.yTicks.map((tv, i) => (
                          <Text
                            key={`ay-${i}`}
                            maxFontSizeMultiplier={1.15}
                            style={[styles.axisTickText, { top: Math.max(0, Math.min(AGP_H - 13, agpModel.toY(tv) - 6)) }]}
                          >
                            {tv.toFixed(tv % 1 === 0 ? 0 : 1)}
                          </Text>
                        ))}
                      </View>
                      <View style={[styles.agpCanvas, dyn.agpCanvas]} onLayout={onAgpLayout}>
                        <View
                          style={[
                            styles.targetBand,
                            {
                              top: agpModel.toY(settings.targetMaxMmol),
                              height: Math.max(4, agpModel.toY(settings.targetMinMmol) - agpModel.toY(settings.targetMaxMmol)),
                            },
                          ]}
                        />
                        <View style={[styles.targetLine, { top: agpModel.toY(settings.targetMaxMmol), borderColor: 'rgba(245, 158, 11, 0.7)' }]} />
                        <View style={[styles.targetLine, { top: agpModel.toY(settings.targetMinMmol), borderColor: 'rgba(244, 63, 94, 0.75)' }]} />
                        {clinicalStats.agpBlocks.map((b, i) => {
                          if (!b.count) return null;
                          const cx = (i + 0.5) * agpModel.colW;
                          const outerW = Math.max(8, agpModel.colW * 0.78);
                          const innerW = Math.max(6, agpModel.colW * 0.56);
                          const y90 = agpModel.toY(b.p90);
                          const y10 = agpModel.toY(b.p10);
                          const y75 = agpModel.toY(b.p75);
                          const y25 = agpModel.toY(b.p25);
                          const y50 = agpModel.toY(b.p50);
                          return (
                            <React.Fragment key={b.label}>
                              <View style={{ position: 'absolute', left: cx - outerW / 2, width: outerW, top: y90, height: Math.max(3, y10 - y90), backgroundColor: 'rgba(56, 189, 248, 0.16)', borderRadius: 3 }} />
                              <View style={{ position: 'absolute', left: cx - innerW / 2, width: innerW, top: y75, height: Math.max(3, y25 - y75), backgroundColor: 'rgba(56, 189, 248, 0.36)', borderRadius: 3 }} />
                              <View style={{ position: 'absolute', left: cx - 3, top: y50 - 3, width: 6, height: 6, borderRadius: 3, backgroundColor: '#E0F2FE', borderWidth: 1.5, borderColor: '#0284C7' }} />
                            </React.Fragment>
                          );
                        })}
                        {agpModel.medianSegs.map((s) => (
                          <View
                            key={s.key}
                            style={{
                              position: 'absolute',
                              left: s.left,
                              top: s.top,
                              width: s.width,
                              height: s.thickness,
                              backgroundColor: s.color,
                              borderRadius: 1,
                              transform: [{ rotate: `${s.angle}rad` }],
                            }}
                          />
                        ))}
                      </View>
                    </View>
                    <View style={styles.agpLabelsRow}>
                      <View style={{ width: Y_AXIS_W }} />
                      <View style={{ flex: 1, flexDirection: 'row' }}>
                        {clinicalStats.agpBlocks.map((b) => (
                          <Text key={b.label} style={styles.agpLbl}>{b.label.replace('ч', '')}</Text>
                        ))}
                      </View>
                    </View>
                    <View style={styles.agpLegend}>
                      <View style={styles.legendItem}>
                        <View style={[styles.legendSwatch, { backgroundColor: '#38BDF8', height: 2.5 }]} />
                        <Text style={styles.legendText}>Медиана</Text>
                      </View>
                      <View style={styles.legendItem}>
                        <View style={[styles.legendSwatch, { backgroundColor: 'rgba(56, 189, 248, 0.42)', height: 8 }]} />
                        <Text style={styles.legendText}>25–75%</Text>
                      </View>
                      <View style={styles.legendItem}>
                        <View style={[styles.legendSwatch, { backgroundColor: 'rgba(56, 189, 248, 0.18)', height: 8 }]} />
                        <Text style={styles.legendText}>10–90%</Text>
                      </View>
                    </View>
                    <Text style={styles.monoSmall}>
                      {clinicalStats.peakBlock ? `Пик: ~${clinicalStats.peakBlock.label} (${clinicalStats.peakBlock.median.toFixed(1)})` : ''}
                      {clinicalStats.peakBlock && clinicalStats.lowBlock ? '  ·  ' : ''}
                      {clinicalStats.lowBlock ? `Мин: ~${clinicalStats.lowBlock.label} (${clinicalStats.lowBlock.median.toFixed(1)})` : ''}
                    </Text>
                  </View>
                )}

                {/* Monthly Auto Export */}
                <View style={[styles.card, dyn.card]}>
                  <Text maxFontSizeMultiplier={1.2} style={[styles.cardTitle, dyn.cardTitle]}>Ежемесячная выгрузка для врача</Text>
                  <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>
                    Полный ZIP-архив (ATTD, все замеры CGM за месяц, инсулин, еда, AGP CSV для Excel и JSON). Автоматически сохраняется в выбранный день каждого месяца.
                  </Text>
                  <Pressable
                    style={[styles.btnOutline, { borderColor: settings.autoMonthlyExportEnabled ? '#0284C7' : '#334155' }]}
                    onPress={() => {
                      const next = { ...settings, autoMonthlyExportEnabled: !settings.autoMonthlyExportEnabled };
                      setSettings(next);
                      void saveAppSettings(next);
                    }}
                  >
                    <Text maxFontSizeMultiplier={1.2} style={[styles.btnOutlineText, settings.autoMonthlyExportEnabled && { color: '#38BDF8' }]}>
                      {settings.autoMonthlyExportEnabled ? 'Автовыгрузка: ВКЛ' : 'Автовыгрузка: ВЫКЛ'}
                    </Text>
                  </Pressable>
                  <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>Число месяца для автовыгрузки (прошлый месяц):</Text>
                  <View style={styles.segBar}>
                    {[1, 5, 10, 15, 20, 28].map((day) => (
                      <Pressable
                        key={day}
                        onPress={() => {
                          const next = { ...settings, autoMonthlyExportDay: day };
                          setSettings(next);
                          void saveAppSettings(next);
                        }}
                        style={[styles.segItem, settings.autoMonthlyExportDay === day && styles.segItemActiveViolet]}
                      >
                        <Text maxFontSizeMultiplier={1.15} style={[styles.segText, settings.autoMonthlyExportDay === day && styles.segTextActive]}>{day}</Text>
                      </Pressable>
                    ))}
                  </View>
                  <Text maxFontSizeMultiplier={1.2} style={styles.monoSmall}>
                    Последняя автовыгрузка: {settings.lastAutoExportMonth || 'ожидает новый месяц'}
                  </Text>
                  <View style={styles.row}>
                    <Pressable disabled={monthlyBusy} style={[styles.btnSkySolid, { flex: 1 }]} onPress={() => void handleExportMonthlyZip('last30')}>
                      <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnSolidText}>
                        {monthlyBusy ? 'Сборка…' : 'За 30 дней (.zip)'}
                      </Text>
                    </Pressable>
                    <Pressable disabled={monthlyBusy} style={[styles.btnOutline, { flex: 1 }]} onPress={() => void handleExportMonthlyZip('prevMonth')}>
                      <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={styles.btnOutlineText}>Прошлый мес.</Text>
                    </Pressable>
                  </View>
                  <Pressable disabled={monthlyBusy} style={styles.btnOutline} onPress={() => void handleShareMonthlySummary()}>
                    <Text maxFontSizeMultiplier={1.2} style={styles.btnOutlineText}>Отправить текстовую сводку (30 дн.)</Text>
                  </Pressable>
                  {monthlyMsg && <Text maxFontSizeMultiplier={1.2} style={styles.muted}>{monthlyMsg}</Text>}
                  {monthlyArchives.length > 0 && (
                    <View style={{ gap: 6, borderTopWidth: 1, borderTopColor: '#1E293B', paddingTop: 8 }}>
                      <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>Сохранённые архивы на телефоне:</Text>
                      {monthlyArchives.slice(0, 6).map((arch) => (
                        <View key={arch.uri} style={styles.listRow}>
                          <View style={{ flex: 1 }}>
                            <Text maxFontSizeMultiplier={1.15} numberOfLines={1} style={styles.monoSmall}>{arch.name}</Text>
                            <Text maxFontSizeMultiplier={1.1} style={styles.mutedSmall}>{arch.sizeKb} КБ</Text>
                          </View>
                          <Pressable disabled={monthlyBusy} style={styles.keyGuideLinkBtn} onPress={() => void handleExportSavedArchive(arch)}>
                            <Text maxFontSizeMultiplier={1.15} style={styles.keyGuideLinkText}>В Загрузки</Text>
                          </Pressable>
                        </View>
                      ))}
                    </View>
                  )}
                </View>

                {/* xDrip+ File Import */}
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Импорт xDrip+ (JSON / ZIP / SQLite)</Text>
                  <Pressable style={styles.btnRefreshLight} onPress={() => void handleImport()}>
                    <Text style={styles.btnRefreshLightText}>Выбрать файл экспорта</Text>
                  </Pressable>
                  {importMsg && <Text style={styles.muted}>{importMsg}</Text>}
                </View>

                {/* Broadcast Diagnostics */}
                {settings.dataSource === 'direct_broadcast' && (
                  <View style={styles.card}>
                    <Text style={styles.cardTitle}>Диагностика SibiGlucoPro Broadcast</Text>
                    <View style={styles.reportBox}>
                      <Text style={styles.monoSmall}>
                        Приёмник: {broadcastStatus.available ? (broadcastStatus.isListening ? 'активен (экспортирован)' : 'только манифест') : 'недоступен (нужен APK)'}
                      </Text>
                      <Text style={styles.monoSmall}>
                        Пакетов: {broadcastStatus.totalCount} · в буфере: {broadcastStatus.bufferedCount}
                      </Text>
                      <Text style={styles.monoSmall}>
                        Последний: {broadcastStatus.lastMmol ? `${broadcastStatus.lastMmol} ммоль/л` : '—'}
                        {broadcastStatus.lastReceivedAt ? ` (${formatElapsed(broadcastStatus.lastReceivedAt, nowTs)})` : ''}
                      </Text>
                      {broadcastStatus.lastAction ? <Text style={styles.monoSmall}>Action: {broadcastStatus.lastAction}</Text> : null}
                      {broadcastStatus.lastKeys ? <Text style={styles.monoSmall}>Extras: {broadcastStatus.lastKeys}</Text> : null}
                      {broadcastStatus.lastError ? <Text style={styles.errText}>Ошибка: {broadcastStatus.lastError}</Text> : null}
                    </View>
                    <Pressable
                      style={styles.btnOutline}
                      onPress={() =>
                        void (async () => {
                          await clearBroadcastBuffer();
                          setBroadcastStatus((prev) => ({
                            ...EMPTY_BROADCAST_STATUS,
                            available: prev.available,
                            isListening: prev.isListening,
                          }));
                          setXdripTestResult({ ok: true, text: 'Буфер диагностики очищен.' });
                        })()
                      }
                    >
                      <Text style={styles.btnOutlineText}>Сбросить лог</Text>
                    </Pressable>
                    <Text style={styles.mutedSmall}>
                      1) В SibiGlucoPro → Настройки оставьте «Передача в xDrip: Librepatched/640G» (при желании включите «Передача в AAPS»).{'\n'}
                      2) Для SibiGlucoPro и SiDrip задайте батарею «Без ограничений».{'\n'}
                      3) Если пакеты приходят, но сахар «—», пришлите скрин строк Action и Extras выше.
                    </Text>
                  </View>
                )}

                {/* Auto-correction of forecast (predicted vs actual) */}
                <View style={styles.card}>
                  <Text maxFontSizeMultiplier={1.2} style={styles.cardTitle}>Автокоррекция прогноза</Text>
                  <Text maxFontSizeMultiplier={1.15} style={styles.mutedSmall}>
                    Сравнивает предсказанное значение (+30 мин) с фактическим замером CGM и подстраивает сдвиг и коэффициент тренда, только если это уменьшает ошибку. Дозы инсулина не автоматизируются.
                  </Text>
                  <Pressable
                    style={[styles.btnOutline, { borderColor: settings.autoCorrectForecast ? '#0284C7' : '#334155' }]}
                    onPress={() => {
                      const next: AppSettings = { ...settings, autoCorrectForecast: !settings.autoCorrectForecast };
                      setSettings(next);
                      void saveAppSettings(next);
                    }}
                  >
                    <Text maxFontSizeMultiplier={1.2} style={[styles.btnOutlineText, settings.autoCorrectForecast && { color: '#38BDF8' }]}>
                      {settings.autoCorrectForecast ? 'Автокоррекция: ВКЛ' : 'Автокоррекция: ВЫКЛ'}
                    </Text>
                  </Pressable>
                  <View style={styles.kpiRow}>
                    <View style={styles.kpiTile}>
                      <Text maxFontSizeMultiplier={1.1} style={styles.kpiLabel}>Сдвиг</Text>
                      <Text maxFontSizeMultiplier={1.15} adjustsFontSizeToFit numberOfLines={1} style={styles.kpiVal}>
                        {forecast.calibration.bias30 >= 0 ? '+' : ''}{forecast.calibration.bias30.toFixed(2)}
                      </Text>
                    </View>
                    <View style={styles.kpiTile}>
                      <Text maxFontSizeMultiplier={1.1} style={styles.kpiLabel}>Коэфф.</Text>
                      <Text maxFontSizeMultiplier={1.15} adjustsFontSizeToFit numberOfLines={1} style={styles.kpiVal}>
                        {forecast.calibration.gainFactor.toFixed(2)}
                      </Text>
                    </View>
                    <View style={styles.kpiTile}>
                      <Text maxFontSizeMultiplier={1.1} style={styles.kpiLabel}>Пар</Text>
                      <Text maxFontSizeMultiplier={1.15} adjustsFontSizeToFit numberOfLines={1} style={styles.kpiVal}>
                        {forecast.calibration.sampleCount}
                      </Text>
                    </View>
                    <View style={styles.kpiTile}>
                      <Text maxFontSizeMultiplier={1.1} style={styles.kpiLabel}>Эффект</Text>
                      <Text maxFontSizeMultiplier={1.15} adjustsFontSizeToFit numberOfLines={1} style={[styles.kpiVal, { color: forecast.calibration.improvementPct > 0 ? '#34D399' : '#E2E8F0' }]}>
                        {forecast.calibration.sampleCount >= forecast.calibration.minSamples
                          ? `${forecast.calibration.improvementPct >= 0 ? '+' : ''}${forecast.calibration.improvementPct}%`
                          : '—'}
                      </Text>
                    </View>
                  </View>
                  <Text maxFontSizeMultiplier={1.15} style={styles.monoSmall}>
                    {forecast.calibration.reason === 'active'
                      ? `Активна · RMSE₃₀: ${forecast.calibration.rawRmse30.toFixed(2)} → ${forecast.calibration.correctedRmse30.toFixed(2)}`
                      : forecast.calibration.reason === 'disabled'
                        ? 'Выключена пользователем'
                        : forecast.calibration.reason === 'no_gain'
                          ? `Пауза (без выигрыша: ${forecast.calibration.rawRmse30.toFixed(2)} vs ${forecast.calibration.correctedRmse30.toFixed(2)})`
                          : `Сбор пар: ${forecast.calibration.sampleCount}/${forecast.calibration.minSamples}`}
                  </Text>
                  {forecast.calibration.recentPairs.slice(0, 4).map((p) => (
                    <View key={p.targetTs} style={styles.listRow}>
                      <Text style={styles.monoSmall}>{fmtTime(p.targetTs)}</Text>
                      <Text style={styles.monoSmall}>
                        {p.predicted.toFixed(1)}→{p.actual.toFixed(1)} ({p.error >= 0 ? '+' : ''}{p.error.toFixed(1)})
                      </Text>
                      <Text style={[styles.monoSmall, { color: Math.abs(p.correctedError) <= Math.abs(p.error) ? '#34D399' : '#FBBF24' }]}>
                        корр {p.correctedPred.toFixed(1)}
                      </Text>
                    </View>
                  ))}
                  <Pressable
                    style={styles.btnOutline}
                    onPress={() => {
                      const next: AppSettings = { ...settings, autoCorrectResetTs: Date.now() };
                      setSettings(next);
                      void saveAppSettings(next);
                    }}
                  >
                    <Text maxFontSizeMultiplier={1.15} style={styles.btnOutlineText}>Сбросить калибровку</Text>
                  </Pressable>
                </View>

                {/* Insulin Model Params */}
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Ориентир для модели инсулина</Text>
                  <View style={styles.row}>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={styles.mutedSmall}>ISF (ммоль/л на ЕД)</Text>
                      <TextInput
                        style={styles.input}
                        keyboardType="decimal-pad"
                        value={String(settings.insulinSensitivity)}
                        placeholder="2.0"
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
                    </View>
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={styles.mutedSmall}>DIA (часов)</Text>
                      <TextInput
                        style={styles.input}
                        keyboardType="decimal-pad"
                        value={String(settings.insulinDurationHours)}
                        placeholder="4"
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
                  </View>
                </View>

                {/* API Keys Guide */}
                <View style={styles.card}>
                  <Text maxFontSizeMultiplier={1.2} style={styles.cardTitle}>Памятка: как получить API-ключ к каждому ИИ</Text>
                  <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>
                    Нажмите на провайдера, чтобы открыть шаги. Один ключ OpenRouter подходит сразу для Qwen VL (фото) и openrouter/free (текст). Не передавайте ключи посторонним.
                  </Text>
                  {[
                    {
                      id: 'gemini',
                      title: 'Gemini (фото + текст)',
                      url: 'https://aistudio.google.com/apikey',
                      prefix: 'AIza...',
                      note: 'Есть бесплатный тариф с лимитами (из РФ может понадобиться VPN).',
                      steps: [
                        '1. Откройте Google AI Studio и войдите в Google-аккаунт.',
                        '2. Нажмите «Create API key».',
                        '3. Выберите проект или создайте новый.',
                        '4. Скопируйте ключ AIza... и вставьте в поле Gemini выше.',
                      ],
                    },
                    {
                      id: 'openrouter',
                      title: 'OpenRouter (Qwen VL фото + Free текст)',
                      url: 'https://openrouter.ai/keys',
                      prefix: 'sk-or-v1-...',
                      note: 'Один ключ работает без пополнения баланса для фото и бесплатного текста.',
                      steps: [
                        '1. Зарегистрируйтесь на openrouter.ai (Google, GitHub или email).',
                        '2. Откройте раздел Keys в меню профиля.',
                        '3. Нажмите «Create Key» и задайте имя (например, SiDrip).',
                        '4. Сразу скопируйте sk-or-v1-... (показывается один раз) и вставьте выше.',
                      ],
                    },
                    {
                      id: 'mistral',
                      title: 'Mistral Small (текст, проверка по фото)',
                      url: 'https://console.mistral.ai/api-keys',
                      prefix: 'строковый ключ',
                      note: 'Бесплатный план Experiment / Free для проверки выводов по фото.',
                      steps: [
                        '1. Создайте аккаунт на console.mistral.ai.',
                        '2. Выберите бесплатный план Experiment / Free.',
                        '3. Перейдите в «API Keys» → «Create new key».',
                        '4. Скопируйте ключ и вставьте в поле Mistral выше.',
                      ],
                    },
                    {
                      id: 'groq',
                      title: 'Groq GPT-OSS 120B (быстрая текстовая проверка)',
                      url: 'https://console.groq.com/keys',
                      prefix: 'gsk_...',
                      note: 'Бесплатный и очень быстрый тариф для перепроверки углеводов.',
                      steps: [
                        '1. Войдите в console.groq.com (Google, GitHub или email).',
                        '2. Откройте «API Keys» → «Create API Key».',
                        '3. Задайте имя (например, SiDrip) и нажмите «Submit».',
                        '4. Скопируйте gsk_... (показывается один раз) и вставьте выше.',
                      ],
                    },
                  ].map((item) => {
                    const isOpen = openKeyGuide === item.id;
                    return (
                      <View key={item.id} style={styles.faqItem}>
                        <Pressable onPress={() => setOpenKeyGuide(isOpen ? null : item.id)}>
                          <Text maxFontSizeMultiplier={1.2} style={styles.faqQ}>
                            {isOpen ? '▾ ' : '▸ '}{item.title}
                          </Text>
                        </Pressable>
                        {isOpen && (
                          <View style={styles.keyGuideBody}>
                            <Text maxFontSizeMultiplier={1.2} style={styles.mutedSmall}>
                              {item.note} Формат: {item.prefix}
                            </Text>
                            {item.steps.map((s) => (
                              <Text key={s} maxFontSizeMultiplier={1.2} style={styles.keyGuideStep}>
                                {s}
                              </Text>
                            ))}
                            <Pressable
                              style={styles.keyGuideLinkBtn}
                              onPress={() => void Linking.openURL(item.url).catch(() => {})}
                            >
                              <Text maxFontSizeMultiplier={1.2} style={styles.keyGuideLinkText}>
                                Открыть сайт
                              </Text>
                            </Pressable>
                          </View>
                        )}
                      </View>
                    );
                  })}
                </View>

                {/* xDrip+ Setup Guide */}
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Памятка: как подключить xDrip+ к измерению</Text>
                  {[
                    '1. Откройте xDrip+ на этом же телефоне и убедитесь, что источник данных активен (например, Li3) и приходят свежие замеры.',
                    '2. Меню ≡ → «Настройки» → блок «ПРОЧИЕ НАСТРОЙКИ» → выберите «Настройки интеграций с прил...».',
                    '3. Прокрутите вниз и включите «Веб служба xDrip» (ВКЛ) — запустится локальный сервер http://127.0.0.1:17580.',
                    '4. «Открытая веб служба» оставьте ВЫКЛ (галочка снята), если оба приложения на одном смартфоне. Если всё же включите — обязательно задайте «Secret веб-службы xDrip+».',
                    '5. «Локальная трансляция данных» (для NightWatch) и «API службы трансляции» для SiDrip не обязательны. «Включить IoB сообщения в API» можно оставить ВКЛ.',
                    '6. В настройках батареи Android для xDrip+ и SiDrip выберите «Без ограничений», чтобы система не усыпляла сервер в фоне.',
                    '7. В SiDrip оставьте http://127.0.0.1:17580 и нажмите «↻ CGM» (или импортируйте JSON / ZIP / SQLite выше).',
                  ].map((line) => (
                    <Text key={line} style={styles.muted}>{line}</Text>
                  ))}
                </View>

                {/* FAQ */}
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

                {/* Danger zone: Clear SQLite */}
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Опасная зона</Text>
                  <Pressable
                    style={styles.btnDangerOutline}
                    onPress={() =>
                      void (async () => {
                        await clearCgmHistory();
                        setSnap((prev) => ({ ...prev, history: [], currentMmol: null }));
                      })()
                    }
                  >
                    <Text style={styles.btnDangerOutlineText}>Очистить историю SQLite</Text>
                  </Pressable>
                </View>
              </>
            )}
          </>
        )}
      </ScrollView>

      <View style={styles.tabBar}>
        {([
          ['home', 'Обзор'],
          ['history', 'История'],
          ['ai', 'ИИ-анализ'],
          ['settings', 'Настройки'],
        ] as const).map(([id, label]) => {
          const active = tab === id;
          return (
            <Pressable key={id} style={[styles.tabBtn, dyn.tabBtn]} onPress={() => setTab(id)}>
              {active && <View style={styles.tabIndicator} />}
              <Text maxFontSizeMultiplier={1.2} numberOfLines={1} adjustsFontSizeToFit style={[styles.tabText, dyn.tabText, active && styles.tabActive]}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </SafeAreaView>
  );
}

const topInset = Platform.OS === 'android' ? Math.max(StatusBar.currentHeight ?? 28, 28) + 4 : 8;

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#070B12', paddingTop: topInset },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: '#1B2638',
    backgroundColor: '#070B12',
  },
  topBrandWrap: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  brand: { fontFamily: FONT_MEDIUM, color: '#F8FAFC', fontSize: 19, fontWeight: '700', letterSpacing: -0.3 },
  brandSub: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#7C8EA6', fontSize: 11.5 },
  topRefreshBtn: {
    minHeight: 38,
    minWidth: 96,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 11,
    backgroundColor: '#121D2E',
    borderWidth: 1,
    borderColor: '#23344F',
    alignItems: 'center',
    justifyContent: 'center',
  },
  topRefreshText: { fontFamily: FONT_MEDIUM, color: '#7DD3FC', fontSize: 12, fontWeight: '700' },

  container: { padding: 14, gap: 14, paddingBottom: 32 },
  card: {
    backgroundColor: '#0F1622',
    borderRadius: 20,
    padding: 16,
    gap: 12,
    borderWidth: 1,
    borderColor: '#1B2638',
  },
  pollCard: {
    backgroundColor: '#0F1622',
    borderRadius: 18,
    padding: 14,
    gap: 8,
    borderWidth: 1,
    borderColor: '#1B2638',
  },
  pollTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  pollTitle: { fontFamily: FONT_MEDIUM, color: '#F8FAFC', fontSize: 13.5, fontWeight: '600' },
  pollUrl: { fontFamily: FONT_MONO, color: '#64748B', fontSize: 11 },
  pollOkText: { fontFamily: FONT_SANS, color: '#34D399', fontSize: 11.5 },
  pollErrBox: {
    backgroundColor: '#2B0D14',
    borderWidth: 1,
    borderColor: '#7F1D1D',
    borderRadius: 12,
    padding: 10,
  },
  errHelpBox: {
    backgroundColor: '#231017',
    borderWidth: 1,
    borderColor: '#6B1F30',
    borderRadius: 12,
    padding: 11,
    gap: 8,
  },
  errHelpTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  errHelpTitle: { fontFamily: FONT_MEDIUM, color: '#FEE2E2', fontSize: 12.5, fontWeight: '700', lineHeight: 17 },
  errHelpHint: { fontFamily: FONT_SANS, color: '#FCA5A5', fontSize: 11.5, lineHeight: 16 },
  errFixBtn: {
    minHeight: 32,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: '#162032',
    borderWidth: 1,
    borderColor: '#7F1D1D',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  errFixBtnText: { fontFamily: FONT_MEDIUM, color: '#FECACA', fontSize: 10.5, fontWeight: '600' },
  errFixSteps: {
    borderTopWidth: 1,
    borderTopColor: '#4A1824',
    paddingTop: 9,
    gap: 7,
  },
  errStepRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  errStepNum: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#4A1824',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  errStepNumText: { fontFamily: FONT_MONO, color: '#FECACA', fontSize: 10, fontWeight: '700' },
  errStepText: { flex: 1, fontFamily: FONT_SANS, color: '#E2E8F0', fontSize: 12, lineHeight: 17 },
  insulinCard: {
    backgroundColor: '#111827',
    borderRadius: 16,
    padding: 15,
    gap: 10,
    borderWidth: 1,
    borderColor: '#5B21B6',
  },
  mealCard: {
    backgroundColor: '#111827',
    borderRadius: 16,
    padding: 15,
    gap: 10,
    borderWidth: 1,
    borderColor: '#92400E',
  },
  drawerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  cardHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  cardTitle: { fontFamily: FONT_MEDIUM, color: '#F8FAFC', fontSize: 14, fontWeight: '600' },
  muted: { fontFamily: FONT_SANS, color: '#94A3B8', fontSize: 12, lineHeight: 17 },
  mutedSmall: { fontFamily: FONT_SANS, color: '#94A3B8', fontSize: 11, lineHeight: 15 },
  monoSmall: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#94A3B8', fontSize: 11 },
  monoSmallBold: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#F8FAFC', fontSize: 11.5, fontWeight: '700' },
  errText: { fontFamily: FONT_SANS, color: '#FCA5A5', fontSize: 11.5, lineHeight: 16 },

  heroMetaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  heroMainRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 },
  heroValWrap: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  bigVal: {
    fontFamily: FONT_MONO,
    fontVariant: ['tabular-nums'],
    fontSize: 52,
    fontWeight: '700',
    letterSpacing: -1.8,
    includeFontPadding: false,
  },
  unit: { fontFamily: FONT_SANS, color: '#A3B1C6', fontSize: 13.5 },
  heroFooter: { borderTopWidth: 1, borderTopColor: '#1B2638', paddingTop: 12, gap: 11 },
  heroStatusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heroStatusText: { fontFamily: FONT_MEDIUM, fontSize: 13, fontWeight: '600' },

  actionsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  actionBtn: {
    flexGrow: 1,
    minWidth: '46%',
    minHeight: 46,
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  actionBtnText: { fontFamily: FONT_MEDIUM, fontSize: 13, fontWeight: '600' },
  actionBtnInsulin: { borderColor: '#2E234E', backgroundColor: '#161629' },
  actionBtnInsulinActive: { borderColor: '#7C3AED', backgroundColor: '#6D28D9' },
  actionBtnMeal: { borderColor: '#3A2C16', backgroundColor: '#1B1813' },
  actionBtnMealActive: { borderColor: '#F59E0B', backgroundColor: '#D97706' },
  actionBtnOutline: { borderColor: '#24344D', backgroundColor: '#131C2B' },
  actionBtnOutlineActive: { borderColor: '#64748B', backgroundColor: '#1E293B' },
  actionBtnOutlineText: { fontFamily: FONT_MEDIUM, fontSize: 13, color: '#E2E8F0', fontWeight: '600' },
  actionBtnSky: { borderColor: '#0284C7', backgroundColor: '#0284C7' },
  actionBtnSkyText: { fontFamily: FONT_MEDIUM, fontSize: 13, color: '#FFFFFF', fontWeight: '700' },

  btnRefreshLight: {
    backgroundColor: '#F1F5F9',
    paddingVertical: 9,
    paddingHorizontal: 12,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 106,
  },
  btnRefreshLightText: { fontFamily: FONT_MEDIUM, color: '#0B0F17', fontSize: 12, fontWeight: '700' },
  btnOutline: {
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    paddingVertical: 10,
    paddingHorizontal: 13,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnOutlineText: { fontFamily: FONT_MEDIUM, color: '#E2E8F0', fontSize: 12, fontWeight: '600' },
  btnSkySolid: {
    backgroundColor: '#0284C7',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnInsulinSolid: {
    backgroundColor: '#7C3AED',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnMealSolid: {
    backgroundColor: '#D97706',
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnDangerOutline: {
    borderWidth: 1,
    borderColor: '#7F1D1D',
    backgroundColor: '#2B0D14',
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: 'center',
  },
  btnDangerOutlineText: { fontFamily: FONT_MEDIUM, color: '#FCA5A5', fontSize: 12, fontWeight: '600' },
  btnRule15: { backgroundColor: '#DC2626', paddingVertical: 11, borderRadius: 9, alignItems: 'center' },
  btnSolidText: { fontFamily: FONT_MEDIUM, color: '#FFFFFF', fontSize: 12.5, fontWeight: '600' },

  segBar: {
    flexDirection: 'row',
    backgroundColor: '#090E18',
    borderRadius: 11,
    padding: 3,
    gap: 3,
    borderWidth: 1,
    borderColor: '#1B2638',
  },
  segItem: { flex: 1, minHeight: 38, justifyContent: 'center', paddingVertical: 7, borderRadius: 8, alignItems: 'center' },
  segItemActiveViolet: { backgroundColor: '#5B21B6' },
  segItemActiveAmber: { backgroundColor: '#B45309' },
  segText: { fontFamily: FONT_MEDIUM, color: '#94A3B8', fontSize: 12 },
  segTextActive: { color: '#FFFFFF', fontWeight: '600' },

  chartControls: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  windowSeg: {
    flexDirection: 'row',
    backgroundColor: '#090E18',
    borderRadius: 9,
    padding: 2,
    borderWidth: 1,
    borderColor: '#1B2638',
  },
  windowBtn: { paddingHorizontal: 9, paddingVertical: 6, borderRadius: 7 },
  windowBtnActive: { backgroundColor: '#1B2638' },
  windowBtnText: { fontFamily: FONT_MONO, color: '#7C8EA6', fontSize: 11 },
  windowBtnTextActive: { color: '#F8FAFC', fontWeight: '700' },
  ctrlChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#1B2638',
    backgroundColor: '#090E18',
  },
  ctrlChipSky: { borderColor: '#0284C7', backgroundColor: '#0A2538' },
  ctrlChipText: { fontFamily: FONT_MEDIUM, color: '#A3B1C6', fontSize: 11 },

  chartOuter: { flexDirection: 'row', alignItems: 'stretch' },
  yAxis: { position: 'relative' },
  yAxisAgp: { position: 'relative' },
  axisTickText: {
    position: 'absolute',
    right: 6,
    fontFamily: FONT_MONO,
    fontVariant: ['tabular-nums'],
    fontSize: 9.5,
    color: '#7C8EA6',
  },
  chartCanvas: {
    flex: 1,
    backgroundColor: '#090E18',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1B2638',
    position: 'relative',
    overflow: 'hidden',
  },
  gridLine: { position: 'absolute', left: 0, right: 0, height: 1, backgroundColor: '#162032' },
  targetBand: { position: 'absolute', left: 0, right: 0, backgroundColor: 'rgba(16, 185, 129, 0.10)' },
  targetLine: { position: 'absolute', left: 0, right: 0, borderTopWidth: 1, borderStyle: 'dashed' },
  futureZone: { position: 'absolute', top: 0, bottom: 0, backgroundColor: 'rgba(56, 189, 248, 0.04)' },
  nowDivider: { position: 'absolute', top: 0, bottom: 0, borderLeftWidth: 1, borderStyle: 'dashed', borderColor: '#334155' },
  nowLabel: {
    position: 'absolute',
    top: 4,
    fontFamily: FONT_MONO,
    fontSize: 9,
    color: '#64748B',
  },
  eventLine: { position: 'absolute', top: 14, bottom: 0, borderLeftWidth: 1, borderStyle: 'dashed', opacity: 0.7 },
  eventLabel: { fontFamily: FONT_MONO, fontSize: 8.5, marginLeft: 2, marginTop: -12 },
  sparseDot: { position: 'absolute', width: 4, height: 4, borderRadius: 2, backgroundColor: '#38BDF8', opacity: 0.85 },
  currentHalo: {
    position: 'absolute',
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    backgroundColor: 'rgba(11, 15, 23, 0.55)',
    opacity: 0.45,
  },
  currentDot: {
    position: 'absolute',
    width: 9,
    height: 9,
    borderRadius: 4.5,
    borderWidth: 1.5,
    borderColor: '#0B0F17',
  },
  xAxisRow: { flexDirection: 'row', height: 14, marginTop: -4 },
  xAxisLabelsWrap: { flex: 1, position: 'relative' },
  axisTickTextBottom: { position: 'absolute', fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], fontSize: 9.5 },

  forecastSection: { borderTopWidth: 1, borderTopColor: '#1E293B', paddingTop: 11, gap: 9 },
  forecastBanner: { borderRadius: 10, paddingHorizontal: 11, paddingVertical: 9, borderWidth: 1 },
  forecastBannerNeutral: { backgroundColor: '#0F172A', borderColor: '#1E293B' },
  forecastBannerLow: { backgroundColor: '#2B0D14', borderColor: '#7F1D1D' },
  forecastBannerHigh: { backgroundColor: '#271A0A', borderColor: '#78350F' },
  forecastBannerText: { fontFamily: FONT_SANS, fontSize: 12, lineHeight: 17 },
  milestoneGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  milestoneCard: {
    flex: 1,
    minWidth: '28%',
    backgroundColor: '#090E18',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1B2638',
    padding: 10,
    gap: 2,
  },
  milestoneLabel: { fontFamily: FONT_SANS, color: '#7C8EA6', fontSize: 10.5 },
  milestoneVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#F8FAFC', fontSize: 15.5, fontWeight: '700' },
  milestoneUnit: { fontFamily: FONT_SANS, color: '#7C8EA6', fontSize: 9.5, fontWeight: '400' },
  milestoneRange: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#7C8EA6', fontSize: 10 },

  tirBar: { flexDirection: 'row', height: 11, borderRadius: 6, overflow: 'hidden', backgroundColor: '#090E18', gap: 1 },
  tirSeg: { height: '100%' },
  tirGrid: { flexDirection: 'row', justifyContent: 'space-between', gap: 4 },
  tirCell: { flex: 1, alignItems: 'center', gap: 2 },
  tirLabelRow: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  tirDot: { width: 6, height: 6, borderRadius: 3 },
  tirLbl: { fontFamily: FONT_SANS, color: '#A3B1C6', fontSize: 9.5 },
  tirVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#F8FAFC', fontSize: 12.5, fontWeight: '700' },
  tirGoal: { fontFamily: FONT_MONO, color: '#7C8EA6', fontSize: 9 },

  kpiRow: { flexDirection: 'row', gap: 8, paddingTop: 4 },
  kpiTile: {
    flex: 1,
    backgroundColor: '#090E18',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1B2638',
    paddingVertical: 10,
    paddingHorizontal: 6,
    alignItems: 'center',
    gap: 2,
  },
  kpiLabel: { fontFamily: FONT_SANS, color: '#7C8EA6', fontSize: 10.5 },
  kpiVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#F8FAFC', fontSize: 14.5, fontWeight: '700' },

  agpOuter: { flexDirection: 'row' },
  agpCanvas: {
    flex: 1,
    backgroundColor: '#090E18',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#1B2638',
    position: 'relative',
    overflow: 'hidden',
  },
  agpLabelsRow: { flexDirection: 'row', marginTop: -5 },
  agpLbl: { flex: 1, textAlign: 'center', fontFamily: FONT_MONO, color: '#7C8EA6', fontSize: 9 },
  agpLegend: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  legendSwatch: { width: 12, borderRadius: 2 },
  legendText: { fontFamily: FONT_SANS, color: '#A3B1C6', fontSize: 10.5 },

  row: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  insVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#C4B5FD', fontSize: 12.5, fontWeight: '700' },
  mealVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#FCD34D', fontSize: 12.5, fontWeight: '700' },
  input: {
    flex: 1,
    minHeight: 46,
    backgroundColor: '#090E18',
    color: '#F8FAFC',
    fontFamily: FONT_SANS,
    borderWidth: 1,
    borderColor: '#1B2638',
    borderRadius: 11,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  listRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
    gap: 8,
  },
  histVal: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], fontSize: 13, fontWeight: '700' },
  aiCard: { backgroundColor: '#090E18', borderRadius: 14, padding: 13, gap: 8, borderWidth: 1, borderColor: '#1B2638' },
  unconfiguredBox: {
    backgroundColor: '#090E18',
    borderRadius: 14,
    padding: 13,
    gap: 6,
    borderWidth: 1,
    borderColor: '#1B2638',
  },
  unconfiguredTitle: { fontFamily: FONT_MEDIUM, color: '#CBD5E1', fontSize: 12.5, fontWeight: '600' },
  dialogWrap: { marginTop: 6, paddingTop: 9, borderTopWidth: 1, borderTopColor: '#1B2638', gap: 8 },
  thinkingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  aiRiseBox: { marginTop: 4, padding: 10, borderRadius: 10, backgroundColor: '#1A140B', borderWidth: 1, borderColor: '#78350F', gap: 8 },
  aiRiseTitle: { fontFamily: FONT_MEDIUM, color: '#FCD34D', fontSize: 12, fontWeight: '600' },
  msgBubble: { borderRadius: 10, padding: 9, gap: 2 },
  msgUser: { backgroundColor: '#082334', borderWidth: 1, borderColor: '#0C4A6E', marginLeft: 20 },
  msgBot: { backgroundColor: '#111827', borderWidth: 1, borderColor: '#1E293B', marginRight: 20 },
  msgAuthor: { fontFamily: FONT_MEDIUM, color: '#94A3B8', fontSize: 10 },
  msgText: { fontFamily: FONT_SANS, color: '#E2E8F0', fontSize: 12, lineHeight: 17 },

  staleBanner: { backgroundColor: '#271A0A', borderWidth: 1, borderColor: '#92400E', borderRadius: 12, padding: 11 },
  staleText: { fontFamily: FONT_SANS, color: '#FDE68A', fontSize: 12, lineHeight: 17 },
  rule15Card: { backgroundColor: '#2B0D14', borderRadius: 16, padding: 14, gap: 8, borderWidth: 1, borderColor: '#9F1239' },
  rule15Title: { fontFamily: FONT_MEDIUM, color: '#FECACA', fontSize: 13.5, fontWeight: '700' },
  rule15Desc: { fontFamily: FONT_SANS, color: '#FDA4AF', fontSize: 12, lineHeight: 17 },
  timerBadge: { flex: 1, backgroundColor: '#7F1D1D', borderRadius: 9, paddingVertical: 10, paddingHorizontal: 11, alignItems: 'center' },
  timerText: { fontFamily: FONT_MONO, fontVariant: ['tabular-nums'], color: '#FEE2E2', fontSize: 12.5, fontWeight: '700' },

  reportBox: { backgroundColor: '#0B0F17', borderRadius: 10, padding: 10, borderWidth: 1, borderColor: '#1E293B', gap: 4 },
  reportText: { fontFamily: FONT_MONO, color: '#CBD5E1', fontSize: 11, lineHeight: 16 },
  faqItem: { paddingVertical: 9, borderTopWidth: 1, borderTopColor: '#1E293B', gap: 4 },
  faqQ: { fontFamily: FONT_MEDIUM, color: '#F8FAFC', fontSize: 12, fontWeight: '600' },
  faqA: { fontFamily: FONT_SANS, color: '#94A3B8', fontSize: 12, lineHeight: 17 },
  keyGuideBody: { gap: 5, marginTop: 4 },
  keyGuideStep: { fontFamily: FONT_SANS, color: '#CBD5E1', fontSize: 12, lineHeight: 17 },
  keyGuideLinkBtn: {
    alignSelf: 'flex-start',
    marginTop: 3,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#0284C7',
    backgroundColor: '#082334',
  },
  keyGuideLinkText: { fontFamily: FONT_MEDIUM, color: '#38BDF8', fontSize: 12, fontWeight: '600' },

  tabBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: '#1B2638',
    backgroundColor: '#070B12',
    paddingBottom: Platform.OS === 'ios' ? 8 : 6,
  },
  tabBtn: { flex: 1, minHeight: 52, alignItems: 'center', justifyContent: 'center', paddingVertical: 12, position: 'relative' },
  tabIndicator: { position: 'absolute', top: 0, left: '22%', right: '22%', height: 2.5, backgroundColor: '#38BDF8', borderBottomLeftRadius: 2, borderBottomRightRadius: 2 },
  tabText: { fontFamily: FONT_MEDIUM, color: '#7C8EA6', fontSize: 12.5, fontWeight: '600' },
  tabActive: { color: '#38BDF8' },
});
