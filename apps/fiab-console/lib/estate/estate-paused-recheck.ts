/**
 * ESTATE PAUSED BANNER - re-check what the pause record says against ARM.
 *
 * The snapshot records what happened WHEN the pause ran. A resource whose pause
 * was rejected then may have scaled down since (measured 2026-12-23: six apps
 * listed as "still running" all had 0 live replicas), and one recorded as stopped
 * may be running again. So the banner does not state a CURRENT power state from
 * the record: it re-reads each resource through the actuator's own `readPower`.
 *
 * READ ONLY. Only `readPower` is called, so a banner load can never change the
 * power state of anything.
 *
 * Cached per snapshot for {@link BANNER_CHECK_TTL_MS} (single-flight, shared by
 * every signed-in user on this replica; any pause or resume clears it).
 */
import { createArmActuator, type EstateActuator, type PowerRead } from './pause-actuator';
import { cachedStateRead } from './estate-state-cache';
import { isPausedState, isRunningState, type EstatePauseSnapshot, type PausedResourceSnapshot } from './pause-state';

export const BANNER_CHECK_TTL_MS = 60_000;
const READ_CONCURRENCY = 5;

export type BannerVerdict = 'down' | 'running' | 'unconfirmed';

export interface PausedBannerCheck {
  checkedAt: string;
  /** Read back now as not running. */
  down: string[];
  /** Read back now as running. */
  running: string[];
  /** The read failed, or returned a state that is neither. */
  unconfirmed: string[];
}

/**
 * PURE. A Container App is judged by its LIVE replicas (0 = down, whatever its
 * minReplicas says); a scale set at capacity 0 is down; everything else goes by
 * its power word.
 */
export function bannerVerdict(resourceType: string, power: PowerRead): BannerVerdict {
  if (!power.reading) return 'unconfirmed';
  const type = resourceType.toLowerCase();
  const state = power.reading.powerState;
  if (type === 'microsoft.app/containerapps') {
    if (!power.aca) return 'unconfirmed';
    return power.aca.live === 0 ? 'down' : 'running';
  }
  if (type === 'microsoft.compute/virtualmachinescalesets' && power.replicaCount === 0) return 'down';
  if (isPausedState(state)) return 'down';
  return isRunningState(state) ? 'running' : 'unconfirmed';
}

/** The entries the banner speaks about: everything the pause found running. */
function judged(snapshot: EstatePauseSnapshot): PausedResourceSnapshot[] {
  return snapshot.resources.filter((r) => !isPausedState(r.prePausePowerState));
}

async function readVerdicts(
  entries: readonly PausedResourceSnapshot[],
  actuator: Pick<EstateActuator, 'readPower'> | null,
): Promise<PausedBannerCheck> {
  const verdicts: BannerVerdict[] = [];
  for (let i = 0; i < entries.length; i += READ_CONCURRENCY) {
    verdicts.push(...await Promise.all(entries.slice(i, i + READ_CONCURRENCY).map(async (e): Promise<BannerVerdict> => {
      if (!actuator) return 'unconfirmed';
      try {
        return bannerVerdict(e.resourceType, await actuator.readPower(e));
      } catch {
        return 'unconfirmed'; // a failed read establishes nothing
      }
    })));
  }
  const pick = (v: BannerVerdict) => entries.filter((_e, i) => verdicts[i] === v).map((e) => e.name);
  return {
    checkedAt: new Date().toISOString(),
    down: pick('down'),
    running: pick('running'),
    unconfirmed: pick('unconfirmed'),
  };
}

/** Never throws: anything that could not be read is reported as unconfirmed. */
export async function recheckPausedSnapshot(
  tenantId: string,
  snapshot: EstatePauseSnapshot,
  makeActuator: () => Promise<Pick<EstateActuator, 'readPower'>> = createArmActuator,
): Promise<PausedBannerCheck> {
  return cachedStateRead(
    `banner|${tenantId}|${snapshot.id}`,
    async () => ({
      cacheable: true,
      value: await readVerdicts(judged(snapshot), await makeActuator().catch(() => null)),
    }),
    BANNER_CHECK_TTL_MS,
  );
}
