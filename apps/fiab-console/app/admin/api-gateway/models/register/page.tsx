'use client';

/**
 * /admin/api-gateway/models/register - add a model endpoint: by resource id (identity) or by URL with an API key (W2-4).
 */
import { AdminShell } from '@/lib/components/admin-shell';
import { RegisterView } from './register-view';

export default function ApiGatewayRegisterPage() {
  return (
    <AdminShell
      sectionTitle="Register a model endpoint"
      learn={{
        title: 'Register a model endpoint',
        content: 'Add an Azure AI Foundry or Azure OpenAI endpoint a gateway can front. Use the resource id when the gateway can call it with its managed identity. Use a URL and API key when the endpoint only accepts keys: Loom writes the key once to the environment Key Vault and keeps only a reference.',
        tips: [
          'Only *.openai.azure.com, *.cognitiveservices.azure.com and *.services.ai.azure.com hosts are accepted',
          'The key is never shown, logged or read back; Replace API key writes a new version of the same secret',
          'The gateway identity needs Key Vault Secrets User on the vault; the Access check shows the exact command when it does not',
        ],
        learnMoreHref: 'https://learn.microsoft.com/azure/api-management/api-management-howto-properties',
      }}
    >
      <RegisterView />
    </AdminShell>
  );
}
