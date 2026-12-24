/**
 * The Databricks navigator names the open item in its own requests, so an editor
 * of that item can create objects from it. `fetch` is the only stub, so the
 * header is the one the navigator sends.
 * Breaking input: a plain `fetch` in the navigator.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DatabricksWorkspaceTree } from '../databricks-workspace-tree';

const sent: { path: string; method: string; item: string | null }[] = [];
const changes = () => sent.filter((c) => c.method !== 'GET');

beforeEach(() => {
  sent.length = 0;
  window.history.replaceState({}, '', '/items/databricks-notebook/nb1');
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url), 'https://loom.test').pathname;
    sent.push({ path, method: init?.method ?? 'GET', item: new Headers(init?.headers).get('x-loom-item') });
    const jobs = path === '/api/databricks/jobs' ? { jobs: [{ job_id: 5, name: 'Nightly' }] } : {};
    return Response.json({ ok: true, ...jobs });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

const show = async () => {
  render(<FluentProvider theme={webLightTheme}><DatabricksWorkspaceTree /></FluentProvider>);
  await screen.findByText('Nightly');
};

it.each([
  ['Notebook', '/api/databricks/notebooks'],
  ['DLT pipeline', '/api/databricks/pipelines'],
  ['MLflow experiment', '/api/databricks/mlflow/experiments'],
  ['Registered model', '/api/databricks/mlflow/models'],
])('a new %s is created from the open item', async (label, path) => {
  await show();
  fireEvent.click(screen.getByRole('button', { name: 'Add new' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: 'n1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(changes()).toEqual([{ path, method: 'POST', item: 'databricks-notebook/nb1' }]));
});

it('running and deleting a job, and the lists, name the open item too', async () => {
  await show();
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name, hidden: true }));
  click('Run Nightly');
  await waitFor(() => expect(changes().map((c) => c.method)).toEqual(['POST']));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete Nightly', hidden: true })).toHaveProperty('disabled', false));
  click('Delete Nightly');
  await waitFor(() => expect(changes().map((c) => c.method)).toEqual(['POST', 'DELETE']));
  expect(new Set(sent.map((c) => c.item))).toEqual(new Set(['databricks-notebook/nb1']));
});
