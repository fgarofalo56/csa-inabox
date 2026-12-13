'use client';

/**
 * #5614 AC10 - the placement badge the eventstream, KQL database and eventhouse
 * editors show next to their header badges.
 *
 *   dedicated-legacy -> Badge "Dedicated (legacy)" + a LearnPopover
 *   dedicated        -> Badge "Dedicated"
 *   shared / unbound -> nothing (the default needs no flag)
 *
 * Display only: no behaviour changes. The classification comes from
 * `lib/azure/backing-classification.ts`, which reads the server-owned receipt.
 */
import { useEffect, useState } from 'react';
import { Badge, makeStyles, tokens } from '@fluentui/react-components';
import { LearnPopover } from '@/lib/components/ui/learn-popover';
import { clientFetch } from '@/lib/client-fetch';
import { classifyBacking, type BackingClassification } from '@/lib/azure/backing-classification';

const useStyles = makeStyles({
  row: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    minWidth: 0,
    gap: tokens.spacingHorizontalXS,
  },
});

const MIGRATION_DOC =
  'https://github.com/fgarofalo56/csa-inabox/blob/main/docs/fiab/shared-by-default-migration.md';

export function legacyBackingExplainer(kind: 'eventstream' | 'kql'): string {
  const own = kind === 'eventstream' ? 'Event Hub' : 'Azure Data Explorer database';
  return `This item predates shared backing, so it keeps its own ${own} instead of using the workspace's shared one. `
    + 'Nothing is moved or deleted automatically. '
    + 'See the shared-by-default migration doc for what that means and how a later, operator-approved cleanup works.';
}

export function BackingBadge({
  classification,
  kind,
}: {
  classification: BackingClassification;
  kind: 'eventstream' | 'kql';
}) {
  const s = useStyles();
  if (classification === 'dedicated-legacy') {
    return (
      <span className={s.row}>
        <Badge appearance="outline" color="warning" data-testid="backing-badge-legacy">Dedicated (legacy)</Badge>
        <LearnPopover
          title="Dedicated (legacy)"
          content={legacyBackingExplainer(kind)}
          learnMoreHref={MIGRATION_DOC}
        />
      </span>
    );
  }
  if (classification === 'dedicated') {
    return (
      <span className={s.row}>
        <Badge appearance="outline" color="informative" data-testid="backing-badge-dedicated">Dedicated</Badge>
      </span>
    );
  }
  return null;
}

/**
 * Self-fetching variant for an editor that has no item record of its own: reads
 * the item (`/api/cosmos-items/<type>/<id>`) and classifies its receipt. A failed
 * read shows nothing (the badge is a hint, never a gate).
 */
export function ItemBackingBadge({ type, id, kind }: { type: string; id: string; kind: 'eventstream' | 'kql' }) {
  const [c, setC] = useState<BackingClassification>('unbound');
  useEffect(() => {
    if (!id || id === 'new') return;
    let live = true;
    (async () => {
      try {
        const r = await clientFetch(`/api/cosmos-items/${type}/${id}`);
        if (!r.ok) return;
        const j = await r.json();
        if (live) setC(classifyBacking({ type, workspaceId: j?.workspaceId, state: j?.state }));
      } catch {
        /* hint only */
      }
    })();
    return () => { live = false; };
  }, [type, id]);
  return <BackingBadge classification={c} kind={kind} />;
}
