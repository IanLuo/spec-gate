import { describe, expect, test } from 'bun:test';
import { parsePointsTo, parseSpecClaims, parseVerify } from '../src/claims';
import { parseRecheckRecords } from '../src/records';
import { LOCK_SPEC, claimBlock, recordLine, recordsSection, specDoc } from './helpers';

const enc = (s: string) => new TextEncoder().encode(s);
const H = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

function expectExact<T>(actual: T, expected: T) {
  expect(actual).toEqual(expected);
}

describe('Points to parsing', () => {
  test('none', () => {
    expectExact(parsePointsTo('none'), { ok: true, pointers: [], none: true });
  });

  test('single, list, logical name, explicit path', () => {
    const r = parsePointsTo(`system-design#section-one @ sha256:${H}; docs/a.md#sub-2 @ sha256:${H2}`);
    expect(r).toEqual({
      ok: true,
      none: false,
      pointers: [
        {
          document: 'system-design',
          section: 'section-one',
          sha256: H,
          raw: `system-design#section-one @ sha256:${H}`,
        },
        {
          document: 'docs/a.md',
          section: 'sub-2',
          sha256: H2,
          raw: `docs/a.md#sub-2 @ sha256:${H2}`,
        },
      ],
    });
  });

  test('malformed pointers fail closed', () => {
    expect(parsePointsTo('')).toEqual({ ok: false, detail: 'empty Points to' });
    expect(parsePointsTo('none; system-design#x @ sha256:' + H).ok).toBe(false);
    expect(parsePointsTo(`system-design#x @ sha256:${'a'.repeat(63)}`).ok).toBe(false);
    expect(parsePointsTo(`system-design#x @ sha256:${'A'.repeat(64)}`).ok).toBe(false);
    expect(parsePointsTo(`system-design#x sha256:${H}`).ok).toBe(false);
    expect(parsePointsTo(`system-design @ sha256:${H}`).ok).toBe(false);
    expect(parsePointsTo(`system-design#x @ sha256:${H};`).ok).toBe(false);
  });
});

describe('Verify parsing', () => {
  test('valid forms', () => {
    expect(parseVerify('unit | oracle: assertion | double allowed: n/a')).toEqual({
      ok: true,
      scopes: ['unit'],
      oracle: 'assertion',
      doubleAllowed: 'n/a',
    });
    expect(parseVerify('unit, E2E | oracle: metric')).toEqual({
      ok: true,
      scopes: ['unit', 'E2E'],
      oracle: 'metric',
      doubleAllowed: 'n/a',
    });
    expect(parseVerify('integration | oracle: differential | double allowed: yes')).toEqual({
      ok: true,
      scopes: ['integration'],
      oracle: 'differential',
      doubleAllowed: 'yes',
    });
    expect(parseVerify('integration, unit | oracle: assertion')).toEqual({
      ok: true,
      scopes: ['integration', 'unit'],
      oracle: 'assertion',
      doubleAllowed: 'no',
    });
    expect(parseVerify('UI | oracle: screenshot | double allowed: n/a')).toEqual({
      ok: true,
      scopes: ['UI'],
      oracle: 'screenshot',
      doubleAllowed: 'n/a',
    });
  });

  test('invalid forms fail closed', () => {
    expect(parseVerify('unit').ok).toBe(false);
    expect(parseVerify('unit | oracle: unknown').ok).toBe(false);
    expect(parseVerify('unit | oracle: assertion | double allowed: yes').ok).toBe(false);
    expect(parseVerify('integration | oracle: assertion | double allowed: n/a').ok).toBe(false);
    expect(parseVerify('integration | oracle: assertion | double allowed: maybe').ok).toBe(false);
    expect(parseVerify('unit, unit | oracle: assertion').ok).toBe(false);
    expect(parseVerify('desktop | oracle: assertion').ok).toBe(false);
    expect(parseVerify('unit | oracle: assertion | oracle: metric').ok).toBe(false);
    expect(parseVerify('unit | oracle: assertion | extra: x').ok).toBe(false);
  });
});

describe('claim parsing', () => {
  test('parses current claim with all fields and pointers', () => {
    const body = claimBlock('SPEC-1', {
      title: 'First claim',
      pointsTo: `system-design#section-one @ sha256:${H}; system-design#Two @ sha256:${H2}`,
      verify: 'unit, integration | oracle: assertion | double allowed: yes',
    });
    const parsed = parseSpecClaims(enc(specDoc(body)), 'docs/spec.md');
    expect(parsed.errors).toEqual([]);
    expect(parsed.claims).toHaveLength(1);
    const c = parsed.claims[0];
    expect(c).toMatchObject({
      spec: 'docs/spec.md',
      claim_id: 'SPEC-1',
      title: 'First claim',
      rule: 'rule text',
      pass: 'pass text',
      reject: 'reject text',
      scopes: ['unit', 'integration'],
      oracle: 'assertion',
      doubleAllowed: 'yes',
      pointsToNone: false,
      from: 'docs/spec.md',
      status: 'current',
      line: 5,
    });
    expect(c.pointers.map((p) => [p.document, p.section, p.sha256, p.line])).toEqual([
      ['system-design', 'section-one', H, 11],
      ['system-design', 'Two', H2, 11],
    ]);
  });

  test('superseded claims are omitted but recorded; open status is an error', () => {
    const body = [
      claimBlock('SPEC-1', {
        extraLines: ['- **Status**: superseded', '- **Replaced by**: SPEC-2'],
      }).replace('- **Status**: current', ''),
      '',
      claimBlock('SPEC-2', { status: 'open' }),
      '',
      claimBlock('SPEC-3', { status: 'superseded' }),
    ].join('\n');
    const parsed = parseSpecClaims(enc(specDoc(body)), 'docs/spec.md');
    expect(parsed.claims).toEqual([]);
    expect(parsed.supersededIds).toEqual(['SPEC-1']);
    expect(parsed.errors.map((e) => [e.claim_id, e.reason])).toEqual([
      ['SPEC-2', 'claim_status_open'],
      ['SPEC-3', 'claim_parse_error'], // superseded without Replaced by
    ]);

    const dupStatus = claimBlock('SPEC-4', {
      extraLines: ['- **Status**: superseded', '- **Replaced by**: SPEC-5'],
    });
    const parsedDup = parseSpecClaims(enc(specDoc(dupStatus)), 'docs/spec.md');
    expect(parsedDup.errors).toMatchObject([
      { claim_id: 'SPEC-4', reason: 'claim_parse_error', detail: 'duplicate field status' },
    ]);
  });

  test('missing fields, bad verify, pointer parse errors, duplicate ids and fences', () => {
    const noStatus = claimBlock('SPEC-1').replace('- **Status**: current', '');
    const badVerify = claimBlock('SPEC-2', { verify: 'unit | oracle: nope' });
    const badPointer = claimBlock('SPEC-3', { pointsTo: 'not-a-pointer' });
    const okClaim = claimBlock('SPEC-4');
    const dup = claimBlock('SPEC-4', { title: 'Duplicate' });
    const fenced = ['```md', '### SPEC-9: in fence', '```'].join('\n');
    const body = [noStatus, badVerify, badPointer, okClaim, dup, fenced].join('\n');
    const parsed = parseSpecClaims(enc(specDoc(body)), 'docs/spec.md');
    expect(parsed.claims.map((c) => c.claim_id)).toEqual(['SPEC-4']);
    expect(parsed.errors.map((e) => [e.claim_id, e.reason, e.detail])).toEqual([
      ['SPEC-1', 'claim_parse_error', 'missing Status'],
      ['SPEC-2', 'claim_parse_error', 'unknown oracle: nope'],
      ['SPEC-3', 'pointer_parse_error', 'malformed pointer: not-a-pointer'],
      ['SPEC-4', 'claim_parse_error', 'duplicate claim id SPEC-4'],
    ]);
  });

  test('reports exact pointer error line', () => {
    const doc = specDoc(['### SPEC-1: Bad pointer', '', '- **Rule**: r', '- **Pass**: p', '- **Reject**: q', '- **Verify**: unit | oracle: assertion', '- **Points to**: nope', '- **From**: x', '- **Status**: current'].join('\n'));
    const parsed = parseSpecClaims(enc(doc), 'docs/spec.md');
    expect(parsed.errors).toEqual([
      {
        spec: 'docs/spec.md',
        claim_id: 'SPEC-1',
        title: 'Bad pointer',
        line: 11,
        reason: 'pointer_parse_error',
        detail: 'malformed pointer: nope',
      },
    ]);
  });

  test('detects the Recheck and resolution records heading', () => {
    const doc = specDoc(claimBlock('SPEC-1') + '\n\n' + recordsSection([]));
    const parsed = parseSpecClaims(enc(doc), 'docs/spec.md');
    expect(parsed.hasRecordsSection).toBe(true);
    expect(parsed.claims).toHaveLength(1);
  });

  test('unclosed front matter is a claim parse error', () => {
    const parsed = parseSpecClaims(enc('---\ntitle: x\n\n' + claimBlock('SPEC-1')), 'docs/spec.md');
    expect(parsed.claims).toEqual([]);
    expect(parsed.errors).toMatchObject([
      { spec: 'docs/spec.md', line: 1, reason: 'claim_parse_error', detail: 'unclosed front matter' },
    ]);
  });
});

describe('recheck records parsing', () => {
  test('parses single-line and multi-line records with approval flags', () => {
    const doc = specDoc([
      claimBlock('SPEC-1'),
      '',
      recordsSection([
        recordLine({
          claim_id: 'SPEC-1',
          pointer_before: `system-design#A @ sha256:${H}`,
          pointer_after: 'system-design#A',
          new_sha256: H2,
        }),
        '',
        '- claim_id: SPEC-2',
        `  pointer_before: none`,
        '  pointer_after: system-design#B',
        `  new_sha256: sha256:${H2}`,
        '  meaning_unchanged: no',
        '  owner_approval: none',
      ]),
    ].join('\n'));
    const parsed = parseRecheckRecords(enc(doc), 'docs/spec.md');
    expect(parsed.present).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.records).toHaveLength(2);
    expect(parsed.records[0]).toMatchObject({
      claim_id: 'SPEC-1',
      pointer_before: `system-design#A @ sha256:${H}`,
      pointer_after: 'system-design#A',
      new_sha256: H2,
      meaning_unchanged: 'yes',
      approved: true,
      clearing: true,
    });
    expect(parsed.records[1]).toMatchObject({
      claim_id: 'SPEC-2',
      pointer_before: 'none',
      pointer_after: 'system-design#B',
      new_sha256: H2,
      meaning_unchanged: 'no',
      approved: false,
      clearing: false,
    });
  });

  test('not_found never clears and malformed records are reported', () => {
    const shaNf = 'not_found';
    const doc = specDoc([
      claimBlock('SPEC-1'),
      '',
      recordsSection([
        recordLine({
          claim_id: 'SPEC-1',
          pointer_before: `system-design#A @ sha256:${H}`,
          pointer_after: 'not_found',
          new_sha256: shaNf,
        }),
        '',
        `- claim_id: SPEC-1; pointer_before: none; pointer_after: docs/a.md#x; new_sha256: ${H}`,
        '',
        '- claim_id: SPEC-1; pointer_before: none; pointer_after: docs/a.md#x; new_sha256: zz; meaning_unchanged: yes; owner_approval: alice',
      ]),
    ].join('\n'));
    const parsed = parseRecheckRecords(enc(doc), 'docs/spec.md');
    expect(parsed.present).toBe(true);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0]).toMatchObject({ clearing: false });
    expect(parsed.records[0].pointer_after).toBe('not_found');
    expect(parsed.errors.map((e) => e.code)).toEqual(['record_parse_error', 'record_parse_error']);
    expect(parsed.errors[0].message).toContain('missing field(s)');
    expect(parsed.errors[1].message).toContain('new_sha256');
  });

  test('absent section reports present=false', () => {
    const parsed = parseRecheckRecords(enc(specDoc(claimBlock('SPEC-1'))), 'docs/spec.md');
    expect(parsed).toEqual({ present: false, records: [], errors: [] });
  });
});
