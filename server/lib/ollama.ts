import { z } from 'zod'
import type { OllamaModelInfo, OllamaModels } from '../../shared/ollama'
import type { ProviderModel } from '../../shared/ai-providers'
import { instanceConnections } from './accounts'
/** A local Ollama address: loopback, private IP or a Kubernetes service. */
export const ollamaUrlSchema = z
  .string()
  .url()
  .refine(value => {
    const url = new URL(value)
    const host = url.hostname
    const internal =
      ['localhost', '127.0.0.1', '[::1]', 'ollama'].includes(host) ||
      host.endsWith('.svc') ||
      host.endsWith('.svc.cluster.local') ||
      /^10\.\d+\.\d+\.\d+$/.test(host) ||
      /^192\.168\.\d+\.\d+$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      internal &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/'
    )
  }, 'Use a local Ollama address, private IP, or Kubernetes .svc address.')
export const modelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9._/:@+-]+$/)
/** Ollama can proxy cloud models; those would send mail off the machine without saying so. */
export function rejectOllamaCloud(
  value: {
    provider: string
    model: string
  },
  ctx: z.RefinementCtx,
) {
  if (value.provider === 'ollama' && /(?:cloud|https?:)/i.test(value.model)) {
    ctx.addIssue({ code: 'custom', path: ['model'], message: 'Choose a locally installed model.' })
  }
}
const controllers = new Set<AbortController>()
export function stopOllama() {
  for (const controller of controllers) controller.abort()
  controllers.clear()
}
export async function ollama<T = unknown>(
  path: string,
  settings: {
    baseUrl: string
  },
  body?: unknown,
  timeout = 90000,
): Promise<T> {
  if (!(await instanceConnections()).ollamaOrigins.includes(new URL(settings.baseUrl).origin)) {
    throw new Error('This Ollama address is not approved for this Postroom instance.')
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  controllers.add(controller)
  try {
    const response = await fetch(settings.baseUrl.replace(/\/$/, '') + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      signal: controller.signal,
      redirect: 'error',
    })
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as {
        error?: unknown
      }
      throw new Error(
        `Ollama returned HTTP ${response.status}: ${typeof detail.error === 'string' ? detail.error.slice(0, 300) : 'Check the selected model and Ollama logs.'}`,
      )
    }
    return (await response.json()) as T
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        timedOut
          ? `Ollama did not answer within ${timeout / 1000} seconds. Try a smaller model or less message text.`
          : 'Stopped because Postroom restarted. The job is retried automatically.',
        { cause: error },
      )
    }
    if (error instanceof TypeError) {
      throw new Error('Cannot reach local Ollama. Start Ollama and test the connection again.', {
        cause: error,
      })
    }
    throw error
  } finally {
    clearTimeout(timer)
    controllers.delete(controller)
  }
}
/** Installed local models that offer a capability: completion, decision or embedding. */
export async function ollamaModels(
  settings: {
    baseUrl: string
  },
  kind: ProviderModel['kind'] | 'any' = 'any',
): Promise<ProviderModel[]> {
  const data = await ollama<OllamaModels>('/api/tags', settings, undefined, 5000)
  const capability = kind === 'chat' ? 'completion' : kind
  return (data.models || [])
    .filter(
      model =>
        !model.remote_host &&
        !model.remote_model &&
        !/(?:cloud)/i.test(model.name) &&
        (!model.capabilities ||
          (kind === 'any'
            ? ['completion', 'decision'].some(name => model.capabilities?.includes(name))
            : model.capabilities.includes(capability))),
    )
    .map(model => ({
      id: String(model.name),
      kind: model.capabilities?.includes('decision')
        ? 'decision'
        : kind === 'embedding'
          ? 'embedding'
          : 'chat',
      description: [model.details?.family, model.details?.quantization_level].filter(Boolean).join(' · '),
      context: null,
      inputPrice: 0,
      outputPrice: 0,
      structured: true,
      retains: false,
      retentionDays: 0,
      training: false,
      region: 'local',
      privacy: 'Runs on your Ollama host. Nothing leaves your network.',
      parameters: String(model.details?.parameter_size || ''),
      size: Number(model.size) || 0,
    }))
}
export async function assertLocalModel(settings: {
  baseUrl: string
  model: string
  engine: 'decision' | 'chat'
}) {
  const info = await ollama<OllamaModelInfo>('/api/show', settings, { model: settings.model }, 5000)
  if (info.remote_host || info.remote_model) {
    throw new Error('This model runs remotely. Select a locally installed model.')
  }
  const capability = settings.engine === 'decision' ? 'decision' : 'completion'
  if (info.capabilities && !info.capabilities.includes(capability)) {
    throw new Error(
      `This model does not support the selected ${settings.engine} API. Change the engine or model.`,
    )
  }
}
