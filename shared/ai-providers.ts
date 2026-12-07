/** OpenAI-compatible endpoints Postroom knows by name. Any of them can replace local Ollama. */
export const aiPresets = [
  { id: 'requesty', label: 'Requesty', baseUrl: 'https://router.requesty.ai/v1' },
  { id: 'requesty-eu', label: 'Requesty · EU', baseUrl: 'https://router.eu.requesty.ai/v1' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
] as const

export type AIProvider = 'ollama' | 'openai'
export type AIPurpose = 'classify' | 'embed' | 'search' | 'test' | 'extract'

/**
 * One model as a picker shows it. Prices are USD per million tokens; every privacy field is null
 * when the provider does not publish it (only Requesty does today).
 */
export type ProviderModel = {
  id: string
  kind: 'chat' | 'decision' | 'embedding'
  description: string
  context: number | null
  inputPrice: number | null
  outputPrice: number | null
  structured: boolean | null
  /** False means zero data retention. */
  retains: boolean | null
  retentionDays: number | null
  training: boolean | null
  region: string | null
  privacy: string | null
  /** Embedding models: published multilingual MTEB mean and native vector size, when known. */
  score?: number | null
  /** Which benchmark `score` comes from: MMTEB for embeddings, Banking77 for decision models. */
  benchmark?: string | null
  dimensions?: number | null
  /** Local Ollama models only. */
  parameters?: string
  size?: number
}

/** Short, plain-language privacy facts for a model, in the order a picker shows them. */
export function privacyFacts(
  model: Pick<ProviderModel, 'retains' | 'retentionDays' | 'training' | 'region'>,
) {
  const facts: { label: string; tone: 'success' | 'warning' | 'error' | 'neutral' }[] = []
  if (model.retains === false) {
    facts.push({ label: 'Zero retention', tone: 'success' })
  } else if (model.retains) {
    facts.push({
      label: model.retentionDays ? `Kept ${model.retentionDays} days` : 'Retains data',
      tone: 'warning',
    })
  }
  if (model.training) facts.push({ label: 'Trains on data', tone: 'error' })
  else if (model.training === false) facts.push({ label: 'No training', tone: 'success' })
  if (model.region && model.region !== 'global') {
    facts.push({ label: model.region.toUpperCase(), tone: 'neutral' })
  }
  return facts
}

export function formatPrice(perMillion: number | null) {
  if (perMillion === null) return '—'
  if (perMillion === 0) return 'Free'
  return `$${perMillion < 0.1 ? perMillion.toFixed(3) : perMillion < 10 ? perMillion.toFixed(2) : perMillion.toFixed(0)}`
}

/**
 * Published facts for well-known embedding models: native vector size and, where the authors
 * published one, the mean score on multilingual MTEB (MMTEB), which suits mixed-language mail.
 * Nobody reports quality through the model APIs, so this is curated; unknown models get nothing.
 */
const embeddingFacts: Record<string, { dimensions: number; score?: number }> = {
  'qwen3-embedding-8b': { dimensions: 4096, score: 70.58 },
  'qwen3-embedding-4b': { dimensions: 2560, score: 69.45 },
  'qwen3-embedding-0.6b': { dimensions: 1024, score: 64.33 },
  'gemini-embedding-001': { dimensions: 3072, score: 68.37 },
  'text-embedding-3-large': { dimensions: 3072, score: 58.93 },
  'text-embedding-3-small': { dimensions: 1536 },
  'text-embedding-005': { dimensions: 768 },
  'text-multilingual-embedding-002': { dimensions: 768 },
}
/** `nebius/Qwen/Qwen3-Embedding-8B` and `azure/openai/text-embedding-3-large@francecentral` share facts. */
export function embeddingModelFacts(id: string) {
  const base = id.split('@')[0]!.split('/').pop()!.toLowerCase()
  return embeddingFacts[base] || null
}

/**
 * Banking77 intent-classification accuracy (%) from Requesty's decision model benchmark, the
 * nearest public task to tagging mail. Clef is the same model on every host (97.3% identical
 * answers between Sference and Cloudflare); clef-flash is a different, smaller model and is not
 * in the benchmark. Perplexity's figure is for decider v1, so it is not applied to v1.1.
 */
const decisionScores: Record<string, number> = { clef: 94.3, 'pplx-decider-v1-27b': 79.5 }
/** Context windows (tokens) Cloudflare publishes for its decision models; the API does not list them. */
const decisionContexts: Record<string, number> = { clef: 65_536, 'clef-flash': 24_576 }
export function knownContext(kind: ProviderModel['kind'], id: string) {
  const base = id.split('@')[0]!.split('/').pop()!.toLowerCase()
  return kind === 'decision' ? (decisionContexts[base] ?? null) : null
}
/**
 * Roughly how many characters of mail fit beside the prompt: ~3.5 characters a token (lower
 * for Danish than English), less room for the questions or instructions and the reply.
 */
export function readableCharacters(context: number, tags: number) {
  return Math.max(0, Math.floor((context - 600 - tags * 120) * 3.5))
}

/** A published quality score for a model, with the benchmark it comes from, or null. */
export function modelBenchmark(kind: ProviderModel['kind'], id: string) {
  const base = id.split('@')[0]!.split('/').pop()!.toLowerCase()
  if (kind === 'embedding') {
    const score = embeddingFacts[base]?.score
    return score ? { score, benchmark: 'MMTEB' } : null
  }
  if (kind === 'decision' && decisionScores[base]) {
    return { score: decisionScores[base]!, benchmark: 'Banking77' }
  }
  return null
}

/** Scored models that no other model beats on both price and score: the best value at each price. */
export function valueFrontier<T extends Pick<ProviderModel, 'inputPrice' | 'score'>>(models: T[]) {
  const price = (model: T) => model.inputPrice ?? Infinity
  const scored = models.filter(model => model.score != null)
  return new Set(
    scored.filter(
      model =>
        !scored.some(
          other =>
            other !== model &&
            price(other) <= price(model) &&
            other.score! >= model.score! &&
            (price(other) < price(model) || other.score! > model.score!),
        ),
    ),
  )
}

/** The value frontier first by price, then the other scored models by score, then the rest by price. */
export function byValue<T extends Pick<ProviderModel, 'inputPrice' | 'score'>>(models: T[]) {
  const price = (model: T) => model.inputPrice ?? Infinity
  const frontier = valueFrontier(models)
  const rank = (model: T) => (frontier.has(model) ? 0 : model.score != null ? 1 : 2)
  return models.toSorted(
    (a, b) => rank(a) - rank(b) || (rank(a) === 1 ? b.score! - a.score! : 0) || price(a) - price(b),
  )
}
