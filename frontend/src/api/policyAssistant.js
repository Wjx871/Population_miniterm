import request from './request.js'

export const getPolicySuggestions = () => request.get('/assistant/policy/suggestions')
export const queryPolicyAssistant = (question, history = [], { retrievalMode = 'RAG', asOf } = {}) =>
  request.post('/assistant/policy/query', { question, history, retrievalMode, asOf: asOf || undefined }, { timeout: 75000 })
export const generateMaterialChecklist = (question, idCardRecognized) => request.post('/assistant/policy/check-materials', { question, idCardRecognized })
