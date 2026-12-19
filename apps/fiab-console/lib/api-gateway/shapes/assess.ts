/**
 * assessDeployment(): can this model deployment be published, and under which API shape?
 * Pure. Decides from the model family and the HOST of the endpoint (parsed, suffix-compared;
 * never a substring test on the URL). Design: Mosaic ADR 0012 (format-aware publishing), MIT.
 */
import type { ApiShape } from './types';

export type ModelFamily = 'openai' | 'anthropic' | 'foundry';
export type EndpointOrigin = 'openai' | 'cognitiveservices' | 'servicesAi' | 'unknown';

export interface AssessInput {
  /** Deployment name as shown in Foundry / the AI Services account. */
  deploymentName: string;
  /** Underlying model name, e.g. `gpt-4o`, `claude-sonnet-5-5`. */
  modelName: string;
  /** Model format from the deployment (`OpenAI`, `Anthropic`, `Meta`, ...), when known. */
  modelFormat?: string;
  /** Endpoint URL or bare host of the account the deployment lives on. */
  endpoint: string;
}

export type DeploymentAssessment =
  | { ok: true; shape: ApiShape; family: ModelFamily; origin: EndpointOrigin; cloud: 'AzureCloud' | 'AzureUSGovernment' }
  | { ok: false; reason: string; family?: ModelFamily; origin: EndpointOrigin };

const SUFFIXES: Array<{ suffix: string; origin: EndpointOrigin; cloud: 'AzureCloud' | 'AzureUSGovernment' }> = [
  { suffix: '.openai.azure.com', origin: 'openai', cloud: 'AzureCloud' },
  { suffix: '.cognitiveservices.azure.com', origin: 'cognitiveservices', cloud: 'AzureCloud' },
  { suffix: '.services.ai.azure.com', origin: 'servicesAi', cloud: 'AzureCloud' },
  { suffix: '.openai.azure.us', origin: 'openai', cloud: 'AzureUSGovernment' },
  { suffix: '.cognitiveservices.azure.us', origin: 'cognitiveservices', cloud: 'AzureUSGovernment' },
  { suffix: '.services.ai.azure.us', origin: 'servicesAi', cloud: 'AzureUSGovernment' },
];

function hostOf(endpoint: string): string | undefined {
  const raw = endpoint.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function classifyFamily(modelName: string, modelFormat?: string): ModelFamily {
  const fmt = (modelFormat ?? '').trim().toLowerCase();
  const name = modelName.trim().toLowerCase();
  if (fmt === 'anthropic' || name.startsWith('claude')) return 'anthropic';
  if (fmt === 'openai' || /^(gpt|o\d|text-embedding|dall-e|whisper|tts|sora|codex|chatgpt)/.test(name)) return 'openai';
  return 'foundry';
}

export function assessDeployment(input: AssessInput): DeploymentAssessment {
  const host = hostOf(input.endpoint);
  const hit = host ? SUFFIXES.find((s) => host.endsWith(s.suffix) && host.length > s.suffix.length) : undefined;
  if (!hit) {
    return { ok: false, origin: 'unknown', reason: `The endpoint "${input.endpoint.trim().slice(0, 120)}" is not an Azure AI Services, Azure OpenAI or Foundry account host, so its API shape cannot be determined.` };
  }
  const family = classifyFamily(input.modelName, input.modelFormat);
  if (family === 'anthropic') {
    if (hit.cloud === 'AzureUSGovernment') {
      return { ok: false, family, origin: hit.origin, reason: 'Anthropic Claude models are not offered in Azure Government (measured 2026-10-29: none listed in usgovvirginia), so there is nothing to publish.' };
    }
    if (hit.origin !== 'servicesAi') {
      return { ok: false, family, origin: hit.origin, reason: `Claude deployment "${input.deploymentName}" needs a services.ai.azure.com origin; this account is served from ${hit.suffix}.` };
    }
    return { ok: true, shape: 'anthropicMessages', family, origin: hit.origin, cloud: hit.cloud };
  }
  if (family === 'openai') return { ok: true, shape: 'azureOpenAi', family, origin: hit.origin, cloud: hit.cloud };
  return { ok: true, shape: 'foundryModels', family, origin: hit.origin, cloud: hit.cloud };
}
