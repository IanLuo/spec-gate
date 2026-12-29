import { Parser } from 'commonmark';
import { slug as githubSlug } from 'github-slugger';
import { sha256Hex } from './hash';

export interface LineSpan {
  start: number; // byte offset of line start
  end: number; // byte offset of line end, excluding '\n'
}

export function lineSpans(bytes: Uint8Array): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  if (start < bytes.length) spans.push({ start, end: bytes.length });
  return spans;
}

function lineText(bytes: Uint8Array, span: LineSpan): string {
  return new TextDecoder().decode(bytes.subarray(span.start, span.end)).replace(/\r$/, '');
}

export type FrontMatterResult =
  | { ok: true; modified: Uint8Array; hasFrontMatter: boolean }
  | { ok: false; reason: 'unclosed_front_matter' };

/**
 * Blank YAML front matter at the top of a document while keeping byte
 * offsets identical. Front matter starts with `---` on line 1 or right after
 * leading single-line HTML comments (such as a lock marker) and optional
 * blank lines, and closes with `---` or `...`. An unclosed front matter
 * fails closed.
 */
export function blankFrontMatter(bytes: Uint8Array): FrontMatterResult {
  const spans = lineSpans(bytes);
  let i = 0;
  for (; i < spans.length; i++) {
    const t = lineText(bytes, spans[i]).trim();
    if (t === '') continue;
    if (t.startsWith('<!--') && t.endsWith('-->')) continue;
    break;
  }
  if (i >= spans.length) return { ok: true, modified: bytes, hasFrontMatter: false };
  if (lineText(bytes, spans[i]).trim() !== '---') {
    return { ok: true, modified: bytes, hasFrontMatter: false };
  }
  let close = -1;
  for (let j = i + 1; j < spans.length; j++) {
    const t = lineText(bytes, spans[j]).trim();
    if (t === '---' || t === '...') {
      close = j;
      break;
    }
  }
  if (close === -1) return { ok: false, reason: 'unclosed_front_matter' };
  const modified = bytes.slice();
  for (let k = i; k <= close; k++) {
    for (let b = spans[k].start; b < spans[k].end; b++) {
      if (modified[b] !== 0x0a) modified[b] = 0x20;
    }
  }
  return { ok: true, modified, hasFrontMatter: true };
}

/** Rendered heading text: strip inline markdown, join soft/hard breaks with a space. */
function inlineText(node: any): string {
  let out = '';
  let child = node.firstChild;
  while (child) {
    switch (child.type) {
      case 'text':
      case 'code':
        out += child.literal ?? '';
        break;
      case 'softbreak':
      case 'linebreak':
        out += ' ';
        break;
      case 'html_inline':
        break;
      default:
        out += inlineText(child);
        break;
    }
    child = child.next;
  }
  return out;
}

export interface SectionHeading {
  level: number;
  text: string;
  slug: string;
  startLine: number; // 1-based
  startByte: number;
  endByte: number;
  sha256: string;
}

export interface ParsedSections {
  ok: true;
  headings: SectionHeading[];
  bytes: Uint8Array;
}

export interface SectionsError {
  ok: false;
  reason: 'unclosed_front_matter';
}

const parser = new Parser();

export function extractSections(bytes: Uint8Array): ParsedSections | SectionsError {
  const fm = blankFrontMatter(bytes);
  if (!fm.ok) return fm;
  const source = new TextDecoder().decode(fm.modified);
  const doc = parser.parse(source) as any;

  const spans = lineSpans(bytes);
  const lineStart = (line: number): number => {
    const span = spans[line - 1];
    return span ? span.start : bytes.length;
  };

  const raw: Array<{ level: number; text: string; startLine: number; startByte: number }> = [];
  let node = doc.firstChild;
  while (node) {
    if (node.type === 'heading' && node.sourcepos) {
      const startLine = node.sourcepos[0][0] as number;
      const text = inlineText(node).trim();
      raw.push({
        level: node.level as number,
        text,
        startLine,
        startByte: lineStart(startLine),
      });
    }
    node = node.next;
  }

  const headings: SectionHeading[] = raw.map((h, idx) => {
    let endByte = bytes.length;
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j].level <= h.level) {
        endByte = raw[j].startByte;
        break;
      }
    }
    return {
      level: h.level,
      text: h.text,
      slug: githubSlug(h.text, false),
      startLine: h.startLine,
      startByte: h.startByte,
      endByte,
      sha256: sha256Hex(bytes.subarray(h.startByte, endByte)),
    };
  });

  return { ok: true, headings, bytes };
}

export type SectionLookup =
  | { ok: true; heading: SectionHeading }
  | { ok: false; detail: 'not_found' | 'duplicate_slug' | 'unclosed_front_matter' };

export function findSection(
  parsed: ParsedSections | SectionsError,
  slug: string,
): SectionLookup {
  if (!parsed.ok) return { ok: false, detail: 'unclosed_front_matter' };
  const matches = parsed.headings.filter((h) => h.slug === slug);
  if (matches.length === 0) return { ok: false, detail: 'not_found' };
  if (matches.length > 1) return { ok: false, detail: 'duplicate_slug' };
  return { ok: true, heading: matches[0] };
}
