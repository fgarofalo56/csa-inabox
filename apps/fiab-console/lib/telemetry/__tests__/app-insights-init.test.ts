// @vitest-environment node
import { trace } from '@opentelemetry/api';
import { afterAll, expect, it, vi } from 'vitest';
import { configureTelemetry } from '../app-insights';

afterAll(async () => {
  const { shutdownAzureMonitor } = await import('@azure/monitor-opentelemetry');
  await shutdownAzureMonitor().catch(() => undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('starts the real Azure Monitor SDK with the Console resource attributes', async () => {
  // Breaking value: `resource: { attributes: {...} }`. The SDK throws "Cannot set property
  // attributes ... only a getter", configureTelemetry() warns, and no provider is registered.
  vi.stubEnv('LOOM_CONSOLE_TELEMETRY_ENABLED', 'true');
  vi.stubEnv('CSA_LOOM_BOUNDARY', 'GCC-High');
  vi.stubEnv(
    'APPLICATIONINSIGHTS_CONNECTION_STRING',
    'InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://127.0.0.1:1/',
  );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await configureTelemetry();
  expect(warn).not.toHaveBeenCalled();
  const provider = (trace.getTracerProvider() as any).getDelegate();
  expect((provider._resource ?? provider._config?.resource).attributes).toMatchObject({
    'service.name': 'loom-console',
    'deployment.environment': 'GCC-High',
    'csa-loom.app': 'fiab-console',
  });
});
