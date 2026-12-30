export type AiProvider = 'openrouter' | 'gemini' | 'mistral' | 'groq';
export type AiMode = 'advice' | 'meal';

export interface VisionModelConfig {
  id: string;
  label: string;
  provider: AiProvider;
  model: string;
  supportsVision: boolean;
  modes: AiMode[];
}

export const FREE_VISION_MODELS: VisionModelConfig[] = [
  {
    id: 'gemini-flash',
    label: 'Gemini 3.5 Flash Lite',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    supportsVision: true,
    modes: ['advice', 'meal'],
  },
  {
    id: 'or-qwen-vl',
    label: 'OpenRouter Qwen VL',
    provider: 'openrouter',
    model: 'qwen/qwen2.5-vl-72b-instruct:free',
    supportsVision: true,
    modes: ['advice', 'meal'],
  },
];

export const TEXT_REVIEW_MODELS: VisionModelConfig[] = [
  {
    id: 'or-free-text',
    label: 'OpenRouter Free',
    provider: 'openrouter',
    model: 'openrouter/free',
    supportsVision: false,
    modes: ['advice', 'meal'],
  },
  {
    id: 'mistral-small',
    label: 'Mistral Small',
    provider: 'mistral',
    model: 'mistral-small-latest',
    supportsVision: false,
    modes: ['advice', 'meal'],
  },
  {
    id: 'groq-gpt-oss',
    label: 'Groq GPT-OSS 120B',
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    supportsVision: false,
    modes: ['advice', 'meal'],
  },
];

export const ALL_AI_MODELS: VisionModelConfig[] = [
  ...FREE_VISION_MODELS,
  ...TEXT_REVIEW_MODELS,
];
