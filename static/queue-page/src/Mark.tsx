/** Drawn status marks for checklists and the seeding plate: one 2 px stroke, sized to the text line, no font glyphs. */
export type MarkKind = 'ok' | 'bad' | 'now' | 'wait';

const PATHS: Record<Exclude<MarkKind, 'wait'>, string> = {
  ok: 'M3.5 8.5l3 3 6-6.5',
  bad: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  now: 'M6.5 4l4 4-4 4',
};

export function Mark({ kind }: { kind: MarkKind }) {
  return (
    <svg className={`mark mark-${kind}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      {kind === 'wait' ? <circle cx="8" cy="8" r="1.75" fill="currentColor" /> : <path d={PATHS[kind]} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}
