import { describe, expect, test } from 'bun:test';
import { Git } from '../src/git';
import { BaseView } from '../src/lockmarkers';
import { readManifest } from '../src/manifest';
import { commit, makeRepo } from './helpers';

const H = 'a'.repeat(64);

function viewWith(files: Record<string, string>): BaseView {
  const repo = makeRepo();
  const sha = commit(repo, 'c1', files);
  const git = new Git(repo);
  return new BaseView(git, sha);
}

describe('manifest (verifier.toml)', () => {
  test('missing file reports present=false', () => {
    expect(readManifest(viewWith({ 'README.md': '# x\n' }))).toEqual({ present: false });
  });

  test('TOML parse error and structural errors fail closed at exit-2 level', () => {
    const badToml = readManifest(viewWith({ 'verifier.toml': '[[check]\nclaim_id = "x"\n' }));
    expect(badToml).toMatchObject({
      present: true,
      parseError: { code: 'manifest_parse_error', line: 1 },
    });
    const extra = readManifest(viewWith({ 'verifier.toml': 'skip = true\n' }));
    expect(extra).toEqual({
      present: true,
      parseError: { code: 'manifest_invalid', message: 'unknown top-level key(s): skip', line: 1 },
    });
    const notArray = readManifest(
      viewWith({ 'verifier.toml': '[check]\nclaim_id = "SPEC-1"\n' }),
    );
    expect(notArray).toEqual({
      present: true,
      parseError: {
        code: 'manifest_invalid',
        message: '`check` must be an array of tables ([[check]])',
        line: 1,
      },
    });
  });

  test('valid entries parse, canonicalize enums and record header line numbers', () => {
    const toml = [
      '# comment',
      '[[check]]',
      'claim_id = "SPEC-1"',
      'scope = "unit"',
      'oracle = "assertion"',
      'command = "bun test"',
      'tier = "cheap"',
      'gate = "enforce"',
      'environment = "local"',
      '',
      '[[check]]',
      'claim_id = "SPEC-1"',
      'scope = "UI"',
      'oracle = "review"',
      'tier = "invariant"',
      'gate = "observe"',
      'command = "review checklist"',
      '',
    ].join('\n');
    const result = readManifest(viewWith({ 'verifier.toml': toml }));
    expect(result.present).toBe(true);
    if (!result.present || !('entries' in result)) throw new Error('expected entries');
    expect(result.entries).toEqual([
      {
        claim_id: 'SPEC-1',
        scope: 'unit',
        oracle: 'assertion',
        command: 'bun test',
        tier: 'cheap',
        gate: 'enforce',
        environment: 'local',
        visual_design: null,
        rendering_environment: null,
        contract_command: null,
        line: 2,
      },
      {
        claim_id: 'SPEC-1',
        scope: 'UI',
        oracle: 'review',
        command: 'review checklist',
        tier: 'invariant',
        gate: 'observe',
        environment: null,
        visual_design: null,
        rendering_environment: null,
        contract_command: null,
        line: 11,
      },
    ]);
    expect(result.invalidEntries).toEqual([]);
    expect(result.rawCount).toBe(2);
  });

  test('invalid entries are reported individually with line and partial keys', () => {
    const toml = [
      '[[check]]',
      'claim_id = "SPEC-1"',
      'scope = "unit"',
      'oracle = "assertion"',
      'tier = "cheap"',
      'gate = "enforce"',
      '',
      '[[check]]',
      'claim_id = "SPEC-1"',
      'scope = "unit"',
      'oracle = "assertion"',
      'command = "bun test"',
      'tier = "cheap"',
      'gate = "enforce"',
      '',
      '[[check]]',
      'claim_id = "SPEC-2"',
      'scope = "unit"',
      'oracle = "assertion"',
      'command = "bun test"',
      'environment = "local"',
      'tier = "cheap"',
      'gate = "maybe"',
      'skip = true',
      '',
    ].join('\n');
    const result = readManifest(viewWith({ 'verifier.toml': toml }));
    if (!result.present || !('entries' in result)) throw new Error('expected entries');
    expect(result.entries).toEqual([]);
    expect(result.invalidEntries).toEqual([
      {
        line: 1,
        claim_id: 'SPEC-1',
        scope: 'unit',
        message: 'runnable oracle requires command',
      },
      {
        line: 8,
        claim_id: 'SPEC-1',
        scope: 'unit',
        message: 'runnable oracle requires environment',
      },
      {
        line: 16,
        claim_id: 'SPEC-2',
        scope: 'unit',
        message: '(entry): Unrecognized key: "skip"',
      },
    ]);
    expect(result.rawCount).toBe(3);
  });
});
