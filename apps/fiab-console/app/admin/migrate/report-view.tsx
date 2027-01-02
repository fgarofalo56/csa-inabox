'use client';

/** The migration-readiness report: totals, SQL conversion verdicts and the per-object mapping. */
import { Fragment, useState } from 'react';
import {
  Badge, Body1, Button, Caption1, MessageBar, MessageBarBody, MessageBarTitle, Subtitle2,
  Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow,
} from '@fluentui/react-components';
import {
  CheckmarkCircle20Regular, ChevronDown16Regular, ChevronRight16Regular,
  DatabaseArrowRight20Regular, Warning20Regular,
} from '@fluentui/react-icons';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import {
  MIGRATION_SOURCE_LABELS, effortBadgeColor,
  type AssessedObject, type ReadinessReport,
} from '@/lib/migrate/assessment';
import { useStyles } from './styles';

/** A result with conditions is never shown as simply safe. */
function verdictBadge(o: AssessedObject): { label: string; color: 'success' | 'warning' | 'danger' } {
  const n = o.conditions?.length ?? 0;
  if (o.verdict === 'cannot-match') return { label: 'cannot-match', color: 'danger' };
  if (o.verdict === 'needs-review') return { label: 'needs-review', color: 'warning' };
  if (n > 0) return { label: `auto-convertible, ${n} condition${n === 1 ? '' : 's'}`, color: 'warning' };
  return { label: 'auto-convertible', color: 'success' };
}

const fullName = (o: AssessedObject): string => [o.database, o.schema, o.name].filter(Boolean).join('.');

export function ReportView({ report, onCopyIn }: { report: ReadinessReport; onCopyIn: () => void }) {
  const styles = useStyles();
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const itemTypeEntries = Object.entries(report.byLoomItemType).sort((a, b) => b[1] - a[1]);
  // Verdicts read Snowflake definitions only.
  const verdicts = report.sourceType === 'snowflake';
  const conditional = report.objects.filter((o) => o.conditions?.length).length;
  const unreadViews = report.objects.filter((o) => o.sourceKind === 'sql-view' && !o.definitionRead).length;
  // A table has no SQL to convert, so it is not counted as needing review.
  const withSql = report.objects.filter((o) => o.sourceKind === 'sql-view' || o.definitionRead);
  const count = (v: AssessedObject['verdict']) => withSql.filter((o) => o.verdict === v).length;
  const columns = verdicts ? 6 : 5;

  const toggle = (i: number) => setOpen((prev) => {
    const next = new Set(prev);
    if (!next.delete(i)) next.add(i);
    return next;
  });

  return (
    <>
      <TileGrid minTileWidth={220}>
        <div className={styles.tile}>
          <Caption1 className={styles.tileLabel}>Objects enumerated</Caption1>
          <div className={styles.tileValue}>{report.totals.objects.toLocaleString()}</div>
          <Caption1 className={styles.tileLabel}>{report.sourceLabel || MIGRATION_SOURCE_LABELS[report.sourceType]}</Caption1>
        </div>
        <div className={styles.tile}>
          <Caption1 className={styles.tileLabel}>1:1 mappings</Caption1>
          <div className={styles.tileValue}>{report.totals.oneToOne.toLocaleString()}</div>
          <div className={styles.badgeRow}>
            <Badge appearance="tint" color="success" icon={<CheckmarkCircle20Regular />}>direct Loom item</Badge>
          </div>
        </div>
        <div className={styles.tile}>
          <Caption1 className={styles.tileLabel}>Needs review</Caption1>
          <div className={styles.tileValue}>{report.totals.needsReview.toLocaleString()}</div>
          <div className={styles.badgeRow}>
            <Badge appearance="tint" color="warning" icon={<Warning20Regular />}>manual step</Badge>
          </div>
        </div>
      </TileGrid>

      {report.notes?.length ? (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>Not everything was read</MessageBarTitle>
            {report.notes.join(' ')}
          </MessageBarBody>
        </MessageBar>
      ) : null}

      {verdicts && (
        <div className={styles.section} data-testid="verdict-totals">
          <div className={styles.badgeRow}><Subtitle2>SQL conversion verdicts</Subtitle2></div>
          <div className={styles.badgeRow}>
            <Badge appearance="tint" color="success">auto-convertible: {count('auto-convertible')}</Badge>
            {conditional > 0 && <Badge appearance="tint" color="warning">of those, with conditions: {conditional}</Badge>}
            <Badge appearance="tint" color="warning">needs-review: {count('needs-review')}</Badge>
            <Badge appearance="tint" color="danger">cannot-match: {count('cannot-match')}</Badge>
          </div>
          <Caption1 className={styles.tileLabel}>
            These counts cover the {withSql.length} object{withSql.length === 1 ? '' : 's'} here with SQL to
            convert (views). Tables are not counted. Open a row to read its reasons. A condition is something to check before you rely on the converted SQL.
            {unreadViews > 0 && ` Loom could not read the definition of ${unreadViews} view${unreadViews === 1 ? '' : 's'}.`}
            {' '}Stored procedures and functions are not listed here. Paste them into the Translate tab.
          </Caption1>
        </div>
      )}

      <div className={styles.section}>
        <div className={styles.badgeRow}>
          <Subtitle2>Loom item types</Subtitle2>
          <Button appearance="primary" size="small" icon={<DatabaseArrowRight20Regular />} onClick={onCopyIn}
            className={styles.pushEnd}>Copy the data in →</Button>
        </div>
        {itemTypeEntries.length ? (
          <div className={styles.badgeRow}>
            {itemTypeEntries.map(([k, n]) => (
              <Badge key={k} appearance="tint" color={k === 'needs-review' ? 'warning' : 'brand'}>{k}: {n}</Badge>
            ))}
          </div>
        ) : <Body1>No objects were enumerated.</Body1>}
      </div>

      <div className={styles.section}>
        <div className={styles.badgeRow}><Subtitle2>Per-object mapping</Subtitle2></div>
        <div className={styles.scroll}>
          <Table aria-label="Per-object migration mapping" size="small">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Source object</TableHeaderCell>
                <TableHeaderCell>Source kind</TableHeaderCell>
                <TableHeaderCell>Loom item type</TableHeaderCell>
                <TableHeaderCell>Effort</TableHeaderCell>
                {verdicts && <TableHeaderCell>Verdict</TableHeaderCell>}
                <TableHeaderCell>Notes</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.objects.map((o: AssessedObject, i: number) => {
                const badge = verdictBadge(o);
                const expanded = open.has(i);
                return (
                  <Fragment key={`${fullName(o)}-${i}`}>
                    <TableRow>
                      <TableCell><span className={styles.mono}>{fullName(o)}</span></TableCell>
                      <TableCell>{o.rawType || o.sourceKind}</TableCell>
                      <TableCell>
                        <Badge appearance="tint" color={o.loomItemType === 'needs-review' ? 'warning' : 'brand'}>{o.loomItemType}</Badge>
                      </TableCell>
                      <TableCell><Badge appearance="tint" color={effortBadgeColor(o.effort)}>{o.effort}</Badge></TableCell>
                      {verdicts && (
                        <TableCell>
                          <div className={styles.verdictCell}>
                            <Badge appearance="tint" color={badge.color}>{badge.label}</Badge>
                            {o.sourceKind === 'sql-view' && !o.definitionRead && (
                              <Caption1 className={styles.reason}>Loom could not read the definition</Caption1>
                            )}
                            <Button
                              appearance="subtle" size="small"
                              icon={expanded ? <ChevronDown16Regular /> : <ChevronRight16Regular />}
                              aria-expanded={expanded}
                              aria-label={`${expanded ? 'Hide' : 'Show'} details for ${fullName(o)}`}
                              onClick={() => toggle(i)}
                            >
                              Details
                            </Button>
                          </div>
                        </TableCell>
                      )}
                      <TableCell><span className={styles.reason}>{o.reason}</span></TableCell>
                    </TableRow>
                    {verdicts && expanded && (
                      <TableRow>
                        <TableCell colSpan={columns}>
                          <VerdictDetails object={o} />
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </div>
    </>
  );
}

function VerdictDetails({ object: o }: { object: AssessedObject }) {
  const styles = useStyles();
  const cannot = [...new Map(o.cannotMatch.map((c) => [c.row, c])).values()];
  return (
    <div className={styles.details} role="region" aria-label={`Details for ${fullName(o)}`}>
      <Caption1><strong>Why</strong></Caption1>
      <ul className={styles.list}>
        {o.verdictReasons.map((r) => <li key={r}>{r}</li>)}
      </ul>
      {o.conditions?.length ? (
        <>
          <Caption1><strong>Conditions to check before you rely on the converted SQL</strong></Caption1>
          <ul className={styles.list}>
            {o.conditions.map((c) => <li key={c.code}>{c.message}</li>)}
          </ul>
        </>
      ) : null}
      {cannot.length ? (
        <>
          <Caption1><strong>What cannot be matched</strong></Caption1>
          <ul className={styles.list}>
            {cannot.map((c) => (
              <li key={c.row}>
                Section 6 row {c.row}: {c.title}. Closest: {c.closestEquivalent} {c.difference}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
