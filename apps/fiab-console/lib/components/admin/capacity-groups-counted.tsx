'use client';

/**
 * Which resource groups the /admin/capacity "Resources deployed" number counts,
 * and which it could not read.
 */
import {
  Badge, Caption1, MessageBar, MessageBarBody, MessageBarTitle, makeStyles, tokens,
} from '@fluentui/react-components';

export interface CountedGroup {
  resourceGroup: string;
  subscription: string;
  /** null when the group could not be read in full. */
  resources: number | null;
}

export function deployedLabel(complete: boolean | undefined): string {
  return complete === false ? 'Resources deployed (incomplete)' : 'Resources deployed';
}

const useStyles = makeStyles({
  root: {
    display: 'flex', flexDirection: 'column', minWidth: 0,
    gap: tokens.spacingVerticalS,
    marginTop: tokens.spacingVerticalS, marginBottom: tokens.spacingVerticalL,
  },
  note: { color: tokens.colorNeutralForeground3 },
  chips: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, minWidth: 0 },
});

export function CapacityGroupsCounted({ groups, errors }: { groups: CountedGroup[]; errors: string[] }) {
  const s = useStyles();
  const unread = groups.filter((g) => g.resources === null).map((g) => g.resourceGroup);
  return (
    <div className={s.root}>
      {errors.length > 0 && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>
              {unread.length ? `Incomplete count: could not read ${unread.join(', ')}` : 'Incomplete count'}
            </MessageBarTitle>
            {errors.join(' · ')}
          </MessageBarBody>
        </MessageBar>
      )}
      <Caption1 className={s.note}>
        Counts what exists in Azure, including paused and stopped resources; it is not a count of what is
        running. Landing zones are those this Console can read.
      </Caption1>
      <div className={s.chips}>
        {groups.map((g) => (
          <Badge
            key={`${g.subscription}/${g.resourceGroup}`}
            appearance="tint"
            color={g.resources === null ? 'warning' : 'informative'}
            title={`Subscription ${g.subscription}`}
          >
            {g.resourceGroup}: {g.resources === null ? 'not read' : g.resources}
          </Badge>
        ))}
      </div>
    </div>
  );
}
