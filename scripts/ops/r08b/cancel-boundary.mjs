import { RECOVERY_SCHEMA } from '../r08a/dual-recovery.mjs';
import { requireB2 } from './rate-windows.mjs';

const loginPath = '/api/auth/face/login';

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

export async function verifyAcceptedAbort({ recovery, nodes, route, send, waitAccepted, prove, observe, traceId }) {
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
  if (route === 'PROXIED_DUAL' && traceId) recovery.bindTrace(operation, traceId);
  // An aborted client transport is not a receipt for Java or its database transaction.
  for (const node of nodes) {
    const check = recovery.proofChallenge(operation, node.nodeId);
    const receipt = await prove(check);
    if (receipt?.operationState === 'FINISHED') recovery.acceptFinishedProof(operation, node.nodeId, receipt, node.proofKey);
  }
  const facts = await observe();
  requireB2(facts?.targetSchema === RECOVERY_SCHEMA && facts.challengeStatus === 'CONSUMED'
    && facts.templateUnchanged === true && facts.spills === 0 && facts.fileEvents === 0, 'R08B2_ACCEPTED_ABORT_UNVERIFIED');
  recovery.reconcile(operation, facts);
  return { classification: 'ACCEPTED_CLIENT_ABORT', recovery: recovery.status(), challengeStatus: 'CONSUMED',
    templateUnchanged: true, spills: 0, fileEvents: 0 };
}
