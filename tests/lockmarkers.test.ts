import { describe, expect, test } from 'bun:test';
import { BaseView, parseLockInfo } from '../src/lockmarkers';
import { Git } from '../src/git';
import { commit, designDoc, makeRepo, LOCK_ARCH, LOCK_SYSDESIGN, specDoc } from './helpers';

const enc = (s: string) => new TextEncoder().encode(s);

describe('lock markers', () => {
  test('parses type= marker and legacy design marker without type', () => {
    const a = parseLockInfo(enc('<!-- specs:locked:352bd13 2026-12-02 type=spec -->\n# Spec\n'), 'docs/spec.md');
    expect(a.locked).toBe(true);
    expect(a.namespace).toBe('specs');
    expect(a.markerSha).toBe('352bd13');
    expect(a.markerDate).toBe('2026-12-02');
    expect(a.type).toBe('spec');
    expect(a.markerLine).toBe(1);
    expect(a.supersededBy).toBeUndefined();
    const b = parseLockInfo(
      enc('<!-- design:locked:da7ba99 2026-12-10 -->\n# Design\n'),
      'docs/design-system.md',
    );
    expect(b.locked).toBe(true);
    expect(b.namespace).toBe('design');
    expect(b.type).toBeUndefined();
  });

  test('ignores markers inside fenced code blocks', () => {
    const src = [
      '# Spec',
      '',
      '```md',
      '<!-- specs:locked:abcdef1 2026-01-01 type=spec -->',
      '```',
      '',
      '<!-- specs:locked:9999999 2026-01-02 type=spec -->',
    ].join('\n');
    const info = parseLockInfo(enc(src), 'docs/spec.md');
    expect(info.locked).toBe(true);
    expect(info.markerSha).toBe('9999999');
    expect(info.markerLine).toBe(7);
  });

  test('parses Superseded by variants', () => {
    expect(
      parseLockInfo(enc('<!-- specs:locked:aaa 2026-01-01 type=spec -->\n**Superseded by:** `docs/new.md` (2026-02-01)\n'), 'a')
        .supersededBy,
    ).toBe('docs/new.md');
    expect(
      parseLockInfo(enc('<!-- specs:locked:aaa 2026-01-01 type=spec -->\nSuperseded by: docs/new.md.\n'), 'a')
        .supersededBy,
    ).toBe('docs/new.md');
    expect(
      parseLockInfo(enc('<!-- specs:locked:aaa 2026-01-01 type=spec -->\nSuperseded by: N/A\n'), 'a')
        .supersededBy,
    ).toBe('N/A');
    expect(
      parseLockInfo(enc('<!-- specs:locked:aaa 2026-01-01 type=spec -->\n- Superseded by: architecture\n'), 'a')
        .supersededBy,
    ).toBe('architecture');
  });
});

describe('document resolution and active specs', () => {
  test('active specs are locked type=spec without Superseded by', () => {
    const repo = makeRepo();
    commit(repo, 'c1', {
      'docs/spec.md': specDoc('### A-1: x\n'),
      'docs/old.md': specDoc('### A-2: x\n'),
      'docs/design.md': '<!-- design:locked:da7ba99 2026-12-10 -->\n# Design\n',
    });
    commit(repo, 'c2', {
      'docs/old.md':
        '<!-- specs:locked:abcdef2 2026-01-01 type=spec -->\n\n**Superseded by:** `docs/spec.md`\n\n# Old\n',
    });
    const git = new Git(repo);
    const head = git.resolveCommit('HEAD');
    const view = new BaseView(git, head);
    expect(view.activeSpecs().map((d) => d.path)).toEqual(['docs/spec.md']);
  });

  test('logical resolution: missing and ambiguous fail closed; explicit path follows superseded chain', () => {
    const repo = makeRepo();
    commit(repo, 'c1', {
      'docs/spec.md': specDoc(''),
      'docs/a.md': designDoc(LOCK_SYSDESIGN, '## Section\n\nv1'),
      'docs/b.md': designDoc(LOCK_ARCH, '## Other\n\nv2'),
      'docs/old.md':
        '<!-- specs:locked:aaa1111 2026-01-01 type=architecture -->\n\n**Superseded by:** docs/b.md\n\n# Old\n',
    });
    const git = new Git(repo);
    const view = new BaseView(git, git.resolveCommit('HEAD'));

    const stem = view.resolveDocument('system-design');
    expect(stem.ok).toBe(true);
    if (stem.ok) expect(stem.doc.path).toBe('docs/a.md');

    const arch = view.resolveDocument('architecture');
    expect(arch.ok).toBe(true);
    if (arch.ok) expect(arch.doc.path).toBe('docs/b.md');

    const vis = view.resolveDocument('visual-design');
    expect(vis).toEqual({
      ok: false,
      reason: 'pointed_document_not_found',
      detail: 'no_active_candidate:visual-design',
    });

    const viaOld = view.resolveDocument('docs/old.md');
    expect(viaOld.ok).toBe(true);
    if (viaOld.ok) expect(viaOld.doc.path).toBe('docs/b.md');

    const missing = view.resolveDocument('docs/nope.md');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('pointed_document_not_found');

    // Unlocked document is not resolvable by explicit path.
    commit(repo, 'c2', { 'docs/unlocked.md': '# Not locked\n' });
    const view2 = new BaseView(git, git.resolveCommit('HEAD'));
    const unlocked = view2.resolveDocument('docs/unlocked.md');
    expect(unlocked.ok).toBe(false);
    if (!unlocked.ok) expect(unlocked.detail).toBe('unlocked:docs/unlocked.md');
  });

  test('superseded chain: ambiguous, N/A, missing target and loop fail closed', () => {
    const repo = makeRepo();
    commit(repo, 'c1', {
      'docs/one.md': designDoc(LOCK_SYSDESIGN, '## A\n\n1'),
      'docs/two.md': '<!-- specs:locked:aaa2222 2026-01-01 type=system-design -->\n\n# Two\n',
      'docs/to-na.md': '<!-- specs:locked:aaa3333 2026-01-01 type=architecture -->\n\nSuperseded by: N/A\n\n# X\n',
      'docs/to-missing.md':
        '<!-- specs:locked:aaa4444 2026-01-01 type=architecture -->\n\nSuperseded by: docs/gone.md\n\n# X\n',
      'docs/loop-a.md':
        '<!-- specs:locked:aaa5555 2026-01-01 type=architecture -->\n\nSuperseded by: docs/loop-b.md\n\n# A\n',
      'docs/loop-b.md':
        '<!-- specs:locked:aaa6666 2026-01-01 type=architecture -->\n\nSuperseded by: docs/loop-a.md\n\n# B\n',
    });
    const git = new Git(repo);
    const view = new BaseView(git, git.resolveCommit('HEAD'));

    const amb = view.resolveDocument('system-design');
    expect(amb.ok).toBe(false);
    if (!amb.ok) {
      expect(amb.reason).toBe('pointed_document_ambiguous');
      expect(amb.detail).toBe('multiple_active_candidates:system-design');
    }
    // Ambiguous logical name still resolves by explicit path.
    expect(view.resolveDocument('docs/one.md').ok).toBe(true);

    for (const [path, detail] of [
      ['docs/to-na.md', 'superseded_na'],
      ['docs/to-missing.md', 'superseded_target_missing_or_unlocked:docs/gone.md'],
      ['docs/loop-a.md', 'superseded_loop'],
    ] as const) {
      const res = view.resolveDocument(path);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('pointed_document_not_found');
        expect(res.detail).toBe(detail);
      }
    }
  });
});
