import { useCallback, useEffect, useState } from 'react';
import { call, type ApiResult, type PricingData } from './api';

export function usePricing() {
  const [res, setRes] = useState<ApiResult<PricingData> | null>(null);
  const reload = useCallback(() => { void call<PricingData>('').then(setRes); }, []);
  useEffect(() => { reload(); }, [reload]);
  return { res, reload };
}
