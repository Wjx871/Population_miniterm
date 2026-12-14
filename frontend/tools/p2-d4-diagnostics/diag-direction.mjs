/** MediaPipe matrix yaw and unmirrored image horizontal motion have opposite signs.
 * Convert only the isolated diagnostic's copy; pitch, roll, source bytes and shared core are untouched. */
export function toImageAxisObservation(observation) {
  const pose = observation.rawPose;
  return !pose || !Number.isFinite(pose.yaw) ? observation
    : { ...observation, rawPose: { ...pose, yaw: -pose.yaw } };
}

export function imageYawForSyntheticAction(action) {
  // A camera facing the subject sees their left turn move the nose to image right.
  if (action === 'TURN_LEFT') return 45;
  if (action === 'TURN_RIGHT') return -45;
  throw new Error('INVALID_REQUEST');
}
