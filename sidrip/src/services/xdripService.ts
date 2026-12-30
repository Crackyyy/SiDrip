import { CgmPoint, getCgmHistory, upsertCgmPoints } from '../db/cgmDb';

export interface CgmSnapshot {
  currentMmol: number | null;
  deltaMmol: number | null;
  direction: string;
  lastTs: number | null;
  source: string;
  history: CgmPoint[];
  offlineFallback: boolean;
  error?: string;
  httpStatus?: number;
}

const REQUEST_TIMEOUT_MS = 4500;
const MGDL_TO_MMOL = 18.0182;

function buildFromHistory(
  history: CgmPoint[],
  source: string,
  offlineFallback: boolean,
  extra?: { error?: string; httpStatus?: number }
): CgmSnapshot {
  const latest = history[history.length - 1] ?? null;
  const prev = history.length > 1 ? history[history.length - 2] : null;
  return {
    currentMmol: latest ? latest.mmol : null,
    deltaMmol: latest && prev ? Number((latest.mmol - prev.mmol).toFixed(1)) : null,
    direction: latest?.direction ?? 'Flat',
    lastTs: latest?.ts ?? null,
    source: offlineFallback ? (latest?.source ?? source) : source,
    history,
    offlineFallback,
    error: extra?.error,
    httpStatus: extra?.httpStatus,
  };
}

function normalizeXdripBaseUrl(raw: string): string {
  const trimmed = raw.trim() || 'http://127.0.0.1:17580';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme
    .replace(/\/(sgv\.json|api\/v1\/entries(\/sgv\.json|\.json)?)$/i, '')
    .replace(/\/+$/, '');
}

function toFiniteNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim().replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

const NUMERIC_DIRECTIONS: Record<string, string> = {
  '1': 'DoubleUp',
  '2': 'SingleUp',
  '3': 'FortyFiveUp',
  '4': 'Flat',
  '5': 'FortyFiveDown',
  '6': 'SingleDown',
  '7': 'DoubleDown',
};

function normalizeDirection(raw: unknown): string {
  const str = String(raw ?? '').trim();
  if (!str) return 'Flat';
  return NUMERIC_DIRECTIONS[str] ?? str;
}

export async function syncXdripSnapshot(
  baseUrl: string,
  hours = 24,
  externalSignal?: AbortSignal
): Promise<CgmSnapshot> {
  const cleanUrl = normalizeXdripBaseUrl(baseUrl);
  const count = Math.min(1500, Math.max(60, hours * 12 + 24));
  const candidates = [
    `${cleanUrl}/sgv.json?count=${count}`,
    `${cleanUrl}/api/v1/entries/sgv.json?count=${count}`,
    `${cleanUrl}/api/v1/entries.json?count=${count}`,
  ];
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeout);
      return buildFromHistory(await getCgmHistory(hours), 'sqlite', true, { error: 'Запрос отменён.' });
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  let status: number | undefined;
  try {
    let res: Response | null = null;
    for (const url of candidates) {
      const attempt = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      status = attempt.status;
      if (attempt.ok) {
        res = attempt;
        break;
      }
      if (attempt.status !== 404) {
        res = attempt;
        break;
      }
    }
    if (!res || !res.ok) {
      const code = status ?? 404;
      if (code === 401 || code === 403) {
        throw new Error(
          `xDrip+ HTTP ${code}: сервер требует пароль. В xDrip+ откройте Меню ≡ → Настройки → ПРОЧИЕ НАСТРОЙКИ → Настройки интеграций с прил... и снимите галочку «Открытая веб служба» (для одного телефона Secret не нужен).`
        );
      }
      throw new Error(`xDrip+ HTTP ${code}`);
    }
    const payload: unknown = await res.json();
    if (!Array.isArray(payload)) throw new Error('Неожиданный формат ответа (ожидался JSON-массив).');

    const parsed: CgmPoint[] = payload
      .map((item) => {
        const r = item as Record<string, unknown>;
        const rawTsCandidate = toFiniteNumber(r.date ?? r.timestamp ?? r.ts);
        const rawTs = Number.isFinite(rawTsCandidate)
          ? rawTsCandidate
          : Date.parse(String(r.dateString ?? ''));
        const ts = Number.isFinite(rawTs) ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : NaN;
        const rawMmol = toFiniteNumber(r.mmol);
        const rawSgv = toFiniteNumber(r.sgv ?? r.calculated_value);
        const mmol = Number.isFinite(rawMmol)
          ? rawMmol
          : Number.isFinite(rawSgv)
            ? rawSgv > 35
              ? rawSgv / MGDL_TO_MMOL
              : rawSgv
            : NaN;
        return {
          ts: Math.round(ts),
          mmol: Number(mmol.toFixed(2)),
          direction: normalizeDirection(r.direction),
          source: 'xdrip',
        };
      })
      .filter((p) => Number.isFinite(p.ts) && p.ts > 0 && Number.isFinite(p.mmol) && p.mmol > 0 && p.mmol <= 35)
      .sort((a, b) => a.ts - b.ts);

    if (parsed.length === 0) {
      const history = await getCgmHistory(hours);
      return buildFromHistory(history, 'sqlite', true, {
        error: 'Сервер xDrip+ ответил 200 OK, но валидных записей sgv/mmol в JSON нет.',
        httpStatus: status,
      });
    }

    await upsertCgmPoints(parsed);
    const history = await getCgmHistory(hours);
    return buildFromHistory(history, 'xdrip', false, { httpStatus: status });
  } catch (err) {
    const history = await getCgmHistory(hours);
    const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(cleanUrl);
    const rawMsg = err instanceof Error ? err.message : 'Ошибка сети при опросе xDrip+.';
    const msg = timedOut
      ? `Таймаут ${cleanUrl} (${REQUEST_TIMEOUT_MS / 1000} с). Проверьте, что в xDrip+ включена «Веб служба xDrip».`
      : isLocal && /network request failed|failed to fetch|econnrefused/i.test(rawMsg)
        ? `Нет ответа от ${cleanUrl}. Включите в xDrip+: Настройки → ПРОЧИЕ НАСТРОЙКИ → Настройки интеграций с прил... → «Веб служба xDrip» (ВКЛ).`
        : rawMsg;
    return buildFromHistory(history, 'sqlite', true, { error: msg, httpStatus: status });
  } finally {
    clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}
