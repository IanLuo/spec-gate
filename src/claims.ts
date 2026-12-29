import { extractSections } from './markdown';

export const SCOPES = ['unit', 'integration', 'E2E', 'UI'] as const;
export type Scope = (typeof SCOPES)[number];

export const ORACLES = [
  'assertion',
  'property',
  'differential',
  'formal',
  'aria',
  'screenshot',
  'metric',
  'review',
  'manual',
] as const;
export type Oracle = (typeof ORACLES)[number];

export const RUNNABLE_ORACLES: readonly Oracle[] = [
  'assertion',
  'property',
  'differential',
  'formal',
  'aria',
  'screenshot',
  'metric',
];

export function isRunnableOracle(oracle: string): boolean {
  return (RUNNABLE_ORACLES as readonly string[]).includes(oracle);
}

export function canonicalScope(raw: string): Scope | null {
  const v = raw.trim().toLowerCase();
  if (v === 'unit') return 'unit';
  if (v === 'integration') return 'integration';
  if (v === 'e2e') return 'E2E';
  if (v === 'ui') return 'UI';
  return null;
}

export function canonicalOracle(raw: string): Oracle | null {
  const v = raw.trim().toLowerCase();
  return (ORACLES as readonly string[]).includes(v) ? (v as Oracle) : null;
}

export interface Pointer {
  document: string;
  section: string;
  sha256: string;
  /** Canonical pointer text: `document#section @ sha256:<hash>`. */
  raw: string;
  line: number;
}

export function pointerKey(p: { document: string; section: string; sha256: string }): string {
  return `${p.document}#${p.section} @ sha256:${p.sha256}`;
}

export function pointerDocSection(p: { document: string; section: string }): string {
  return `${p.document}#${p.section}`;
}

export interface ParsedClaim {
  spec: string;
  claim_id: string;
  title: string;
  rule: string;
  pass: string;
  reject: string;
  scopes: Scope[];
  oracle: Oracle;
  doubleAllowed: 'yes' | 'no' | 'n/a';
  pointers: Pointer[];
  pointsToNone: boolean;
  from: string;
  status: 'current' | 'superseded' | 'open';
  replacedBy?: string;
  line: number;
  pointsToLine: number;
  verifyLine: number;
}

export type ClaimErrorReason = 'claim_parse_error' | 'pointer_parse_error' | 'claim_status_open';

export interface ClaimParseError {
  spec: string;
  claim_id: string | null;
  title: string;
  line: number;
  reason: ClaimErrorReason;
  detail: string;
}

export interface ParsedSpecClaims {
  claims: ParsedClaim[];
  supersededIds: string[];
  errors: ClaimParseError[];
  hasRecordsSection: boolean;
}

export const RECORDS_SECTION_SLUG = 'recheck-and-resolution-records';
const CLAIM_HEADING_RE = /^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[A-Za-z0-9]*):\s+(.+)$/;
const FIELD_RE = /^\s*[-*]\s+\*\*([A-Za-z][A-Za-z ]*?)\*\*\s*:\s*(.*)$/;
const KNOWN_FIELDS = new Set([
  'rule', 'pass', 'reject', 'verify', 'points to', 'from', 'status', 'replaced by',
]);

export type PointsToParse =
  | { ok: true; pointers: Array<{ document: string; section: string; sha256: string; raw: string }>; none: boolean }
  | { ok: false; detail: string };

export function parsePointsTo(value: string): PointsToParse {
  const v = value.trim();
  if (v === 'none') return { ok: true, pointers: [], none: true };
  if (v === '') return { ok: false, detail: 'empty Points to' };
  const parts = v.split(';');
  const pointers: Array<{ document: string; section: string; sha256: string; raw: string }> = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === '') return { ok: false, detail: 'empty pointer in list' };
    if (part === 'none') return { ok: false, detail: '"none" beside other pointers' };
    const m = part.match(/^([^\s#]+)#(\S+?)\s*@\s*sha256:([0-9a-f]{64})$/);
    if (!m) return { ok: false, detail: `malformed pointer: ${part}` };
    const document = m[1];
    const section = m[2];
    const sha256 = m[3];
    pointers.push({ document, section, sha256, raw: `${document}#${section} @ sha256:${sha256}` });
  }
  return { ok: true, pointers, none: false };
}

type VerifyParse =
  | { ok: true; scopes: Scope[]; oracle: Oracle; doubleAllowed: 'yes' | 'no' | 'n/a' }
  | { ok: false; detail: string };

export function parseVerify(value: string): VerifyParse {
  const parts = value.split('|').map((p) => p.trim());
  if (parts.length < 2) return { ok: false, detail: 'expected `<scope> | oracle: <oracle> | double allowed: <...>`' };
  if (parts[0] === '') return { ok: false, detail: 'missing scope' };
  let rawScopes: string;
  let rawOracle: string | undefined;
  let rawDouble: string | undefined;
  rawScopes = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p === '') return { ok: false, detail: 'empty Verify segment' };
    const o = p.match(/^oracle\s*:\s*(.+)$/i);
    if (o) {
      if (rawOracle !== undefined) return { ok: false, detail: 'duplicate oracle' };
      rawOracle = o[1].trim();
      continue;
    }
    const d = p.match(/^double allowed\s*:\s*(.+)$/i);
    if (d) {
      if (rawDouble !== undefined) return { ok: false, detail: 'duplicate double allowed' };
      rawDouble = d[1].trim().toLowerCase();
      continue;
    }
    return { ok: false, detail: `unknown Verify segment: ${p}` };
  }
  if (rawOracle === undefined) return { ok: false, detail: 'missing oracle' };
  const oracle = canonicalOracle(rawOracle);
  if (!oracle) return { ok: false, detail: `unknown oracle: ${rawOracle}` };

  const scopes: Scope[] = [];
  for (const s of rawScopes.split(',')) {
    const c = canonicalScope(s);
    if (!c) return { ok: false, detail: `unknown scope: ${s.trim()}` };
    if (scopes.includes(c)) return { ok: false, detail: `duplicate scope: ${c}` };
    scopes.push(c);
  }
  if (scopes.length === 0) return { ok: false, detail: 'missing scope' };

  const hasIntegration = scopes.includes('integration');
  let doubleAllowed: 'yes' | 'no' | 'n/a';
  if (rawDouble !== undefined && !['yes', 'no', 'n/a'].includes(rawDouble)) {
    return { ok: false, detail: `invalid double allowed: ${rawDouble}` };
  }
  if (hasIntegration) {
    if (rawDouble === undefined) doubleAllowed = 'no';
    else if (rawDouble === 'n/a') return { ok: false, detail: 'integration claim must say double allowed yes or no' };
    else doubleAllowed = rawDouble as 'yes' | 'no';
  } else {
    if (rawDouble !== undefined && rawDouble !== 'n/a') {
      return { ok: false, detail: 'double allowed is only yes/no for integration, n/a otherwise' };
    }
    doubleAllowed = 'n/a';
  }
  return { ok: true, scopes, oracle, doubleAllowed };
}

export function parseSpecClaims(bytes: Uint8Array, specPath: string): ParsedSpecClaims {
  const parsed = extractSections(bytes);
  const out: ParsedSpecClaims = {
    claims: [],
    supersededIds: [],
    errors: [],
    hasRecordsSection: false,
  };
  if (!parsed.ok) {
    out.errors.push({
      spec: specPath,
      claim_id: null,
      title: '',
      line: 1,
      reason: 'claim_parse_error',
      detail: 'unclosed front matter',
    });
    return out;
  }
  out.hasRecordsSection = parsed.headings.some((h) => h.slug === RECORDS_SECTION_SLUG);

  const seen = new Set<string>();

  for (const heading of parsed.headings) {
    if (heading.level !== 3) continue;
    const hm = heading.text.match(CLAIM_HEADING_RE);
    if (!hm) continue;
    const claimId = hm[1];
    const title = hm[2].trim();

    const fail = (reason: ClaimErrorReason, line: number, detail: string) => {
      out.errors.push({ spec: specPath, claim_id: claimId, title, line, reason, detail });
    };

    if (seen.has(claimId)) {
      fail('claim_parse_error', heading.startLine, `duplicate claim id ${claimId}`);
      continue;
    }
    seen.add(claimId);

    const sliceText = new TextDecoder().decode(bytes.subarray(heading.startByte, heading.endByte));
    const lines = sliceText.split(/\r?\n/);

    const fields = new Map<string, { value: string; line: number }>();
    let currentField: string | null = null;
    let fieldError: { line: number; detail: string } | null = null;

    for (let i = 1; i < lines.length; i++) {
      const rawLine = lines[i];
      const lineNo = heading.startLine + i;
      const fm = rawLine.match(FIELD_RE);
      if (fm) {
        const name = fm[1].trim().toLowerCase().replace(/\s+/g, ' ');
        if (!KNOWN_FIELDS.has(name)) {
          currentField = null;
          continue;
        }
        if (fields.has(name)) {
          fieldError = { line: lineNo, detail: `duplicate field ${name}` };
          currentField = null;
          continue;
        }
        fields.set(name, { value: fm[2].trim(), line: lineNo });
        currentField = name;
        continue;
      }
      if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) {
        currentField = null;
        continue;
      }
      if (currentField && /^\s+\S/.test(rawLine)) {
        const f = fields.get(currentField)!;
        f.value = `${f.value} ${rawLine.trim()}`.trim();
      }
    }

    if (fieldError) {
      fail('claim_parse_error', fieldError.line, fieldError.detail);
      continue;
    }

    const statusRaw = fields.get('status')?.value.trim().toLowerCase();
    if (!statusRaw) {
      fail('claim_parse_error', fields.get('status')?.line ?? heading.startLine, 'missing Status');
      continue;
    }
    if (!['current', 'superseded', 'open'].includes(statusRaw)) {
      fail('claim_parse_error', fields.get('status')!.line, `invalid Status: ${statusRaw}`);
      continue;
    }
    if (statusRaw === 'superseded') {
      if (!fields.get('replaced by')?.value.trim()) {
        fail('claim_parse_error', fields.get('replaced by')?.line ?? heading.startLine, 'superseded claim has no Replaced by');
      } else {
        out.supersededIds.push(claimId);
      }
      continue;
    }
    if (statusRaw === 'open') {
      fail('claim_status_open', heading.startLine, 'claim Status is open');
      continue;
    }

    let bad = false;
    for (const required of ['rule', 'pass', 'reject', 'verify', 'points to', 'from']) {
      const f = fields.get(required);
      if (!f) {
        fail('claim_parse_error', fields.get(required)?.line ?? heading.startLine, `missing field: ${required}`);
        bad = true;
      } else if (f.value === '') {
        fail('claim_parse_error', f.line, `empty field: ${required}`);
        bad = true;
      }
    }
    if (bad) continue;

    const verifyField = fields.get('verify')!;
    const verify = parseVerify(verifyField.value);
    if (!verify.ok) {
      fail('claim_parse_error', verifyField.line, verify.detail);
      continue;
    }

    const pointsField = fields.get('points to')!;
    const points = parsePointsTo(pointsField.value);
    if (!points.ok) {
      fail('pointer_parse_error', pointsField.line, points.detail);
      continue;
    }

    out.claims.push({
      spec: specPath,
      claim_id: claimId,
      title,
      rule: fields.get('rule')!.value,
      pass: fields.get('pass')!.value,
      reject: fields.get('reject')!.value,
      scopes: verify.scopes,
      oracle: verify.oracle,
      doubleAllowed: verify.doubleAllowed,
      pointers: points.pointers.map((p) => ({ ...p, line: pointsField.line })),
      pointsToNone: points.none,
      from: fields.get('from')!.value,
      status: statusRaw as 'current',
      line: heading.startLine,
      pointsToLine: pointsField.line,
      verifyLine: verifyField.line,
    });
  }

  return out;
}
