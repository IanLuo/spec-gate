import { extractSections } from './markdown';
import { RECORDS_SECTION_SLUG as SLUG } from './claims';

export interface RecheckRecord {
  claim_id: string;
  pointer_before: string;
  pointer_after: string;
  new_sha256: string;
  meaning_unchanged: 'yes' | 'no';
  owner_approval: string;
  approved: boolean;
  clearing: boolean;
  line: number;
}

export interface RecordParseError {
  file: string;
  line: number;
  code: 'record_parse_error';
  message: string;
  claim_id?: string;
}

export interface ParsedRecords {
  present: boolean;
  records: RecheckRecord[];
  errors: RecordParseError[];
}

const KEYS = [
  'claim_id',
  'pointer_before',
  'pointer_after',
  'new_sha256',
  'meaning_unchanged',
  'owner_approval',
] as const;
type Key = (typeof KEYS)[number];

const KEY_RE = new RegExp(`^(?:\\*\\*)?(${KEYS.join('|')})(?:\\*\\*)?\\s*:\\s*(.*)$`);
const SEGMENT_SPLIT_RE = new RegExp(
  `;\\s*(?=(?:${KEYS.join('|')})\\s*:)`,
);

function cleanValue(raw: string): string {
  let v = raw.trim();
  if (v.startsWith('`') && v.endsWith('`') && v.length >= 2) v = v.slice(1, -1).trim();
  return v;
}

export function canonicalRecordPointer(raw: string): string {
  const v = cleanValue(raw);
  if (/^none$/i.test(v)) return 'none';
  if (/^not_found$/i.test(v)) return 'not_found';
  const m = v.match(/^([^\s#]+)#(\S+?)\s*@\s*sha256:([0-9a-f]{64})$/);
  if (m) return `${m[1]}#${m[2]} @ sha256:${m[3]}`;
  return v;
}

function canonicalDocSection(raw: string): string {
  const v = cleanValue(raw);
  if (/^none$/i.test(v)) return 'none';
  if (/^not_found$/i.test(v)) return 'not_found';
  return v;
}

function canonicalSha(raw: string): string {
  let v = cleanValue(raw).toLowerCase();
  if (v.startsWith('sha256:')) v = v.slice('sha256:'.length).trim();
  return v;
}

export function parseRecheckRecords(bytes: Uint8Array, file: string): ParsedRecords {
  const out: ParsedRecords = { present: false, records: [], errors: [] };
  const sections = extractSections(bytes);
  if (!sections.ok) return out;
  const heading = sections.headings.find((h) => h.slug === SLUG);
  if (!heading) return out;
  out.present = true;

  const slice = new TextDecoder().decode(bytes.subarray(heading.startByte, heading.endByte));
  const lines = slice.split(/\r?\n/);

  type RawRecord = { line: number; fields: Partial<Record<Key, string>> };
  let current: RawRecord | null = null;

  const flush = () => {
    if (!current) return;
    const rec = current;
    current = null;
    const missing = KEYS.filter((k) => !rec.fields[k] || rec.fields[k]!.trim() === '');
    if (missing.length > 0) {
      out.errors.push({
        file,
        line: rec.line,
        code: 'record_parse_error',
        message: `record missing field(s): ${missing.join(', ')}`,
        claim_id: rec.fields.claim_id?.trim() || undefined,
      });
      return;
    }
    const meaning = cleanValue(rec.fields.meaning_unchanged!).toLowerCase();
    if (meaning !== 'yes' && meaning !== 'no') {
      out.errors.push({
        file,
        line: rec.line,
        code: 'record_parse_error',
        message: `meaning_unchanged must be yes or no, got: ${meaning}`,
        claim_id: rec.fields.claim_id!.trim(),
      });
      return;
    }
    const sha = canonicalSha(rec.fields.new_sha256!);
    const after = canonicalDocSection(rec.fields.pointer_after!);
    const before = canonicalRecordPointer(rec.fields.pointer_before!);
    if (sha !== 'n/a' && sha !== 'not_found' && !/^[0-9a-f]{64}$/.test(sha)) {
      out.errors.push({
        file,
        line: rec.line,
        code: 'record_parse_error',
        message: `new_sha256 must be n/a, not_found, or 64 hex characters, got: ${sha}`,
        claim_id: rec.fields.claim_id!.trim(),
      });
      return;
    }
    const approval = cleanValue(rec.fields.owner_approval!);
    const approved =
      approval !== '' && !['no', 'none', 'n/a', 'false', '-'].includes(approval.toLowerCase());
    const hasNotFound =
      before === 'not_found' || after === 'not_found' || sha === 'not_found';
    out.records.push({
      claim_id: cleanValue(rec.fields.claim_id!),
      pointer_before: before,
      pointer_after: after,
      new_sha256: sha,
      meaning_unchanged: meaning,
      owner_approval: approval,
      approved,
      clearing: meaning === 'yes' && approved && !hasNotFound,
      line: rec.line,
    });
  };

  for (let i = 1; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    const lineNo = heading.startLine + i;
    if (trimmed === '') {
      flush();
      continue;
    }
    const body = trimmed.replace(/^[-*]\s+/, '');
    const segments = body.split(SEGMENT_SPLIT_RE);
    let sawKey = false;
    for (const segment of segments) {
      const m = segment.trim().match(KEY_RE);
      if (!m) continue;
      sawKey = true;
      const key = m[1] as Key;
      const value = m[2];
      if (key === 'claim_id') {
        if (current && Object.keys(current.fields).length > 0) flush();
        if (!current) current = { line: lineNo, fields: {} };
        current.fields.claim_id = cleanValue(value);
      } else {
        if (!current) {
          out.errors.push({
            file,
            line: lineNo,
            code: 'record_parse_error',
            message: `record field ${key} before claim_id`,
          });
          continue;
        }
        if (current.fields[key] !== undefined) {
          out.errors.push({
            file,
            line: lineNo,
            code: 'record_parse_error',
            message: `duplicate record field ${key}`,
            claim_id: current.fields.claim_id,
          });
          continue;
        }
        current.fields[key] = value;
      }
    }
    if (!sawKey && current && current.fields.claim_id) {
      // A prose line or blank note inside the section; close the record.
      flush();
    }
  }
  flush();
  return out;
}

