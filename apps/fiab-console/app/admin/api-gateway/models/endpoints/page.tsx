'use client';

/**
 * /admin/api-gateway/models/endpoints - registered Azure AI / Foundry / Azure OpenAI accounts and the
 * Access card: can each gateway's managed identity invoke the account's models (W2-3).
 */
import { AdminShell } from '@/lib/components/admin-shell';
import { EndpointsView } from './endpoints-view';

export default function ApiGatewayEndpointsPage() {
  return (
    <AdminShell
      sectionTitle="Model endpoints"
      learn={{
        title: 'Model endpoints',
        content: 'Register the Azure AI Foundry and Azure OpenAI accounts a gateway can front. Loom reads the account and its deployments, then checks whether the gateway identity holds a role that allows inference, from the role definition data actions.',
        tips: [
          'A project id maps to its account',
          'Readiness reads roles and network posture; it never grants anything',
          'Roles granted through group membership are not evaluated',
        ],
        learnMoreHref: 'https://learn.microsoft.com/azure/ai-services/openai/how-to/role-based-access-control',
      }}
    >
      <EndpointsView />
    </AdminShell>
  );
}
