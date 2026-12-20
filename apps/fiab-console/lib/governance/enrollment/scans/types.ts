/**
 * W4 scan orchestration types (DESIGN s5.5). The `ScanPlane` is the narrow Purview scanning REST
 * surface the orchestrator needs; production uses `createRealScanPlane()` (scan-rest.ts), tests inject a fake.
 */
import type { GovernanceBinding } from '../types';

export type ScanFailureClass = 'transient' | 'config' | 'permission' | 'quota' | 'defect';

export interface ScanFailure {
  class: ScanFailureClass;
  /** Raw upstream message, kept verbatim for `defect` and for triage. */
  message: string;
  /** Concrete, TRUE remediation (deploy-integrity R7): names only what was established. */
  remediation: string;
  retryable: boolean;
  status?: number;
}

export type ScanSkipReason = 'paused' | 'not-desired' | 'not-scannable' | 'no-scopes' | 'daily-cap';

export type ScanLevel = 'Full' | 'Incremental';

export interface ScanSchedule {
  frequency: 'Week' | 'Day';
  interval: number;
  weekDays?: string[];
  hour: number;
  minute: number;
}

export interface SourceView { name: string; kind?: string; collection?: string }
export interface ScanView { kind?: string; rulesetName?: string; collection?: string; properties: Record<string, unknown> }
export interface TriggerView { frequency?: string; interval?: number; scanLevel?: string }
export interface RunView {
  status: string;
  errorMessage?: string;
  discovered?: number;
  classified?: number;
  failed?: number;
}

export interface ScanPlane {
  getSource(name: string): Promise<SourceView | null>;
  upsertSource(a: { name: string; kind: string; backingResourceId: string; collection: string }): Promise<void>;
  upsertScan(a: {
    sourceName: string; scanName: string; kind: string; rulesetName: string; collection: string;
    scope: Record<string, unknown>;
  }): Promise<void>;
  getScan(sourceName: string, scanName: string): Promise<ScanView | null>;
  upsertTrigger(a: { sourceName: string; scanName: string; schedule: ScanSchedule }): Promise<void>;
  getTrigger(sourceName: string, scanName: string): Promise<TriggerView | null>;
  startRun(a: { sourceName: string; scanName: string; level: ScanLevel }): Promise<{ runId: string }>;
  getRun(a: { sourceName: string; scanName: string; runId: string }): Promise<RunView | null>;
  deleteScan(sourceName: string, scanName: string): Promise<boolean>;
}

export type ScanResultStatus = 'succeeded' | 'completed-empty' | 'running' | 'failed' | 'skipped';

export interface ScanResult {
  scanName: string;
  status: ScanResultStatus;
  created: boolean;
  runId?: string;
  discoveredAssets?: number;
  classifiedAssets?: number;
  /** Always set when the asset count is absent: "not measured: <why>". */
  assetCountNote?: string;
  failure?: ScanFailure;
  skipReason?: ScanSkipReason;
  detail?: string;
}

export interface BindingScanOutcome {
  status: 'skipped' | 'done';
  reason?: ScanSkipReason;
  detail?: string;
  results: ScanResult[];
  /** The binding with scans/observed/drift/error updated. NOT persisted: the caller writes it. */
  binding: GovernanceBinding;
}
