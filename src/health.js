// Decides when a broken source is worth telling someone about.
//
// A failed poll is usually nothing: the next run picks up whatever was missed.
// So a failure is only counted here, and reported on Discord once a source has
// been down for a while. After that it stays quiet, apart from a weekly reminder
// and a message when the source works again.

const MIN_FAILURES = 3;
const MIN_DOWN_MS = 12 * 60 * 60 * 1000;
const REMIND_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param state   contents of data/health.json: { [source]: { failures, since, error, alertedAt } }
 * @param results this run's outcome: { [source]: null when fine, or an error message }
 * @returns {{ state: object, events: { type: 'down'|'recovered', source: string, since: string, error?: string }[] }}
 */
export function updateHealth(state, results, now = new Date()) {
  const next = { ...state };
  const events = [];

  for (const [source, error] of Object.entries(results)) {
    const prev = state[source];

    if (!error) {
      if (prev?.alertedAt) events.push({ type: 'recovered', source, since: prev.since });
      delete next[source];
      continue;
    }

    const entry = {
      failures: (prev?.failures ?? 0) + 1,
      since: prev?.since ?? now.toISOString(),
      error,
      alertedAt: prev?.alertedAt ?? null,
    };
    const isDown = entry.failures >= MIN_FAILURES && now - new Date(entry.since) >= MIN_DOWN_MS;
    const isDue = !entry.alertedAt || now - new Date(entry.alertedAt) >= REMIND_MS;
    if (isDown && isDue) {
      events.push({ type: 'down', source, since: entry.since, error });
      entry.alertedAt = now.toISOString();
    }
    next[source] = entry;
  }

  return { state: next, events };
}
