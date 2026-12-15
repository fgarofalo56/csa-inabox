/**
 * #5691: cancel the Spark sessions/batches THIS run started. The run stamps every
 * request with `x-loom-uat-run: <tag>` (playwright.config.ts) and the console names the
 * Livy work `...-uat-<tag>`; this asks the console (the workspace is private, so it
 * must be the console) to cancel exactly those. Returns { ok, detail } and never
 * throws, so it is safe in a finally / signal path. A failed clean-up is reported as
 * FAILED, never as clean.
 */
export async function cleanupSparkWork(baseUrl, storageState, tag, fetchImpl = fetch) {
  try {
    const c = storageState.cookies[0];
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/api/admin/spark/uat-cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${c.name}=${c.value}` },
      body: JSON.stringify({ runTag: tag }),
    });
    const text = await res.text();
    return { ok: res.ok, detail: `http=${res.status} ${text.slice(0, 400)}` };
  } catch (err) {
    return { ok: false, detail: `request failed: ${err && err.message ? err.message : String(err)}` };
  }
}
