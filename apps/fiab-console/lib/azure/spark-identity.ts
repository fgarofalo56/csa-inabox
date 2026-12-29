/**
 * The identity that starts Spark sessions and jobs.
 *
 * Code in a Spark session acts as the identity that submitted it: it can ask the session
 * for tokens and secrets. Users write that code, so it is never submitted as the Console
 * identity, which manages Azure resources and reads the Loom key vault.
 * uami-loom-spark (identity.bicep) holds data roles and the right to submit, no more.
 *
 * There is no fallback. Under a managed identity with LOOM_SPARK_UAMI_CLIENT_ID unset,
 * nothing is submitted. On a developer machine the developer's own login is used.
 */
import { DefaultAzureCredential, type AccessToken, type TokenCredential } from '@azure/identity';
import { AcaManagedIdentityCredential } from './aca-managed-identity';

export class SparkIdentityError extends Error {
  readonly status = 503;
  readonly code = 'spark_identity_not_configured';
  readonly hint = 'Deploy identity.bicep (uami-loom-spark); it sets LOOM_SPARK_UAMI_CLIENT_ID on the Console.';
  constructor(message: string) {
    super(message);
    this.name = 'SparkIdentityError';
  }
}

export const sparkCredential: TokenCredential = {
  async getToken(scopes): Promise<AccessToken | null> {
    const clientId = (process.env.LOOM_SPARK_UAMI_CLIENT_ID || '').trim();
    const managed = !!(process.env.IDENTITY_ENDPOINT || process.env.MSI_ENDPOINT);
    if (!managed) return new DefaultAzureCredential().getToken(scopes);
    const consoleId = (process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID || '').trim();
    if (!clientId || clientId.toLowerCase() === consoleId.toLowerCase()) {
      throw new SparkIdentityError(
        'Spark is not available: LOOM_SPARK_UAMI_CLIENT_ID must name an identity other than the Console identity, because users write the code that runs.',
      );
    }
    return new AcaManagedIdentityCredential({ clientId }).getToken(scopes);
  },
};
