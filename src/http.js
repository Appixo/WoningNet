// fetch with a timeout and a few retries.
//
// Both sites hiccup now and then (a dropped connection, a 503 during a deploy).
// Those are over within seconds, so they are retried here instead of failing the
// run. Anything else, like a 403 or 404, is returned to the caller as is.

const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const DELAYS_MS = [1000, 4000];
const TIMEOUT_MS = 20_000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function request(url, options = {}, { delays = DELAYS_MS, timeoutMs = TIMEOUT_MS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const isLast = attempt >= delays.length;
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (isLast || !RETRY_STATUS.has(res.status)) return res;
      await res.body?.cancel();
    } catch (error) {
      // Node reports every network problem as "fetch failed"; the reason is in
      // the cause. Only the host goes in the message, never the full URL.
      if (isLast) {
        const reason = error.cause?.code ?? error.cause?.message ?? error.message;
        throw new Error(`${new URL(url).host} is unreachable (${reason})`, { cause: error });
      }
    }
    await sleep(delays[attempt]);
  }
}
