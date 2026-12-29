/** A notebook run belongs to the user, or the notebook, that started it. */
import { describe, it, expect, beforeEach } from 'vitest';
import { ownSparkSessionName } from '@/lib/api/synapse-access';
import { mayUseNotebookSession, openRunId, recordSparkSession, savedSparkSession, signRunId } from '../run-ownership';

const user = (oid: string) => ({ claims: { oid, groups: [], roles: [] } }) as any;
const ana = user('ana');
const ben = user('ben');
const warm = { name: 'loom-warmpool-1' };
const saved = (id: number) => ({ pool: 'p', id, kind: 'pyspark' });
beforeEach(() => { process.env.SESSION_SECRET = 'unit-test-only'; });

describe('a session from the warm pool', () => {
  const state = () => recordSparkSession(ana, {}, saved(5), warm);
  it('opens for the user who leased it', () => expect(mayUseNotebookSession(ana, state(), 'p', 5, warm)).toBe(true));
  it('stays closed to a colleague who edits the same notebook', () => expect(mayUseNotebookSession(ben, state(), 'p', 5, warm)).toBe(false));
  it('stays closed when the state names it without a record', () => {
    expect(mayUseNotebookSession(ben, { sparkSession: saved(5) }, 'p', 5, warm)).toBe(false);
  });
  // BREAKS IF the number is not signed: one lease would open every session in the pool.
  it('does not open another session with a copied record', () => {
    const mark = state().sparkLeases!['p:5'];
    expect(mayUseNotebookSession(ana, { sparkLeases: { 'p:6': mark } }, 'p', 6, warm)).toBe(false);
  });
  it('does not open a later session that got the same number', () => {
    expect(mayUseNotebookSession(ana, state(), 'p', 5, { name: 'loom-warmpool-2' })).toBe(false);
  });
});

describe('a session Loom started for the user', () => {
  const livy = { name: `${ownSparkSessionName(ana)}nb-1` };
  it('needs no record', () => expect(mayUseNotebookSession(ana, {}, 'p', 7, livy)).toBe(true));
  it('stays closed to anyone else', () => expect(mayUseNotebookSession(ben, {}, 'p', 7, livy)).toBe(false));
});

it('two people on one notebook each keep their own session', () => {
  let state: any = {};
  state = { ...state, ...recordSparkSession(ana, state, saved(1)) };
  state = { ...state, ...recordSparkSession(ben, state, saved(2)) };
  expect(savedSparkSession(ana, state)?.id).toBe(1);
  expect(savedSparkSession(ben, state)?.id).toBe(2);
});

describe('Databricks and Azure ML run ids', () => {
  it('open only in the notebook that started the run', () => {
    const id = signRunId('nb1', 'databricks:7');
    expect(openRunId('nb1', id)).toBe('databricks:7');
    expect(openRunId('nb2', id)).toBeNull();
    // BREAKS IF the number is outside the signature.
    expect(openRunId('nb1', id.replace(':7', ':8'))).toBeNull();
    expect(openRunId('nb1', 'databricks:7')).toBeNull();
  });
});
