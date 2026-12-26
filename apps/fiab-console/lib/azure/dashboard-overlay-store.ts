/** Reads the saved overlay of a dashboard. The caller checks access to the dashboard first. */
import { pbiDashboardOverlaysContainer } from '@/lib/azure/cosmos-client';
import type { DashboardOverlay } from '@/lib/azure/dashboard-overlay';

export async function readDashboardOverlay(id: string): Promise<DashboardOverlay | null> {
  const container = await pbiDashboardOverlaysContainer();
  try {
    const { resource } = await container.item(id, id).read<DashboardOverlay>();
    return resource ?? null;
  } catch (e: any) {
    if (e?.code === 404) return null;
    throw e;
  }
}
