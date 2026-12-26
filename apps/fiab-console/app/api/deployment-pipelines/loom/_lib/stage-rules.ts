/**
 * Who may set the deployment rules of a stage, and which rules a deployment uses.
 * The rules name servers, databases and storage accounts, and the installers work
 * there with Loom's own account.
 */
import type { NextResponse } from 'next/server';
import { denyUnlessTenantAdmin } from '@/lib/api/scale-role';
import { storedTenantAdminRole } from '@/lib/auth/pipeline-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { pipelineStageRulesContainer } from '@/lib/azure/cosmos-client';
import type { LoomDeployRule, LoomPipelineStageRulesDoc } from '@/lib/types/loom-pipeline';
import { loadStageRules } from './pipeline-store';

const REASON = 'Deployment rules name the servers, databases and storage accounts that Loom deploys to with its own account, so only a tenant admin can set them.';
const REMEDIATION = 'Ask a tenant admin to save the rules of this stage.';

/** Null when this person may set deployment rules, else the refusal. */
export const denyRuleValues = (session: SessionPayload): NextResponse | null => denyUnlessTenantAdmin(session, REASON, REMEDIATION);

/** A deployment that its stage rules do not allow. */
export class StageRulesRefusedError extends Error {
  readonly status = 403;
  constructor(unanswered: boolean) {
    super(unanswered
      ? `${REASON} Loom could not confirm that the person who saved the rules of this stage is one, because Microsoft Graph did not answer. Try again later.`
      : `${REASON} The rules of this stage have no record of a tenant admin who saved them. ${REMEDIATION}`);
  }
}

/** The object id of the person who saved the rules (`updatedBy` of the rules document), or null. */
async function saverOf(pipelineId: string, stageId: string): Promise<string | null> {
  const { resource } = await (await pipelineStageRulesContainer())
    .item(`rules:${pipelineId}:${stageId}`, pipelineId).read<LoomPipelineStageRulesDoc>();
  return resource?.updatedBy || null;
}

/** The rules for a deployment: a tenant admin runs it, or saved the rules. */
export async function stageRulesForRun(pipelineId: string, stageId: string, runner: SessionPayload): Promise<LoomDeployRule[]> {
  const rules = await loadStageRules(pipelineId, stageId);
  if (rules.length === 0 || requireTenantAdmin(runner) === null) return rules;
  const saver = await saverOf(pipelineId, stageId);
  const role = saver ? await storedTenantAdminRole(saver, '') : 'not-held';
  if (role === 'held') return rules;
  throw new StageRulesRefusedError(role === 'unknown');
}
