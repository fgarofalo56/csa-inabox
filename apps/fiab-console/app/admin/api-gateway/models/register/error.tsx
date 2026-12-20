'use client';

import { RouteError, type RouteErrorProps } from '@/lib/components/route-error';

export default function ApiGatewayRegisterError(props: RouteErrorProps) {
  return <RouteError {...props} section="Register a model endpoint" />;
}
