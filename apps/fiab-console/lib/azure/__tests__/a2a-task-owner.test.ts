/** A delegated task holds what the person asked and the answer. Its id alone does not open it. */
import { it, expect, vi } from 'vitest';

vi.mock('@/lib/azure/cosmos-client', () => ({
  a2aTasksContainer: async () => ({ item: () => ({ read: async () => ({ resource: { id: 't', actorOid: 'maker', task: { id: 't' } } }) }) }),
}));
import { loadA2aTask } from '../a2a-task-store';

it('is read by the person who delegated it, and by nobody else', async () => {
  expect(await loadA2aTask('t', 'tenant', 'maker')).toEqual({ id: 't' });
  expect(await loadA2aTask('t', 'tenant', 'other')).toBeNull();
  expect(await loadA2aTask('t', 'tenant', '')).toBeNull();
});
