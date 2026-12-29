import { describe, expect, test } from 'bun:test';
import { evaluatePointers } from '../src/pointers';
import {
  commit,
  claimBlock,
  designDoc,
  makeRepo,
  recordLine,
  recordsSection,
  sectionSha,
  specDoc,
  LOCK_SYSDESIGN,
  writeFiles,
} from './helpers';

const design = (version: string) => designDoc(LOCK_SYSDESIGN, `## Section\n\n${version}`);
const SHA1 = sectionSha(design('v1'), 'section');
const SHA2 = sectionSha(design('v2'), 'section');
const SHA3 = sectionSha(design('v3'), 'section');
const PTR1 = `system-design#section @ sha256:${SHA1}`;
const PTR2 = `system-design#section @ sha256:${SHA2}`;
const PTR3 = `system-design#section @ sha256:${SHA3}`;

function specWith(pointsTo: string, opts: { records?: string[] | null; extraClaims?: string; title?: string } = {}): string {
  const parts = [claimBlock('SPEC-1', { pointsTo, title: opts.title })];
  if (opts.extraClaims) parts.push(opts.extraClaims);
  if (opts.records !== null) parts.push(recordsSection(opts.records ?? []));
  return specDoc(parts.join('\n\n'));
}

function twoCommitRepo(pointsTo = PTR1, designVersion = 'v1') {
  const repo = makeRepo();
  commit(repo, 'design', { 'docs/system-design.md': design(designVersion) });
  const c2 = commit(repo, 'spec', { 'docs/spec.md': specWith(pointsTo) });
  return { repo, c2 };
}

describe('pointers: base checks', () => {
  test('clean report has exact JSON shape', () => {
    const repo = makeRepo();
    const c1 = commit(repo, 'design', { 'docs/system-design.md': design('v1') });
    const c2 = commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1) });
    const report = evaluatePointers(repo, c2);
    expect(c1).toMatch(/^[0-9a-f]{40}$/);
    expect(report).toEqual({
      schema: 'spec-gate/pointers/v1',
      base: c2,
      base_ref: c2,
      result: 'clean',
      errors: [],
      active_specs: ['docs/spec.md'],
      claims: [
        {
          spec: 'docs/spec.md',
          claim_id: 'SPEC-1',
          title: 'Claim title',
          status: 'current',
          line: 5,
          verdict: 'ok',
          reasons: [],
          pointers: [
            {
              document: 'system-design',
              section: 'section',
              recorded_sha256: SHA1,
              resolved_path: 'docs/system-design.md',
              current_sha256: SHA1,
              verdict: 'ok',
              reasons: [],
              detail: null,
              line: 11,
            },
          ],
          history_events: [],
        },
      ],
      unparsed: [],
      summary: { active_specs: 1, claims: 1, ok: 1, not_run: 0 },
    });
  });

  test('changed section hash makes pointer stale with detail', () => {
    const repo = makeRepo();
    commit(repo, 'base', {
      'docs/system-design.md': design('v1'),
      'docs/spec.md': specWith(PTR1),
    });
    commit(repo, 'change design', { 'docs/system-design.md': design('v2') });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('not_clean');
    expect(report.errors).toEqual([]);
    expect(report.claims[0].verdict).toBe('not_run');
    expect(report.claims[0].reasons).toEqual(['pointed_section_changed']);
    expect(report.claims[0].pointers[0]).toMatchObject({
      verdict: 'stale',
      reasons: ['pointed_section_changed'],
      recorded_sha256: SHA1,
      current_sha256: SHA2,
      detail: `recorded=${SHA1} current=${SHA2}`,
    });
    expect(report.summary).toEqual({ active_specs: 1, claims: 1, ok: 0, not_run: 1 });
  });

  test('missing section, missing document and ambiguous document fail closed', () => {
    const repo = makeRepo();
    commit(repo, 'c1', {
      'docs/system-design.md': design('v1'),
      'docs/spec.md': specDoc(
        [
          claimBlock('SPEC-1', { pointsTo: `system-design#gone @ sha256:${SHA1}` }),
          claimBlock('SPEC-2', { pointsTo: `architecture#a @ sha256:${SHA1}` }),
          claimBlock('SPEC-3', { pointsTo: `visual-design#v @ sha256:${SHA1}` }),
        ].join('\n\n'),
      ),
      'docs/arch-one.md': designDoc('<!-- specs:locked:aaa 2026-01-01 type=architecture -->', '## A'),
      'docs/arch-two.md': designDoc('<!-- specs:locked:bbb 2026-01-01 type=architecture -->', '## A'),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.claims.map((c) => [c.claim_id, c.reasons])).toEqual([
      ['SPEC-1', ['pointed_section_not_found']],
      ['SPEC-2', ['pointed_document_ambiguous']],
      ['SPEC-3', ['pointed_document_not_found']],
    ]);
    expect(report.claims[0].pointers[0]).toMatchObject({
      verdict: 'stale',
      resolved_path: 'docs/system-design.md',
      current_sha256: null,
      detail: 'not_found',
    });
    expect(report.claims[1].pointers[0]).toMatchObject({
      resolved_path: null,
      detail: 'multiple_active_candidates:architecture',
    });
    expect(report.claims[2].pointers[0]).toMatchObject({
      resolved_path: null,
      detail: 'no_active_candidate:visual-design',
    });
    expect(report.result).toBe('not_clean');
  });

  test('no active specs fails closed', () => {
    const repo = makeRepo();
    commit(repo, 'c1', { 'README.md': '# nothing locked\n' });
    expect(evaluatePointers(repo, 'HEAD')).toEqual({
      schema: 'spec-gate/pointers/v1',
      base: expect.any(String),
      base_ref: 'HEAD',
      result: 'not_clean',
      errors: [
        {
          code: 'no_active_specs',
          message: 'no active locked type=spec document on the base ref',
        },
      ],
      active_specs: [],
      claims: [],
      unparsed: [],
      summary: { active_specs: 0, claims: 0, ok: 0, not_run: 0 },
    });
  });

  test('locked spec without claim blocks fails closed', () => {
    const repo = makeRepo();
    commit(repo, 'c1', { 'docs/spec.md': specDoc('## In scope\n\nJust prose.\n') });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('not_clean');
    expect(report.errors).toMatchObject([{ code: 'no_claims_found' }]);
    expect(report.claims).toEqual([]);
  });

  test('multiple active specs are all graded', () => {
    const repo = makeRepo();
    commit(repo, 'c1', {
      'docs/system-design.md': design('v1'),
      'docs/a-spec.md': specDoc(claimBlock('A-1', { pointsTo: PTR1 })),
      'docs/b-spec.md': specDoc(claimBlock('B-1', { pointsTo: `system-design#missing @ sha256:${SHA1}` })),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.active_specs).toEqual(['docs/a-spec.md', 'docs/b-spec.md']);
    expect(report.claims.map((c) => [c.claim_id, c.verdict, c.reasons])).toEqual([
      ['A-1', 'ok', []],
      ['B-1', 'not_run', ['pointed_section_not_found']],
    ]);
    expect(report.summary).toEqual({ active_specs: 2, claims: 2, ok: 1, not_run: 1 });
  });

  test('invalid claims are unparsed with reason and line; pointers never skip them', () => {
    const repo = makeRepo();
    const body = [
      claimBlock('SPEC-1', { status: 'open' }),
      claimBlock('SPEC-2', { pointsTo: 'bad-pointer' }),
      claimBlock('SPEC-3'),
    ].join('\n\n');
    commit(repo, 'c1', { 'docs/spec.md': specDoc(body) });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('not_clean');
    expect(report.claims.map((c) => [c.claim_id, c.status, c.reasons])).toEqual([
      ['SPEC-1', 'invalid', ['claim_status_open']],
      ['SPEC-2', 'invalid', ['pointer_parse_error']],
      ['SPEC-3', 'current', []],
    ]);
    expect(report.unparsed).toMatchObject([
      { file: 'docs/spec.md', code: 'claim_status_open', line: 5 },
      { file: 'docs/spec.md', code: 'pointer_parse_error', line: 21 },
    ]);
  });

  test('inputs come from the base commit, never the worktree or later commits', () => {
    const repo = makeRepo();
    const c1 = commit(repo, 'good', {
      'docs/system-design.md': design('v1'),
      'docs/spec.md': specWith(PTR1),
    });
    // Dirty the working tree without committing.
    writeFiles(repo, { 'docs/system-design.md': design('v2') });
    expect(evaluatePointers(repo, c1).result).toBe('clean');
    // Commit the breaking change; asking for the old base still succeeds.
    const c2 = commit(repo, 'break', { 'docs/system-design.md': design('v2') });
    expect(evaluatePointers(repo, c1).result).toBe('clean');
    // Head commit with working tree reverted still grades the commit, not disk.
    writeFiles(repo, { 'docs/system-design.md': design('v1') });
    const atHead = evaluatePointers(repo, c2);
    expect(atHead.claims[0].reasons).toEqual(['pointed_section_changed']);
  });
});

describe('pointers: history walk and recheck records', () => {
  test('unrecorded pointer update fails with pointer_update_unrecorded', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec with records section', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'update design and pointer', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specWith(PTR2, { records: [] }),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.claims[0].pointers[0].verdict).toBe('ok');
    expect(report.claims[0].reasons).toEqual(['pointer_update_unrecorded']);
    expect(report.claims[0].history_events).toMatchObject([
      {
        kind: 'updated',
        pointer_before: PTR1,
        pointer_after: 'system-design#section',
        new_sha256: SHA2,
        cleared: false,
        reason: 'pointer_update_unrecorded',
      },
    ]);
    expect(report.result).toBe('not_clean');
  });

  test('clearing update record resolves the event', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'update', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specWith(PTR2, { records: [] }),
    });
    commit(repo, 'record', {
      'docs/spec.md': specWith(PTR2, {
        records: [
          recordLine({
            claim_id: 'SPEC-1',
            pointer_before: PTR1,
            pointer_after: 'system-design#section',
            new_sha256: SHA2,
          }),
        ],
      }),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('clean');
    expect(report.claims[0].verdict).toBe('ok');
    expect(report.claims[0].reasons).toEqual([]);
    expect(report.claims[0].history_events).toMatchObject([
      { kind: 'updated', pointer_before: PTR1, pointer_after: 'system-design#section', new_sha256: SHA2, cleared: true, reason: null },
    ]);
  });

  const updateVariants: Array<{
    name: string;
    record: Partial<Record<'new_sha256' | 'meaning_unchanged' | 'owner_approval', string>>;
    reason: string;
  }> = [
    {
      name: 'meaning_unchanged: no does not clear',
      record: { meaning_unchanged: 'no' },
      reason: 'record_meaning_changed',
    },
    {
      name: 'unapproved record does not clear',
      record: { owner_approval: 'none' },
      reason: 'record_not_approved',
    },
    {
      name: 'wrong new_sha256 does not clear',
      record: { new_sha256: SHA3 },
      reason: 'record_sha_mismatch',
    },
    {
      name: 'not_found never clears',
      record: { new_sha256: 'not_found' },
      reason: 'record_unresolved',
    },
  ];
  for (const variant of updateVariants) {
    test(variant.name, () => {
      const repo = makeRepo();
      commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
      commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
      commit(repo, 'update', {
        'docs/system-design.md': design('v2'),
        'docs/spec.md': specWith(PTR2, { records: [] }),
      });
      commit(repo, 'record', {
        'docs/spec.md': specWith(PTR2, {
          records: [
            recordLine({
              claim_id: 'SPEC-1',
              pointer_before: PTR1,
              pointer_after: variant.reason === 'record_unresolved' ? 'not_found' : 'system-design#section',
              new_sha256: variant.record.new_sha256 ?? SHA2,
              meaning_unchanged: variant.record.meaning_unchanged ?? 'yes',
              owner_approval: variant.record.owner_approval ?? 'alice',
            }),
          ],
        }),
      });
      const report = evaluatePointers(repo, 'HEAD');
      expect(report.result).toBe('not_clean');
      expect(report.claims[0].reasons).toEqual([variant.reason]);
      expect(report.claims[0].history_events).toMatchObject([
        { cleared: false, reason: variant.reason },
      ]);
    });
  }

  test('dropping an earlier clearing record fails again (records read from tip)', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'update', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specWith(PTR2, { records: [] }),
    });
    const rec = recordLine({
      claim_id: 'SPEC-1',
      pointer_before: PTR1,
      pointer_after: 'system-design#section',
      new_sha256: SHA2,
    });
    commit(repo, 'record', { 'docs/spec.md': specWith(PTR2, { records: [rec] }) });
    expect(evaluatePointers(repo, 'HEAD').result).toBe('clean');
    commit(repo, 'drop record', { 'docs/spec.md': specWith(PTR2, { records: [] }) });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.claims[0].reasons).toEqual(['pointer_update_unrecorded']);
  });

  test('unrecorded removal and clearing removal record', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'remove pointer', { 'docs/spec.md': specWith('none', { records: [] }) });
    const bad = evaluatePointers(repo, 'HEAD');
    expect(bad.claims[0].reasons).toEqual(['pointer_removal_unrecorded']);
    expect(bad.claims[0].history_events).toMatchObject([
      { kind: 'removed', pointer_before: PTR1, pointer_after: 'none', new_sha256: 'n/a', cleared: false, reason: 'pointer_removal_unrecorded' },
    ]);

    commit(repo, 'record removal', {
      'docs/spec.md': specWith('none', {
        records: [
          recordLine({
            claim_id: 'SPEC-1',
            pointer_before: PTR1,
            pointer_after: 'none',
            new_sha256: 'n/a',
          }),
        ],
      }),
    });
    const good = evaluatePointers(repo, 'HEAD');
    expect(good.result).toBe('clean');
    expect(good.claims[0].history_events).toMatchObject([
      { kind: 'removed', pointer_before: PTR1, pointer_after: 'none', new_sha256: 'n/a', cleared: true, reason: null },
    ]);
  });

  test('pending removal record (not_found) fails with record_unresolved', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'remove', { 'docs/spec.md': specWith('none', { records: [] }) });
    commit(repo, 'pending record', {
      'docs/spec.md': specWith('none', {
        records: [
          recordLine({
            claim_id: 'SPEC-1',
            pointer_before: PTR1,
            pointer_after: 'none',
            new_sha256: 'not_found',
          }),
        ],
      }),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.claims[0].reasons).toEqual(['record_unresolved']);
  });

  test('removal and replacement in one commit cleared by one record', () => {
    const repo = makeRepo();
    const arch = designDoc('<!-- specs:locked:aaa1111 2026-01-01 type=architecture -->', '## Other\n\nbody');
    const archSha = sectionSha(arch, 'other');
    const ptrB = `architecture#other @ sha256:${archSha}`;
    commit(repo, 'designs', { 'docs/system-design.md': design('v1'), 'docs/architecture.md': arch });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'replace pointer', { 'docs/spec.md': specWith(ptrB, { records: [] }) });
    const bad = evaluatePointers(repo, 'HEAD');
    expect(bad.claims[0].reasons).toEqual(['pointer_update_unrecorded', 'pointer_removal_unrecorded']);
    expect(bad.claims[0].history_events.map((e) => [e.kind, e.cleared])).toEqual([
      ['updated', false],
      ['removed', false],
    ]);
    commit(repo, 'record replacement', {
      'docs/spec.md': specWith(ptrB, {
        records: [
          recordLine({
            claim_id: 'SPEC-1',
            pointer_before: PTR1,
            pointer_after: 'architecture#other',
            new_sha256: archSha,
          }),
        ],
      }),
    });
    const good = evaluatePointers(repo, 'HEAD');
    expect(good.result).toBe('clean');
    expect(good.claims[0].history_events).toMatchObject([
      {
        kind: 'updated',
        pointer_before: PTR1,
        pointer_after: 'architecture#other',
        new_sha256: archSha,
        cleared: true,
        reason: null,
      },
    ]);
  });

  test('added pointer from none cleared by pointer_before none record', () => {
    const repo = makeRepo();
    commit(repo, 'design', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec none', { 'docs/spec.md': specWith('none', { records: [] }) });
    commit(repo, 'add pointer', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    expect(evaluatePointers(repo, 'HEAD').claims[0].reasons).toEqual(['pointer_update_unrecorded']);
    commit(repo, 'record add', {
      'docs/spec.md': specWith(PTR1, {
        records: [
          recordLine({
            claim_id: 'SPEC-1',
            pointer_before: 'none',
            pointer_after: 'system-design#section',
            new_sha256: SHA1,
          }),
        ],
      }),
    });
    const good = evaluatePointers(repo, 'HEAD');
    expect(good.result).toBe('clean');
    expect(good.claims[0].history_events).toMatchObject([
      { kind: 'updated', pointer_before: 'none', pointer_after: 'system-design#section', cleared: true },
    ]);
  });

  test('removed then re-added is two events, not a no-op', () => {
    const repo = makeRepo();
    commit(repo, 'design', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'remove', { 'docs/spec.md': specWith('none', { records: [] }) });
    commit(repo, 're-add', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.claims[0].reasons).toEqual([
      'pointer_removal_unrecorded',
      'pointer_update_unrecorded',
    ]);
    expect(report.claims[0].history_events).toMatchObject([
      { kind: 'removed', pointer_before: PTR1, cleared: false, reason: 'pointer_removal_unrecorded' },
      { kind: 'updated', pointer_before: 'none', pointer_after: 'system-design#section', new_sha256: SHA1, cleared: false, reason: 'pointer_update_unrecorded' },
    ]);
  });

  test('earlier records keep their own new_sha256 across successive refreshes', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'update v2', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specWith(PTR2, { records: [] }),
    });
    const r1 = recordLine({
      claim_id: 'SPEC-1',
      pointer_before: PTR1,
      pointer_after: 'system-design#section',
      new_sha256: SHA2,
    });
    commit(repo, 'record v2', { 'docs/spec.md': specWith(PTR2, { records: [r1] }) });
    commit(repo, 'update v3', {
      'docs/system-design.md': design('v3'),
      'docs/spec.md': specWith(PTR3, { records: [r1] }),
    });
    const r2 = recordLine({
      claim_id: 'SPEC-1',
      pointer_before: PTR2,
      pointer_after: 'system-design#section',
      new_sha256: SHA3,
    });
    commit(repo, 'record v3', { 'docs/spec.md': specWith(PTR3, { records: [r1, r2] }) });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('clean');
    expect(report.claims[0].history_events).toHaveLength(2);
    expect(report.claims[0].history_events.every((e) => e.cleared)).toBe(true);
  });

  test('history baseline starts at the first version with the records section', () => {
    const repo = makeRepo();
    commit(repo, 'design v1', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec no records', {
      'docs/spec.md': specDoc(claimBlock('SPEC-1', { pointsTo: PTR1 })),
    });
    commit(repo, 'update design and pointer', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specDoc(claimBlock('SPEC-1', { pointsTo: PTR2 })),
    });
    commit(repo, 'add records section', { 'docs/spec.md': specWith(PTR2, { records: [] }) });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('clean');
    expect(report.claims[0].history_events).toEqual([]);

    commit(repo, 'update after records section', {
      'docs/system-design.md': design('v3'),
      'docs/spec.md': specWith(PTR3, { records: [] }),
    });
    const after = evaluatePointers(repo, 'HEAD');
    expect(after.result).toBe('not_clean');
    expect(after.claims[0].reasons).toEqual(['pointer_update_unrecorded']);
  });

  test('malformed record for the claim fails with record_malformed and is unparsed', () => {
    const repo = makeRepo();
    commit(repo, 'design', { 'docs/system-design.md': design('v1') });
    commit(repo, 'spec', { 'docs/spec.md': specWith(PTR1, { records: [] }) });
    commit(repo, 'update', {
      'docs/system-design.md': design('v2'),
      'docs/spec.md': specWith(PTR2, { records: [] }),
    });
    commit(repo, 'bad record', {
      'docs/spec.md': specWith(PTR2, {
        records: ['- claim_id: SPEC-1; pointer_before: none; pointer_after: system-design#section; new_sha256: zz; meaning_unchanged: yes; owner_approval: alice'],
      }),
    });
    const report = evaluatePointers(repo, 'HEAD');
    expect(report.result).toBe('not_clean');
    expect(report.claims[0].reasons).toEqual(['record_malformed']);
    expect(report.unparsed).toMatchObject([
      { file: 'docs/spec.md', code: 'record_parse_error' },
    ]);
  });
});
