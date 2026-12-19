/**
 * Curated operation sets per model API shape.
 *
 * Design source: microsoft/mosaic-apim ADR 0010 / 0012 (MIT) - 7 / 3 / 2 operations. The Mosaic file
 * `integrations/apim/model_apis.py` (CURATED_SHAPE_VERSION "1.0") was not readable when this was
 * written (organisation SAML wall), so the operation sets below are re-derived from the public
 * Azure OpenAI data-plane, Azure AI Model Inference and Anthropic Messages references, keeping
 * Mosaic's counts. Attribution is to the design. Changes from Mosaic: none known; ids are Loom's.
 */
import type { ApiShape, ShapeDef, ShapeOperation } from './types';

export type { ApiShape, ShapeDef, ShapeOperation } from './types';
export { assessDeployment } from './assess';
export type { DeploymentAssessment, AssessInput } from './assess';

const op = (
  id: string, displayName: string, method: 'GET' | 'POST', urlTemplate: string, description: string,
): ShapeOperation => ({
  id, displayName, method, urlTemplate, description,
  templateParameters: [...urlTemplate.matchAll(/\{([a-z-]+)\}/g)].map((m) => m[1]),
});

export const SHAPES: Readonly<Record<ApiShape, ShapeDef>> = {
  azureOpenAi: {
    shape: 'azureOpenAi',
    version: '1.0',
    apiPath: 'openai',
    keyHeader: 'api-key',
    operations: [
      op('chat-completions', 'Chat completions', 'POST', '/deployments/{deployment-id}/chat/completions', 'Creates a chat completion.'),
      op('completions', 'Completions', 'POST', '/deployments/{deployment-id}/completions', 'Creates a text completion.'),
      op('embeddings', 'Embeddings', 'POST', '/deployments/{deployment-id}/embeddings', 'Creates embeddings for the input.'),
      op('images-generations', 'Image generations', 'POST', '/deployments/{deployment-id}/images/generations', 'Generates images from a prompt.'),
      op('audio-transcriptions', 'Audio transcriptions', 'POST', '/deployments/{deployment-id}/audio/transcriptions', 'Transcribes audio to text.'),
      op('audio-translations', 'Audio translations', 'POST', '/deployments/{deployment-id}/audio/translations', 'Translates audio to English text.'),
      op('responses', 'Responses', 'POST', '/responses', 'Creates a model response (Responses API).'),
    ],
  },
  foundryModels: {
    shape: 'foundryModels',
    version: '1.0',
    apiPath: 'models',
    keyHeader: 'api-key',
    operations: [
      op('chat-completions', 'Chat completions', 'POST', '/chat/completions', 'Creates a chat completion with a Foundry model.'),
      op('embeddings', 'Embeddings', 'POST', '/embeddings', 'Creates embeddings with a Foundry model.'),
      op('model-info', 'Model info', 'GET', '/info', 'Returns the model name, type and provider.'),
    ],
  },
  anthropicMessages: {
    shape: 'anthropicMessages',
    version: '1.0',
    apiPath: 'anthropic',
    keyHeader: 'x-api-key',
    operations: [
      op('messages', 'Messages', 'POST', '/v1/messages', 'Creates a message (Anthropic Messages API).'),
      op('count-tokens', 'Count tokens', 'POST', '/v1/messages/count_tokens', 'Counts the tokens of a message request.'),
    ],
  },
};

export const SHAPE_NAMES = Object.keys(SHAPES) as ApiShape[];

export function shapeOf(shape: ApiShape): ShapeDef {
  const s = SHAPES[shape];
  if (!s) throw new Error(`Unknown API shape "${String(shape)}"`);
  return s;
}

/** Managed-identity token audience for model backends, per cloud (authentication-managed-identity `resource`). */
export function modelAudience(cloud: 'AzureCloud' | 'AzureUSGovernment' | 'AzureDOD'): string {
  return cloud === 'AzureCloud' ? 'https://cognitiveservices.azure.com/' : 'https://cognitiveservices.azure.us/';
}
