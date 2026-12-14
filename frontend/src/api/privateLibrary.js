import request from './request.js'

const base = '/assistant/library'
const documents = base + '/documents'
const extraction = (id, action, data) => request.post(`${documents}/${id}/extraction/${action}`, data, { timeout: 22000 })
export const library = {
  scan: (id, version) => extraction(id, 'scan', { version }),
  analyze: (id, data) => extraction(id, 'model', data),
  collaborate: (id, data) => extraction(id, 'collaborate', data),
  review: (id, data) => extraction(id, 'review', data),
  list: () => request.get(documents),
  graph: (id, version, segment) => request.get(`${documents}/${id}/graph`, { params: { version, segment } }),
  query: body => request.post(base + '/query', body),
  retry: id => request.post(`${documents}/${id}/retry`),
  remove: id => request.delete(`${documents}/${id}`),
  download: id => request.get(`${documents}/${id}/download`, { responseType: 'blob' }),
  upload(file, id) {
    const data = new FormData()
    data.append('file', file)
    return id ? request.put(`${documents}/${id}`, data) : request.post(documents, data)
  },
}
