/**
 * Handles for the Databricks contexts and Jupyter kernels that run notebook
 * cells. A handle is signed for one notebook, one cluster and one user, so it
 * is of no use in another notebook or to anyone else.
 */
import { createHash } from 'node:crypto';
import type { SessionPayload } from '@/lib/auth/session';
import {
  mintExecContextHandle, verifyExecContextHandle, type ExecContextScope,
} from '../../items/databricks-notebook/_lib/notebook-exec-scope';

/** Stand-ins for the cluster of the Azure ML compute instance's kernels and sessions. */
export const AML_KERNEL = 'aml-kernel';
export const AML_SESSION = 'aml-session';

/** One context runs cells of every language, so the language is not part of its scope. */
const scopeOf = (session: SessionPayload, notebookId: string, cluster: string): ExecContextScope => ({
  itemId: `${notebookId}/${session.claims.oid}`, clusterId: cluster, language: 'cells',
});

export const sealContext = (session: SessionPayload, notebookId: string, cluster: string, id: string): string =>
  mintExecContextHandle(scopeOf(session, notebookId, cluster), id);

/** The id a handle stands for, or null when it was not made for this notebook, cluster and user. */
export const openContext = (session: SessionPayload, notebookId: string, cluster: string, handle: unknown): string | null =>
  verifyExecContextHandle(scopeOf(session, notebookId, cluster), handle);

/**
 * The path a user's kernel session is registered under. A Jupyter server keeps
 * one session for each path and answers a second request for it with the same
 * kernel, so the path carries the notebook and the user. It stays in the folder
 * of the notebook, which is where the kernel starts.
 */
export const ownKernelPath = (session: SessionPayload, notebookId: string, path: string): string =>
  `${path}.loom-${createHash('sha256').update(JSON.stringify([notebookId, session.claims.oid.trim().toLowerCase()])).digest('hex').slice(0, 32)}.ipynb`;
