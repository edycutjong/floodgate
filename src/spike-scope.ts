/**
 * Project scoping for the Diagnostics spike: the app only ever writes to a request in the queue page's own project,
 * and only reads that project's probe rows. Pure functions, unit-tested.
 */

const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

export function isRequestKey(k: unknown): k is string {
  return typeof k === 'string' && KEY_RE.test(k);
}

/** Throws unless the request key is well-formed and Jira (asked as the viewer) puts the issue in this project. */
export function assertRequestInProject(requestKey: string, issueProjectId: string, project: { id: string; key: string }): void {
  if (!KEY_RE.test(requestKey)) throw new Error('requestKey must look like SUP-123');
  if (String(issueProjectId) !== String(project.id)) throw new Error(`${requestKey} is not in ${project.key}`);
}

/** Probe ids carry the project id (with a trailing dash, so project 10001 never matches 100011). */
export function spikeProbeId(projectId: string, suffix: string = String(Date.now())): string {
  return `spike-${projectId}-${suffix}`;
}

export function probeBelongsTo(probeId: string, projectId: string): boolean {
  return probeId.startsWith(spikeProbeId(projectId, '')) && probeId.length > spikeProbeId(projectId, '').length;
}

/** Where the created-issue trigger records its evidence for a spike parent, so the panel can read it back. */
export function triggerProbeId(projectId: string, issueKey: string): string {
  return spikeProbeId(projectId, `trigger-${issueKey}`);
}
