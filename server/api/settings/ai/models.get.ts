import { listAIModels, modelListQuery } from '../../../lib/ai-diagnostics'
export default defineEventHandler(event => listAIModels(validateInput(modelListQuery, getQuery(event))))
