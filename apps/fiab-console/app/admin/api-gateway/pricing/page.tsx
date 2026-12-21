'use client';

/** /admin/api-gateway/pricing - the dated, source-cited price list and the deployments it does or does not cover (W4-4). */
import { useState } from 'react';
import { Tab, TabList, makeStyles, tokens } from '@fluentui/react-components';
import { AdminShell } from '@/lib/components/admin-shell';
import { PricesTab } from './prices-tab';
import { SourcesTab } from './sources-tab';
import { UnpricedTab } from './unpriced-tab';
import { CloudsTab } from './clouds-tab';

const TABS = [
  { id: 'prices', label: 'Prices' },
  { id: 'sources', label: 'Sources' },
  { id: 'unpriced', label: 'Unpriced deployments' },
  { id: 'clouds', label: 'Clouds and endpoints' },
] as const;

const useStyles = makeStyles({ body: { paddingTop: tokens.spacingVerticalL, minWidth: 0 } });

export default function PricingPage() {
  const s = useStyles();
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('prices');
  return (
    <AdminShell
      sectionTitle="Pricing"
      learn={{
        title: 'Pricing',
        content: 'List prices for model deployments, each with its source and the date it was read. Cost is computed from tokens when you look at it, using the price in force on each day. A deployment with no matching price shows No price; it is never counted as free.',
        tips: [
          'Prices are per cloud: a Commercial price is never applied to a Government endpoint',
          'Recording a price adds a new dated version; earlier versions are kept and never edited',
          'Set a host\'s cloud under Clouds and endpoints when it cannot be inferred',
        ],
      }}
    >
      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as typeof tab)}>
        {TABS.map((t) => <Tab key={t.id} value={t.id}>{t.label}</Tab>)}
      </TabList>
      <div className={s.body}>
        {tab === 'prices' ? <PricesTab /> : tab === 'sources' ? <SourcesTab /> : tab === 'unpriced' ? <UnpricedTab /> : <CloudsTab />}
      </div>
    </AdminShell>
  );
}
