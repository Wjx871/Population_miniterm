// Ephemeral in-memory handoff for a freshly issued LOGIN challenge from /login -> /face/login.
// Never persisted to URL, sessionStorage, or localStorage; consumed once and cleared immediately.
let pending = null

export function setPendingFaceLogin(username, challenge) {
  pending = { username, challenge }
}

export function consumePendingFaceLogin() {
  const value = pending
  pending = null
  return value
}

export function clearPendingFaceLogin(challenge) {
  if (!challenge || pending?.challenge === challenge) pending = null
}
