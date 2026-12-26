/** The message of a refusal, for a library that reports it in its own way. */
import { refusalText as textOf } from '@/lib/util/admin-refusal';

export async function refusalText(denied: Response): Promise<string> {
  return textOf(await denied.clone().json().catch(() => null), denied.status);
}
