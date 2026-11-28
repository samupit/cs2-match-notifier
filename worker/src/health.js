// Decides when a failing HLTV poller should alert you (by failing the GitHub run -> email).
export const ALERT_AFTER = 60 * 60;          // HLTV must fail for 1 hour before the first alert
export const REALERT_EVERY = 6 * 60 * 60;    // then at most one alert per 6 hours

/**
 * prev: { failSince, lastAlert } (unix seconds, 0 = none)
 * allFailed: every HLTV request of this run failed
 * Returns the new { failSince, lastAlert } plus `alert` (should this run fail?).
 */
export function pollHealth(prev, allFailed, now) {
  if (!allFailed) return { failSince: 0, lastAlert: 0, alert: false };
  const failSince = prev.failSince || now;
  const alert = now - failSince >= ALERT_AFTER && (!prev.lastAlert || now - prev.lastAlert >= REALERT_EVERY);
  return { failSince, lastAlert: alert ? now : prev.lastAlert || 0, alert };
}
