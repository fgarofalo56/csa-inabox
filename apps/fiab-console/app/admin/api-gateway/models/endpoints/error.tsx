'use client';

import { RouteError, type RouteErrorProps } from '@/lib/components/route-error';

export default function ApiGatewayEndpointsError(props: RouteErrorProps) {
  return <RouteError {...props} section="Model endpoints" />;
}
