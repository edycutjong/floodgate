/** Small builders for store rows, shared by the store, executor and flow tests. */
import type { Item, Job, Storm } from '../../src/store/types';

export function storm(over: Partial<Storm> = {}): Storm {
  return {
    stormId: 'st-1',
    projectId: '10000',
    serviceKey: 'login',
    t0Ms: 1_000_000,
    detectedMs: 1_100_000,
    subsidedMs: null,
    peakV: 20,
    threshold: 12,
    baseline: 0.5,
    activity: 'ACTIVE',
    phase: 'OPEN',
    activeKey: '10000:login',
    parentKey: null,
    fixNote: null,
    isDemo: false,
    writerJob: null,
    writerOwner: null,
    writerUntilMs: null,
    ...over,
  };
}

export function job(over: Partial<Job> = {}): Job {
  return {
    jobId: 'job-1',
    stormId: 'st-1',
    kind: 'FOLD',
    fingerprint: 'fp-1',
    status: 'PROPOSED',
    proposedBy: 'ui',
    approvedBy: null,
    approvedMs: null,
    replyCanonical: 'We are on it.',
    heartbeatMs: null,
    pausedBy: null,
    startedMs: null,
    finishedMs: null,
    nTotal: 0,
    nDone: 0,
    nSkipped: 0,
    nFailed: 0,
    resumeAtMs: null,
    previewId: null,
    cascadeGuard: null,
    ...over,
  };
}

export function item(issueKey: string, over: Partial<Item> = {}): Item {
  return {
    jobId: 'job-1',
    issueKey,
    orgIds: [],
    step: 'PENDING',
    postStatus: null,
    postUpdatedMs: null,
    skipReason: null,
    attempts: 0,
    lastError: null,
    commentId: null,
    unknownOp: null,
    unknownAtMs: null,
    updatedMs: 0,
    ...over,
  };
}
