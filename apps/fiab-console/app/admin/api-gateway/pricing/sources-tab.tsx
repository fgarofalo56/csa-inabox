'use client';

import { Body1, Caption1, MessageBar, MessageBarBody, Spinner, Subtitle2, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { usePricing } from './use-pricing';

const useStyles = makeStyles({
  card: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  muted: { color: tokens.colorNeutralForeground3 },
  link: { overflowWrap: 'anywhere' },
});

export function SourcesTab() {
  const s = useStyles();
  const { res } = usePricing();
  if (!res) return <Spinner label="Loading sources" />;
  if (!res.ok || !res.data) return <MessageBar intent="error"><MessageBarBody>{res.error ?? 'Sources are unavailable.'}</MessageBarBody></MessageBar>;
  const used = (id: string) => res.data!.prices.filter((p) => p.sourceId === id).length;
  const ids = new Set(res.data.sources.map((x) => x.id));
  const orphan = res.data.prices.filter((p) => !ids.has(p.sourceId) && p.layer === 'seed');
  return (
    <>
      {orphan.length > 0 ? <MessageBar intent="warning"><MessageBarBody>{orphan.length} list price(s) cite a source that is not listed.</MessageBarBody></MessageBar> : null}
      <TileGrid minTileWidth={320}>
        {res.data.sources.map((src) => (
          <div key={src.id} className={s.card}>
            <Subtitle2>{src.name}</Subtitle2>
            <Body1 className={s.link}><a href={src.url}>{src.url}</a></Body1>
            {src.docs ? <Caption1 className={mergeClasses(s.muted, s.link)}>Documented at <a href={src.docs}>{src.docs}</a></Caption1> : null}
            <Caption1 className={s.muted}>Read {src.readDate}. {used(src.id)} price{used(src.id) === 1 ? '' : 's'} cite this source.</Caption1>
          </div>
        ))}
      </TileGrid>
    </>
  );
}
