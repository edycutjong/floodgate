/**
 * Deterministic gate (runs first, never overridden). Each candidate is refused by the FIRST failing rule, in order:
 * SERVICE → BEFORE_STORM → CLOSED → LINKED → OPTED_OUT → NOT_CUSTOMER. Nothing refused here can ever be folded:
 * the scorer, the optional LLM step and the Rovo agent can only remove members from the fold set, never add.
 */
import type { RefusalCode, Req } from './types';

export const GATE_ORDER: readonly RefusalCode[] = [
  'SERVICE',
  'BEFORE_STORM',
  'CLOSED',
  'LINKED',
  'OPTED_OUT',
  'NOT_CUSTOMER',
] as const;

export const OPT_OUT_LABEL = 'floodgate-skip';

export interface GateInput {
  /** Service set Σ: the storm's service plus any type the lead ticked. */
  sigma: ReadonlySet<string>;
  t0: number;
}

export function gateCheck(r: Req, g: GateInput): RefusalCode | null {
  if (!g.sigma.has(r.service)) return 'SERVICE';
  if (r.createdMs < g.t0) return 'BEFORE_STORM';
  if (r.statusCategory === 'done') return 'CLOSED';
  if (r.linked) return 'LINKED';
  if (r.labels.includes(OPT_OUT_LABEL)) return 'OPTED_OUT';
  if (!r.isCustomer) return 'NOT_CUSTOMER';
  return null;
}

export interface ChipContext {
  serviceName: (id: string) => string;
  formatTime: (ms: number) => string;
}

export function gateChip(code: RefusalCode, r: Req, ctx: ChipContext, t0: number): string {
  switch (code) {
    case 'SERVICE':
      return `Filed under ${ctx.serviceName(r.service)}, not this storm's request type`;
    case 'BEFORE_STORM':
      return `Opened before the storm began (${ctx.formatTime(t0)})`;
    case 'CLOSED':
      return 'Already resolved';
    case 'LINKED':
      return r.linkedTo ? `Already linked to ${r.linkedTo}` : 'Already linked';
    case 'OPTED_OUT':
      return 'Marked do-not-fold by an agent';
    case 'NOT_CUSTOMER':
      return "Internal request, not a customer's";
    default:
      return code;
  }
}
