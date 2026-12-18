export interface ApifyIngestResult {
  investigationId: string;
  rawPayloadHash: string;
  tweetsProcessed: number;
  uniqueAccounts: number;
  artifactsCreated: number;
  seedsRegistered: number;
  jobId?: string;
  replayed?: boolean;
  /** True when an IngestWorkflow instance runs the job (202); the response then holds counts of the upload only. */
  delegatedToWorkflow?: boolean;
  extractorsRan: boolean;
  accountExtractorRuns?: unknown[];
  eventExtractorRuns?: unknown[];
  pairExtractorRuns?: unknown[];
  engagementPairExtractorRuns?: unknown[];
  pairExtractorsSkipped?: boolean;
  pairExtractorsSkippedReason?: string;
}
