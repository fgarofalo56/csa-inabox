/** The deployment's Airflow login goes to the deployment's own host, never to one named in an item. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { airflowAuthHeaders, assertAirflowTarget, resolveAirflowConn } from '../endpoint';

const prior = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, { LOOM_AIRFLOW_ENDPOINT: 'https://airflow.internal', LOOM_AIRFLOW_USERNAME: 'u', LOOM_AIRFLOW_PASSWORD: 'p', LOOM_AIRFLOW_BEARER: 'b' });
});
afterEach(() => { process.env = { ...prior }; });

describe('Airflow credentials', () => {
  it('go to the managed host', () => {
    expect(airflowAuthHeaders(resolveAirflowConn({})!).authorization).toMatch(/^Basic /);
  });
  it('do not go to a host an item names, even with the same address', () => {
    for (const webserverUrl of ['https://evil.example', 'https://airflow.internal']) {
      const h = airflowAuthHeaders(resolveAirflowConn({ webserverUrl })!);
      expect(h.accept).toBe('application/json');
      expect(h.authorization).toBeUndefined();
    }
  });
  it('an item cannot aim the server at the private network', async () => {
    await expect(assertAirflowTarget({ webserverUrl: 'https://10.0.0.4', managed: false })).rejects.toThrow();
    await expect(assertAirflowTarget({ webserverUrl: 'https://airflow.internal', managed: true })).resolves.toBeUndefined();
  });
});
