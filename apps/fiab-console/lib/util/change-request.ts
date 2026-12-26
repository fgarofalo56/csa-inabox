/** Send a change without a body to one of Loom's routes. */
import { clientFetch } from '@/lib/client-fetch';
import { refusalText } from '@/lib/util/admin-refusal';

/** The message to show when the change failed, else null. */
export async function changeError(url: string, method: 'POST' | 'DELETE'): Promise<string | null> {
  try {
    const r = await clientFetch(url, { method });
    const j = await r.json();
    return j.ok ? null : j.gate?.message || refusalText(j, r.status);
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}
