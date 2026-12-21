/** Pricing types (W4-4). Kept out of lib/api-gateway/types.ts, which W2a owns in this program. */
import type { ApiplaneAuditRecord, ApiplaneDoc } from '../types';
import type { GatewayCloud } from '../registry/types';

export type Billing = 'token' | 'ptu';

export interface PriceRow {
  id: string;
  cloud: GatewayCloud;
  /** Model name, or `*` for any model (provisioned throughput is priced per PTU hour). */
  model: string;
  deploymentType: string;
  billing: Billing;
  inputPer1M?: number;
  outputPer1M?: number | null;
  ptuPerHour?: number;
  /** YYYY-MM-DD */
  effectiveFrom: string;
  sourceId: string;
  meters?: string[];
  /** `seed` = the committed list; `admin` = a recorded priceVersion (wins over a seed row of equal specificity). */
  layer: 'seed' | 'admin';
  recordedBy?: string;
  recordedAt?: string;
}

export interface PriceSource { id: string; name: string; url: string; docs?: string; service?: string; readDate: string }

export interface PriceFile {
  schemaVersion: 1;
  currency: 'USD';
  readDate: string;
  referenceRegion?: string;
  sources: PriceSource[];
  prices: Array<Omit<PriceRow, 'layer'>>;
}

/** Recorded by an administrator; created once and never edited (a correction is a new version). */
export interface PriceVersionDoc extends ApiplaneDoc {
  docType: 'priceVersion';
  row: PriceRow;
  note?: string;
}

export interface CloudOverridesDoc extends ApiplaneDoc {
  docType: 'pricingClouds';
  /** lower-case host -> cloud */
  overrides: Record<string, GatewayCloud>;
}

export type PricingDoc = PriceVersionDoc | CloudOverridesDoc;

export interface PricingStore {
  list(tenantId: string, docType: PricingDoc['docType']): Promise<PricingDoc[]>;
  get(tenantId: string, id: string): Promise<PricingDoc | undefined>;
  /** Create-only: false when the id already exists (never overwrites). */
  create(doc: PricingDoc): Promise<boolean>;
  upsert(doc: PricingDoc): Promise<void>;
}

export interface PricingDeps {
  store: PricingStore;
  writeAudit: (rec: ApiplaneAuditRecord) => Promise<void>;
  now?: () => Date;
}
