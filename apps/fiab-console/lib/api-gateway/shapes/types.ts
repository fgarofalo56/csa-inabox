/** API Gateway Plane - curated model API shapes (W2-2, ADR-010: port as data, with attribution). */

export type ApiShape = 'azureOpenAi' | 'foundryModels' | 'anthropicMessages';

export interface ShapeOperation {
  /** APIM operation id (stable; part of the plan step name). */
  id: string;
  displayName: string;
  method: 'GET' | 'POST';
  /** Relative to the API path. */
  urlTemplate: string;
  description: string;
  /** Names of `{token}` parameters in urlTemplate. */
  templateParameters: string[];
}

export interface ShapeDef {
  shape: ApiShape;
  /** Bump when the operation set changes so plans show the diff. */
  version: string;
  /** APIM API path segment the shape is published under. */
  apiPath: string;
  /** Header the backend expects an API key in (key-authenticated backends only). */
  keyHeader: string;
  operations: ShapeOperation[];
}
