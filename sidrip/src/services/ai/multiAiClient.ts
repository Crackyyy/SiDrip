import { VisionModelConfig } from '../../config/visionModels';
import { ApiKeysMap } from '../secureConfig';

export interface UserGlycemicParams {
  targetMinMmol: number;
  targetMaxMmol: number;
  gramsPerXe: number;
}

export interface ClarificationTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface ModelResponseCard {
  modelId: string;
  label: string;
  provider: string;
  modality: 'vision' | 'text';
  reviewedFromLabel?: string;
  ok: boolean;
  summary: string;
  carbsGrams?: number;
  xeEstimate?: number;
  error?: string;
}

export interface VisionReportInput {
  label: string;
  summary: string;
  carbsGrams?: number;
  xeEstimate?: number;
}

const SYSTEM_RULES =
  'Ты осторожный помощник дневника CGM (SiDrip). Отвечай на русском языке, кратко и по делу. ' +
  'Не ставь диагнозы и не рассчитывай дозы инсулина. Учитывай текущую глюкозу, тренд и уточнения.';

function getKey(provider: string, keys: ApiKeysMap): string {
  if (provider === 'openrouter') return (keys.openrouter ?? '').trim();
  if (provider === 'gemini') return (keys.gemini ?? '').trim();
  if (provider === 'mistral') return (keys.mistral ?? '').trim();
  if (provider === 'groq') return (keys.groq ?? '').trim();
  return '';
}

function getOpenAiEndpoint(provider: string): string {
  if (provider === 'mistral') return 'https://api.mistral.ai/v1/chat/completions';
  if (provider === 'groq') return 'https://api.groq.com/openai/v1/chat/completions';
  return 'https://openrouter.ai/api/v1/chat/completions';
}

function stripPrefix(b64: string): string {
  const i = b64.indexOf('base64,');
  return i >= 0 ? b64.slice(i + 7).trim() : b64.trim();
}

function stripMarkdownStars(text: string): string {
  return text.replace(/\*{1,2}/g, '').trim();
}

function parseJson(raw: string): { summary?: string; carbsGrams?: number; xeEstimate?: number } | null {
  const clean = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const m = clean.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch { return null; }
  }
}

export class MultiAiClient {
  private readonly timeoutMs: number;
  constructor(timeoutMs = 28_000) { this.timeoutMs = timeoutMs; }

  private async invoke(
    model: VisionModelConfig,
    apiKey: string,
    prompt: string,
    gramsPerXe: number,
    expectCarbs: boolean,
    imageBase64?: string,
    reviewedFromLabel?: string
  ): Promise<ModelResponseCard> {
    const modality: 'vision' | 'text' = model.supportsVision ? 'vision' : 'text';
    if (!apiKey) {
      return {
        modelId: model.id,
        label: model.label,
        provider: model.provider,
        modality,
        reviewedFromLabel,
        ok: false,
        summary: '',
        error: 'MISSING_KEY',
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const cleanB64 = model.supportsVision && imageBase64 ? stripPrefix(imageBase64) : undefined;

    try {
      let rawText = '';
      if (model.provider === 'gemini') {
        const parts: Array<Record<string, unknown>> = [{ text: prompt }];
        if (cleanB64) parts.unshift({ inline_data: { mime_type: 'image/jpeg', data: cleanB64 } });
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.model)}:generateContent`;
        const res = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: SYSTEM_RULES }] },
            contents: [{ role: 'user', parts }],
            generationConfig: { responseMimeType: 'application/json' },
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 180)}`);
        const json = await res.json();
        rawText = (json.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
      } else {
        const endpoint = getOpenAiEndpoint(model.provider);
        const content = cleanB64
          ? [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${cleanB64}` } },
            ]
          : prompt;
        const res = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: model.model,
            messages: [{ role: 'system', content: SYSTEM_RULES }, { role: 'user', content }],
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 180)}`);
        const json = await res.json();
        rawText = json.choices?.[0]?.message?.content ?? '';
      }

      const parsed = parseJson(rawText);
      const summary = stripMarkdownStars(parsed?.summary ? String(parsed.summary) : rawText);
      const toNum = (v: unknown): number => {
        if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
        if (typeof v === 'string' && v.trim()) {
          const n = Number(v.trim().replace(',', '.'));
          return Number.isFinite(n) ? n : NaN;
        }
        return NaN;
      };
      const rawCarbs = toNum(parsed?.carbsGrams);
      const rawXe = toNum(parsed?.xeEstimate);
      const carbs = expectCarbs && Number.isFinite(rawCarbs) && rawCarbs >= 0 ? Number(rawCarbs.toFixed(1)) : undefined;
      const xe =
        expectCarbs && Number.isFinite(rawXe) && rawXe >= 0
          ? Number(rawXe.toFixed(1))
          : carbs !== undefined
            ? Number((carbs / Math.max(1, gramsPerXe)).toFixed(1))
            : undefined;
      return {
        modelId: model.id,
        label: model.label,
        provider: model.provider,
        modality,
        reviewedFromLabel,
        ok: true,
        summary,
        carbsGrams: carbs,
        xeEstimate: xe,
      };
    } catch (err) {
      return {
        modelId: model.id,
        label: model.label,
        provider: model.provider,
        modality,
        reviewedFromLabel,
        ok: false,
        summary: '',
        error: err instanceof Error ? err.message : 'Ошибка API',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async requestAdviceAll(
    models: VisionModelConfig[],
    keys: ApiKeysMap,
    ctx: { currentMmol: number | null; direction: string; params: UserGlycemicParams }
  ): Promise<ModelResponseCard[]> {
    const prompt = `Глюкоза: ${ctx.currentMmol ?? 'нет данных'} ммоль/л, тренд: ${ctx.direction}, цель: ${ctx.params.targetMinMmol}–${ctx.params.targetMaxMmol}. Дай краткий немедицинский комментарий в JSON: {"summary": "..."}`;
    return Promise.all(models.map((m) => this.invoke(m, getKey(m.provider, keys), prompt, ctx.params.gramsPerXe, false)));
  }

  async requestTextReviewAll(
    textModels: VisionModelConfig[],
    keys: ApiKeysMap,
    ctx: {
      currentMmol: number | null;
      comment: string;
      minutesAgo?: number;
      params: UserGlycemicParams;
      visionReport: VisionReportInput;
    }
  ): Promise<ModelResponseCard[]> {
    const timing = ctx.minutesAgo && ctx.minutesAgo > 0 ? `Съедено примерно ${ctx.minutesAgo} мин назад.` : 'Съедено только что / сейчас.';
    const carbsLine = ctx.visionReport.carbsGrams != null
      ? `Её оценка: ${ctx.visionReport.carbsGrams} г угл. (${ctx.visionReport.xeEstimate ?? '—'} ХЕ).`
      : '';
    const prompt = `Другая ИИ-модель (${ctx.visionReport.label}) проанализировала фото еды и написала: "${ctx.visionReport.summary}". ${carbsLine} ${timing} Глюкоза: ${ctx.currentMmol ?? 'нет'} ммоль/л, 1 ХЕ = ${ctx.params.gramsPerXe} г. Комментарий пользователя: ${ctx.comment || 'нет'}. Проверь этот вывод как независимая текстовая модель: реалистична ли оценка углеводов/ХЕ, есть ли скрытые углеводы, и какой ориентировочный диапазон подъёма сахара в ммоль/л ожидается. Ответь в JSON: {"summary": "...", "carbsGrams": число, "xeEstimate": число}`;
    return Promise.all(
      textModels.map((m) =>
        this.invoke(m, getKey(m.provider, keys), prompt, ctx.params.gramsPerXe, true, undefined, ctx.visionReport.label)
      )
    );
  }

  async requestMealPhotoAll(
    models: VisionModelConfig[],
    keys: ApiKeysMap,
    ctx: { currentMmol: number | null; imageBase64?: string; comment: string; minutesAgo?: number; params: UserGlycemicParams; clarifications: ClarificationTurn[] }
  ): Promise<ModelResponseCard[]> {
    const clar = ctx.clarifications.map((c) => c.text).join('; ');
    const timing = ctx.minutesAgo && ctx.minutesAgo > 0 ? `Съедено примерно ${ctx.minutesAgo} мин назад.` : 'Съедено только что / сейчас.';

    // Photo mode: Stage 1 (vision models) -> Stage 2 (text-only models review the vision model output)
    if (ctx.imageBase64) {
      const visionModels = models.filter((m) => m.supportsVision);
      const textModels = models.filter((m) => !m.supportsVision);
      const visionPrompt = `Оцени фото блюда. ${timing} Глюкоза: ${ctx.currentMmol ?? 'нет'} ммоль/л, 1 ХЕ = ${ctx.params.gramsPerXe} г. Описание: ${ctx.comment}. Уточнения: ${clar}. В поле summary укажи состав, ориентировочный диапазон подъёма сахара в ммоль/л (например «на 3–5 ммоль/л») и примерное время пика. Ответь в JSON: {"summary": "...", "carbsGrams": число, "xeEstimate": число}`;
      const visionCards = await Promise.all(
        visionModels.map((m) => this.invoke(m, getKey(m.provider, keys), visionPrompt, ctx.params.gramsPerXe, true, ctx.imageBase64))
      );

      if (!textModels.length) return visionCards;

      const primary = visionCards.find((c) => c.ok && c.summary.trim());
      if (primary) {
        const textCards = await this.requestTextReviewAll(textModels, keys, {
          currentMmol: ctx.currentMmol,
          comment: ctx.comment,
          minutesAgo: ctx.minutesAgo,
          params: ctx.params,
          visionReport: {
            label: primary.label,
            summary: primary.summary,
            carbsGrams: primary.carbsGrams,
            xeEstimate: primary.xeEstimate,
          },
        });
        return [...visionCards, ...textCards];
      }

      if (ctx.comment.trim()) {
        const fallbackPrompt = `Оцени еду по текстовому описанию пользователя (фото не удалось распознать). ${timing} Глюкоза: ${ctx.currentMmol ?? 'нет'} ммоль/л, 1 ХЕ = ${ctx.params.gramsPerXe} г. Описание: ${ctx.comment}. Уточнения: ${clar}. В поле summary укажи ориентировочный диапазон подъёма сахара в ммоль/л. Ответь в JSON: {"summary": "...", "carbsGrams": число, "xeEstimate": число}`;
        const textCards = await Promise.all(
          textModels.map((m) => this.invoke(m, getKey(m.provider, keys), fallbackPrompt, ctx.params.gramsPerXe, true))
        );
        return [...visionCards, ...textCards];
      }

      const skipped: ModelResponseCard[] = textModels.map((m) => ({
        modelId: m.id,
        label: m.label,
        provider: m.provider,
        modality: 'text',
        ok: false,
        summary: '',
        error: getKey(m.provider, keys) ? 'NEEDS_VISION' : 'MISSING_KEY',
      }));
      return [...visionCards, ...skipped];
    }

    // Text-only meal description: run all models in parallel
    const prompt = `Оцени еду по текстовому описанию пользователя (фото нет). ${timing} Глюкоза: ${ctx.currentMmol ?? 'нет'} ммоль/л, 1 ХЕ = ${ctx.params.gramsPerXe} г. Описание: ${ctx.comment}. Уточнения: ${clar}. В поле summary укажи ориентировочный диапазон подъёма сахара в ммоль/л (например «на 3–5 ммоль/л») и примерное время пика. Ответь в JSON: {"summary": "...", "carbsGrams": число, "xeEstimate": число}`;
    return Promise.all(
      models.map((m) => this.invoke(m, getKey(m.provider, keys), prompt, ctx.params.gramsPerXe, true))
    );
  }

  async followUp(
    model: VisionModelConfig,
    keys: ApiKeysMap,
    ctx: {
      currentMmol: number | null;
      direction: string;
      initialSummary: string;
      history: ClarificationTurn[];
      userMessage: string;
    }
  ): Promise<string> {
    const apiKey = getKey(model.provider, keys);
    if (!apiKey) throw new Error('MISSING_KEY');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      if (model.provider === 'gemini') {
        const contents: Array<Record<string, unknown>> = [
          { role: 'model', parts: [{ text: ctx.initialSummary }] },
          ...ctx.history.map((m) => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.text }] })),
          {
            role: 'user',
            parts: [{ text: `Контекст CGM: ${ctx.currentMmol ?? 'нет'} ммоль/л, тренд: ${ctx.direction}. ${ctx.userMessage}` }],
          },
        ];
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.model)}:generateContent`;
        const res = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: SYSTEM_RULES }] },
            contents,
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 180)}`);
        const json = await res.json();
        const text = stripMarkdownStars(
          (json.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('')
        );
        if (!text) throw new Error('Пустой ответ модели.');
        return text;
      }

      const res = await fetch(getOpenAiEndpoint(model.provider), {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: model.model,
          messages: [
            { role: 'system', content: SYSTEM_RULES },
            { role: 'assistant', content: ctx.initialSummary },
            ...ctx.history.map((m) => ({ role: m.role, content: m.text })),
            { role: 'user', content: `Контекст CGM: ${ctx.currentMmol ?? 'нет'} ммоль/л, тренд: ${ctx.direction}. ${ctx.userMessage}` },
          ],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 180)}`);
      const json = await res.json();
      const text = stripMarkdownStars(String(json.choices?.[0]?.message?.content ?? ''));
      if (!text) throw new Error('Пустой ответ провайдера.');
      return text;
    } finally {
      clearTimeout(timer);
    }
  }
}
