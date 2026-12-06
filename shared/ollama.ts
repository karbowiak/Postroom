/** Ollama wire responses. Model output remains unknown until the domain validator accepts it. */
export type OllamaModelInfo = {
  capabilities?: string[]
  remote_host?: string
  remote_model?: string
}
export type OllamaModel = OllamaModelInfo & {
  name: string
  size?: number
  size_vram?: number
  context_length?: number
  details?: { family?: string; quantization_level?: string; parameter_size?: string }
}
export type OllamaModels = { models?: OllamaModel[] }
export type OllamaEmbedding = { embeddings?: unknown; prompt_eval_count?: number }
