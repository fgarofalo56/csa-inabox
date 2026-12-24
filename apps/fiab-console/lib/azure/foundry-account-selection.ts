/** Which AI Foundry account an explicit selector names, and whether the caller may use it. */
import { armScopeSegment } from './arm-scope-segment';
import { foundryAccountRefusal } from '@/lib/api/foundry-account-access';

/**
 * The default account and accounts in the deployment inventory are open to
 * every caller; any other account needs a tenant admin (`refusal` is set).
 * `sub` and `rg` are the deployment's Foundry subscription and resource group.
 */
export async function selectAccount(selector: { name: string; rg?: string; sub?: string }, sub: string, rg: string) {
  // The default account: the env one, or any in the group discovery reads when none is set.
  const envAccount = process.env.LOOM_AOAI_ACCOUNT;
  const isDefaultName = !envAccount || selector.name.toLowerCase() === envAccount.toLowerCase();
  const defaultRg = (envAccount && process.env.LOOM_AOAI_RG) || rg;
  const accountRg = selector.rg || (isDefaultName ? defaultRg : rg);
  const accountSub = selector.sub || sub;
  const path = `/subscriptions/${armScopeSegment(accountSub, 'subscription')}/resourceGroups/${armScopeSegment(accountRg, 'resource group')}/providers/Microsoft.CognitiveServices/accounts/${armScopeSegment(selector.name, 'account')}`;
  const isDefault = isDefaultName && accountSub.toLowerCase() === sub.toLowerCase() && accountRg.toLowerCase() === defaultRg.toLowerCase();
  return { path, accountRg, refusal: isDefault ? null : await foundryAccountRefusal(path) };
}
