'use client';

import { AdminShell } from '@/lib/components/admin-shell';
import { AdminSearchIndexesPane } from '@/lib/panes/admin-search-indexes';
import { SectionExplainer } from '@/lib/components/ui/learn-popover';
import { makeStyles, tokens } from '@fluentui/react-components';

const useStyles = makeStyles({
  explainer: { marginBottom: tokens.spacingVerticalL },
});

export default function AdminSearchIndexesPage() {
  const s = useStyles();
  return (
    <AdminShell
      sectionTitle="AI Search indexes"
      learn={{
        title: 'Indexes approved for agents',
        content:
          'Data agents and chat ground their answers on Azure AI Search indexes. A tenant admin decides which indexes they may use.',
        tips: [
          'Starts in report only: nothing changes for agents until you click Enforce',
          'Nothing is approved automatically',
          'Hosted agent apps and published agents search with their own configuration and are not covered',
          'An index built from your own data with index-my-data stays usable by people who can read that item',
          'Every approval, removal and mode change is audited',
        ],
        learnMoreHref: 'https://learn.microsoft.com/azure/search/search-what-is-an-index',
      }}
    >
      <div className={s.explainer}>
        <SectionExplainer>
          The indexes on the search service, apart from the ones Loom builds for itself. Review what
          is in use, approve what agents should keep using, then enforce the list. The list covers
          searches Loom runs, not hosted agent apps or published agents.
        </SectionExplainer>
      </div>
      <AdminSearchIndexesPane />
    </AdminShell>
  );
}
