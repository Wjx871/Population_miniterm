// Mirror only the preview. Worker matrix yaw is opposite to unmirrored
// image motion; synthetic input already uses image coordinates (left = +).
export function toImageAxisObservation(observation) {
  const pose = observation.rawPose
  if (observation.adapterKind !== 'mediapipe-worker' || !Number.isFinite(pose?.yaw)) return observation
  return { ...observation, rawPose: { ...pose, yaw: -pose.yaw } }
}
