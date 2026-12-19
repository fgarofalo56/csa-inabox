import { describe, expect, it } from 'vitest';
import { SHAPES, SHAPE_NAMES, assessDeployment, modelAudience, shapeOf } from '../index';

describe('shapes', () => {
  it('keep the curated operation counts (7 / 3 / 2) with unique ids and template params that match the template', () => {
    expect(SHAPE_NAMES.map((n) => SHAPES[n].operations.length)).toEqual([7, 3, 2]);
    for (const n of SHAPE_NAMES) {
      const ids = SHAPES[n].operations.map((o) => o.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const o of SHAPES[n].operations) {
        expect(o.urlTemplate.startsWith('/')).toBe(true);
        expect(o.templateParameters).toEqual([...o.urlTemplate.matchAll(/\{([a-z-]+)\}/g)].map((m) => m[1]));
      }
    }
    expect(SHAPES.azureOpenAi.operations[0]).toMatchObject({ id: 'chat-completions', templateParameters: ['deployment-id'] });
    expect(SHAPES.anthropicMessages.keyHeader).toBe('x-api-key');
    expect(() => shapeOf('bedrock' as never)).toThrow(/Unknown API shape/);
  });

  it('model audience follows the cloud', () => {
    expect(modelAudience('AzureCloud')).toBe('https://cognitiveservices.azure.com/');
    expect(modelAudience('AzureUSGovernment')).toBe('https://cognitiveservices.azure.us/');
  });
});

describe('assessDeployment()', () => {
  const claude = { deploymentName: 'claude-sonnet', modelName: 'claude-sonnet-5-5', modelFormat: 'Anthropic' };

  it('refuses a claude deployment on a cognitiveservices origin with the services.ai.azure.com reason (breaks if assessed ok)', () => {
    const r = assessDeployment({ ...claude, endpoint: 'https://acct.cognitiveservices.azure.com/' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain('needs a services.ai.azure.com origin');
    expect(r.family).toBe('anthropic');
    expect(r.origin).toBe('cognitiveservices');
  });

  it('accepts the same claude deployment on a services.ai.azure.com origin as anthropicMessages', () => {
    expect(assessDeployment({ ...claude, endpoint: 'https://acct.services.ai.azure.com' })).toMatchObject({ ok: true, shape: 'anthropicMessages', origin: 'servicesAi', cloud: 'AzureCloud' });
  });

  it('gpt-4o on the same cognitiveservices account is azureOpenAi; a Llama model is foundryModels (breaks if all Foundry models map to one shape)', () => {
    expect(assessDeployment({ deploymentName: 'g', modelName: 'gpt-4o', endpoint: 'acct.cognitiveservices.azure.com' })).toMatchObject({ ok: true, shape: 'azureOpenAi' });
    expect(assessDeployment({ deploymentName: 'l', modelName: 'Llama-3.3-70B', modelFormat: 'Meta', endpoint: 'https://acct.services.ai.azure.com' })).toMatchObject({ ok: true, shape: 'foundryModels', family: 'foundry' });
  });

  it('claude is not publishable in Azure Government, whatever the origin (W0-7: none listed there)', () => {
    const r = assessDeployment({ ...claude, endpoint: 'https://acct.services.ai.azure.us' });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason).toContain('Azure Government');
    expect(assessDeployment({ deploymentName: 'g', modelName: 'gpt-4o', endpoint: 'https://acct.openai.azure.us' })).toMatchObject({ ok: true, cloud: 'AzureUSGovernment' });
  });

  it('judges the HOST, not a substring of the URL: a look-alike host or a path that mentions services.ai.azure.com is not trusted', () => {
    for (const endpoint of ['https://evil.example.test/services.ai.azure.com', 'https://acct.services.ai.azure.com.evil.test', 'https://services.ai.azure.com', '', 'not a url at all']) {
      const r = assessDeployment({ ...claude, endpoint });
      expect(r.ok, endpoint).toBe(false);
      expect(r.origin, endpoint).toBe('unknown');
    }
  });
});
