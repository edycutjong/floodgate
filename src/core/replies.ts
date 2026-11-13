/**
 * Replies and the organization boundary (D5). A reply is chosen by the request's OWN organization only, and is checked
 * for foreign tokens before it is posted: no other request's key, no other reporter's name, no other organization's
 * name or id, and no internal parent key. A violation fails the item; it is never posted.
 */

/** Visible reference line; the executor's replay scan finds an earlier post of this job by it. */
export function refLine(jobId: string): string {
  // Cascade job ids are `cascade-<stormId>`: their first 8 characters are the same for every storm, so a close note
  // from an earlier storm would read as this close's own (skipped post, wrong reply scan). Use the storm id instead.
  const id = jobId.startsWith('cascade-') ? `close-${jobId.slice(8, 16)}` : jobId.slice(0, 8);
  return `Ref FG-${id}`;
}

export function withRef(body: string, jobId: string): string {
  return `${body.trimEnd()}\n\n${refLine(jobId)}`;
}

export function hasRef(text: string, jobId: string): boolean {
  return text.includes(refLine(jobId));
}

/**
 * The variant for exactly one organization; a request in zero or several organizations gets the canonical reply (a
 * variant written for one org must never reach a request that also belongs to another).
 */
export function variantFor(orgIds: readonly string[], variants: Readonly<Record<string, string>>): string | null {
  if (orgIds.length !== 1) return null;
  return variants[orgIds[0]!] ?? null;
}

export function chooseReply(orgIds: readonly string[], variants: Readonly<Record<string, string>>, canonical: string): string {
  return variantFor(orgIds, variants) ?? canonical;
}

export interface BoundaryParty {
  key: string;
  orgIds: readonly string[];
  orgNames?: readonly string[];
  reporterName?: string;
}

export interface BoundaryContext {
  self: BoundaryParty;
  /** The project's key prefix ("SUP"): ANY of its issue keys other than self's is refused, listed or not. */
  projectKey?: string;
  /** Every other request in the job (and the storm's snapshot). */
  others: readonly BoundaryParty[];
  /** Internal keys a customer must never see (the parent incident). */
  internalKeys?: readonly string[];
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact issue key, any case: SUP-12 (or sup-12) does not match inside SUP-123 or XSUP-12. */
function containsKey(text: string, key: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${escape(key)}(?![0-9])`, 'i').test(text);
}

function containsWord(text: string, word: string): boolean {
  const w = word.trim();
  if (w.length < 2) return false; // a one-letter name would match everywhere
  // Two letters ("AB", "Li") identify a customer too: matched as a whole word with its exact case, so the common
  // word "li" or "ab" in a sentence does not withhold a reply. Three or more: whole word, any case.
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(w)}(?![\\p{L}\\p{N}])`, w.length === 2 ? 'u' : 'iu').test(text);
}

/**
 * The visible reference line is ours, not a customer's request key: only the exact line `withRef` appends (last line,
 * `Ref FG-<8 hex>` or `Ref FG-close-<8 hex>`) is exempt. Anything else that merely looks like a ref ("Ref FG-SUP-999",
 * "Ref FG-Acme") is scanned like the rest of the reply.
 */
const REF_RE = /(?:^|\n)Ref FG-(?:close-)?[0-9a-f]{8}\s*$/;

/** Returns the foreign tokens found (empty = safe to post). */
export function foreignTokens(body: string, ctx: BoundaryContext): string[] {
  const found = new Set<string>();
  const ownOrgIds = new Set(ctx.self.orgIds);
  const ownOrgNames = new Set((ctx.self.orgNames ?? []).map((x) => x.toLowerCase()));
  const ownReporter = ctx.self.reporterName?.toLowerCase();
  body = body.replace(REF_RE, '');
  for (const k of ctx.internalKeys ?? []) if (containsKey(body, k)) found.add(k);
  if (ctx.projectKey) {
    // Generic replies name no request at all: any key of this project other than the request's own is refused.
    for (const m of body.matchAll(new RegExp(`(?<![A-Za-z0-9])${escape(ctx.projectKey)}-\\d+(?![0-9])`, 'gi')))
      if (m[0].toUpperCase() !== ctx.self.key.toUpperCase()) found.add(m[0].toUpperCase());
  }
  for (const o of ctx.others) {
    if (o.key !== ctx.self.key && containsKey(body, o.key)) found.add(o.key);
    if (o.reporterName && o.reporterName.toLowerCase() !== ownReporter && containsWord(body, o.reporterName)) found.add(o.reporterName);
    o.orgIds.forEach((id, i) => {
      if (ownOrgIds.has(id)) return;
      const name = o.orgNames?.[i];
      if (name && !ownOrgNames.has(name.toLowerCase()) && containsWord(body, name)) found.add(name);
      // The digits inside a request key (SUP-597) or an error code (AUTH-502) are not an org id: an uppercase KEY- /
      // CODE- prefix is excluded. Any other prefix still counts ("org-597", "organization 597").
      if (id.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])(?<![A-Z][A-Z0-9_]*-)${escape(id)}(?![\\p{L}\\p{N}])`, 'u').test(body)) found.add(id);
    });
  }
  return [...found];
}

export class BoundaryViolation extends Error {
  constructor(readonly tokens: string[]) {
    super(`Reply withheld: it names another customer's request or organization (${tokens.length} token(s))`);
  }
}

export function assertNoForeignTokens(body: string, ctx: BoundaryContext): void {
  const t = foreignTokens(body, ctx);
  if (t.length) throw new BoundaryViolation(t);
}
