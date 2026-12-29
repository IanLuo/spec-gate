import { describe, expect, test } from 'bun:test';
import { blankFrontMatter, extractSections, findSection, lineSpans } from '../src/markdown';
import { sha256Hex } from '../src/hash';

const enc = (s: string) => new TextEncoder().encode(s);

describe('markdown section extraction', () => {
  test('ATX and setext headings, exact byte slice hash', () => {
    const src = [
      '# Title',
      '',
      'Intro.',
      '',
      '## Section One',
      '',
      'body one',
      '',
      '### Sub',
      '',
      'sub body',
      '',
      '## Section Two',
      '',
      'body two',
    ].join('\n');
    const bytes = enc(src);
    const parsed = extractSections(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headings.map((h) => [h.level, h.text, h.slug, h.startLine])).toEqual([
      [1, 'Title', 'title', 1],
      [2, 'Section One', 'section-one', 5],
      [3, 'Sub', 'sub', 9],
      [2, 'Section Two', 'section-two', 13],
    ]);
    const one = parsed.headings[1];
    const end = parsed.headings[3].startByte;
    expect(one.endByte).toBe(end);
    expect(one.sha256).toBe(sha256Hex(bytes.subarray(one.startByte, end)));
    // Subsection is part of Section One.
    expect(sha256Hex(bytes.subarray(one.startByte, end))).not.toBe(
      sha256Hex(bytes.subarray(one.startByte, parsed.headings[2].startByte)),
    );
    // Setext headings are H1/H2.
    const setext = extractSections(enc('Setext title\n============\n\nbody\n\nSub\n---\n\nx\n'));
    expect(setext.ok).toBe(true);
    if (setext.ok) {
      expect(setext.headings.map((h) => [h.level, h.slug])).toEqual([
        [1, 'setext-title'],
        [2, 'sub'],
      ]);
    }
  });

  test('headings inside fences, block quotes, lists and indented code are ignored', () => {
    const src = [
      '## Real',
      '',
      '```md',
      '# Fake in fence',
      '```',
      '',
      '~~~',
      '## Fake in tilde fence',
      '~~~',
      '',
      '> # Fake in quote',
      '',
      '- # Fake in list',
      '',
      '    # Fake indented',
      '',
      '#config and #hashtag are not headings',
      '',
      '## Real Two',
    ].join('\n');
    const parsed = extractSections(enc(src));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headings.map((h) => h.text)).toEqual(['Real', 'Real Two']);
    // Fenced heading text stays in the Real section bytes.
    const real = findSection(parsed, 'real');
    expect(real.ok).toBe(true);
    if (real.ok) {
      const slice = new TextDecoder().decode(
        enc(src).subarray(real.heading.startByte, real.heading.endByte),
      );
      expect(slice).toContain('# Fake in fence');
      expect(slice).not.toContain('## Real Two');
    }
  });

  test('slug derivation strips markup and is stateless', () => {
    const src = [
      '# `code` and *em* heading!',
      '',
      '## A [link](https://example.com) here',
      '',
      '## Same',
      '',
      '## Same',
    ].join('\n');
    const parsed = extractSections(enc(src));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headings.map((h) => h.slug)).toEqual([
      'code-and-em-heading',
      'a-link-here',
      'same',
      'same',
    ]);
    // Duplicate slug is not silently resolved.
    expect(findSection(parsed, 'same')).toEqual({ ok: false, detail: 'duplicate_slug' });
    // Stateless slug does not add a -1 suffix.
    const two = extractSections(enc('## X\n\na\n\n## X\n'));
    expect(two.ok).toBe(true);
    if (two.ok) expect(two.headings.map((h) => h.slug)).toEqual(['x', 'x']);
  });

  test('hash is over exact bytes: CRLF and trailing spaces change the hash', () => {
    const lf = enc('## Sec\n\nhello\n');
    const crlf = enc('## Sec\r\n\r\nhello\r\n');
    const spaces = enc('## Sec\n\nhello   \n');
    const a = extractSections(lf);
    const b = extractSections(crlf);
    const c = extractSections(spaces);
    expect(a.ok && b.ok && c.ok).toBe(true);
    if (!a.ok || !b.ok || !c.ok) return;
    expect(a.headings[0].sha256).toBe(sha256Hex(lf));
    expect(b.headings[0].sha256).toBe(sha256Hex(crlf));
    expect(a.headings[0].sha256).not.toBe(b.headings[0].sha256);
    expect(a.headings[0].sha256).not.toBe(c.headings[0].sha256);
    expect(a.headings[0].sha256).not.toBe(c.headings[0].sha256);
    expect(a.headings[0].startByte).toBe(0);
    expect(b.headings[0].startByte).toBe(0);
    expect(b.headings[0].endByte).toBe(crlf.length);
  });

  test('front matter at line 1 and after lock marker is blanked without shifting offsets', () => {
    const fm = ['---', 'title: Spec', 'owner: x', '---', '', '# Heading', '', 'body'].join('\n');
    const parsed = extractSections(enc(fm));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headings.map((h) => [h.slug, h.startLine])).toEqual([['heading', 6]]);
    // dash separator `...` also closes front matter
    const dotted = ['---', 'a: 1', '...', '# H'].join('\n');
    const p2 = extractSections(enc(dotted));
    expect(p2.ok).toBe(true);
    if (p2.ok) expect(p2.headings[0].slug).toBe('h');

    const locked = [
      '<!-- specs:locked:abcdef1 2026-01-01 type=spec -->',
      '',
      '---',
      'title: X',
      '---',
      '',
      '# Spec',
      '',
      '## Part',
    ].join('\n');
    const bytes = enc(locked);
    const p3 = extractSections(bytes);
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    expect(p3.headings.map((h) => [h.slug, h.startLine])).toEqual([
      ['spec', 7],
      ['part', 9],
    ]);
    const part = p3.headings[1];
    expect(part.startByte).toBe(locked.indexOf('## Part'));
    expect(part.sha256).toBe(
      sha256Hex(bytes.subarray(part.startByte, bytes.length)),
    );
  });

  test('unclosed front matter fails closed', () => {
    const bad = ['---', 'title: nope', '', '# Heading'].join('\n');
    expect(extractSections(enc(bad))).toEqual({ ok: false, reason: 'unclosed_front_matter' });
    expect(blankFrontMatter(enc('---\na: 1\n'))).toEqual({
      ok: false,
      reason: 'unclosed_front_matter',
    });
    expect(findSection(extractSections(enc(bad)), 'heading')).toEqual({
      ok: false,
      detail: 'unclosed_front_matter',
    });
  });

  test('horizontal rule after paragraph is a setext heading, not front matter', () => {
    const src = 'Intro paragraph\n---\n\nbody\n';
    const parsed = extractSections(enc(src));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.headings.map((h) => [h.level, h.slug])).toEqual([[2, 'intro-paragraph']]);
    // A later `---` is never treated as front matter.
    const later = 'Intro\n\n---\n\ntitle: not front matter\n\n# H\n';
    const p2 = extractSections(enc(later));
    expect(p2.ok).toBe(true);
    if (p2.ok) expect(p2.headings.map((h) => h.slug)).toEqual(['h']);
  });

  test('lineSpans handles text without trailing newline', () => {
    expect(lineSpans(enc('a\nb'))).toEqual([
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ]);
    expect(lineSpans(enc('a\n'))).toEqual([{ start: 0, end: 1 }]);
  });
});
