import { createHmac, timingSafeEqual } from 'node:crypto';
import { RECOVERY_SCHEMA } from '../r08a/dual-recovery.mjs';
import { UPSTREAMS, validateAccessLog } from '../r08a/r08-config.mjs';
import { requireB2 } from './rate-windows.mjs';

const loginPath = '/api/auth/face/login';

function authenticate(check, node, receipt, state) {
  requireB2(receipt?.operationState === state && receipt.instanceId === node.instanceId && receipt.pid === node.pid
    && receipt.address === '127.0.0.1' && receipt.port === node.businessPort && receipt.profile === 'ISOLATED_MYSQL'
    && receipt.configDigest === node.configDigest && typeof receipt.proof === 'string'
    && /^[a-f0-9]{64}$/u.test(receipt.proof), 'R08B2_ABORT_NODE_PROOF_MISMATCH');
  const key = Buffer.from(node.proofKey, 'base64url');
  try {
    const hmac = createHmac('sha256', key).update(['D2-HARNESS-V1', check.headers['X-D1-Nonce'], receipt.instanceId, receipt.pid,
      receipt.address, receipt.port, receipt.profile, receipt.configDigest, check.headers['X-D1-Operation-Id'], state].join('\n')).digest();
    requireB2(timingSafeEqual(hmac, Buffer.from(receipt.proof, 'hex')), 'R08B2_ABORT_NODE_PROOF_MISMATCH');
  } finally { key.fill(0); }
}

export async function verifyIncompleteUpload({ sendPrefix, observe }) {
  // sendPrefix returns after disconnecting an incomplete request, not after a synthetic HTTP response.
  await sendPrefix(0.4);
  const facts = await observe();
  requireB2(facts?.challengeStatus === 'ISSUED' && facts.inferenceDelta === 0 && facts.businessWriteDelta === 0
    && facts.spills === 0 && facts.fileEvents === 0, 'R08B2_INCOMPLETE_UPLOAD_UNVERIFIED');
  const status = Number.isInteger(facts.edgeStatus) && facts.edgeStatus >= 100 && facts.edgeStatus <= 599
    ? facts.edgeStatus : null;
  return { challengeStatus: 'ISSUED', inferenceDelta: 0, businessWriteDelta: 0, spills: 0, fileEvents: 0,
    edgeStatus: status, classification: 'INCOMPLETE_UPLOAD' };
}

export function findNewPost(baseline, accessLog) {
  const allRows = validateAccessLog(accessLog);
  const old = new Map(baseline.map((row) => [row.traceId, JSON.stringify(row)]));
  const matches = allRows.filter((row) => old.has(row.traceId));
  const rows = allRows.filter((row) => !old.has(row.traceId));
  requireB2(old.size === baseline.length && old.size === matches.length && new Set(matches.map((row) => row.traceId)).size === old.size
    && matches.every((row) => old.get(row.traceId) === JSON.stringify(row)), 'R08B2_ABORT_LOG_BASELINE_CHANGED');
  if (rows.length === 0) return null;
  requireB2(rows.length === 1 && rows[0].method === 'POST' && UPSTREAMS.includes(rows[0].upstream), 'R08B2_ABORT_TRACE_AMBIGUOUS');
  return rows[0];
}

export async function verifyAcceptedAbort({ recovery, nodes, route, send, waitAccepted, prove, observe, resolveServerTrace }) {
  const operation = recovery.begin({ route, path: loginPath, step: 'D-08', nodes });
  const request = send({ 'X-D1-Operation-Id': operation });
  try {
    const accepted = await waitAccepted();
    requireB2(accepted === true, 'R08B2_SERVER_ACCEPTANCE_UNVERIFIED');
  } finally {
    request.abort();
    await request.closed;
  }
  requireB2(recovery.status() === 'UNKNOWN', 'R08B2_UNKNOWN_LOCK_MISSING');
  const trace = route === 'PROXIED_DUAL' ? await resolveServerTrace() : null;
  const selected = trace ? UPSTREAMS.indexOf(trace.row.upstream) : -1;
  requireB2(route !== 'PROXIED_DUAL' || (trace && selected >= 0 && nodes.length === 2), 'R08B2_ABORT_TRACE_AMBIGUOUS');
  // An aborted client transport is not a receipt for Java or its database transaction.
  let finished;
  for (const [index, node] of nodes.entries()) {
    const check = recovery.proofChallenge(operation, node.nodeId);
    const receipt = await prove(check, index === selected);
    if (trace) {
      authenticate(check, node, receipt, index === selected ? 'FINISHED' : 'UNKNOWN');
      if (index === selected) finished = { node, receipt };
    } else if (receipt?.operationState === 'FINISHED') recovery.acceptFinishedProof(operation, node.nodeId, receipt, node.proofKey);
  }
  const facts = await observe();
  requireB2(facts?.targetSchema === RECOVERY_SCHEMA && facts.challengeStatus === 'CONSUMED'
    && facts.templateUnchanged === true && facts.spills === 0 && facts.fileEvents === 0, 'R08B2_ACCEPTED_ABORT_UNVERIFIED');
  if (trace) {
    // Frozen access logs carry no URI or operation ID. Any second request or peer activity blocks attribution.
    const finalTrace = await resolveServerTrace();
    const exact = findNewPost(trace.baseline, finalTrace.accessLog);
    requireB2(exact?.traceId === trace.row.traceId && exact?.upstream === trace.row.upstream, 'R08B2_ABORT_TRACE_AMBIGUOUS');
    trace.accessLog = finalTrace.accessLog;
    recovery.bindTrace(operation, trace.row.traceId);
    recovery.acceptFinishedProof(operation, finished.node.nodeId, finished.receipt, finished.node.proofKey);
  }
  recovery.reconcile(operation, { ...facts, ...(trace ? { accessLog: trace.accessLog } : {}) });
  return { classification: 'ACCEPTED_CLIENT_ABORT', recovery: recovery.status(), challengeStatus: 'CONSUMED',
    templateUnchanged: true, spills: 0, fileEvents: 0,
    ...(trace ? { traceId: trace.row.traceId, upstream: trace.row.upstream,
      association: 'EXCLUSIVE_POST_DELTA_SIGNED_FINISHED_PEER_UNKNOWN_AND_DB' } : {}) };
}
