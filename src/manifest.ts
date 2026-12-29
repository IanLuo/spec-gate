import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import {
  canonicalOracle,
  canonicalScope,
  isRunnableOracle,
  type Oracle,
  type Scope,
} from './claims';
import { BaseView } from './lockmarkers';

export type Tier = 'cheap' | 'invariant' | 'e2e';

export interface ManifestEntry {
  claim_id: string;
  scope: Scope;
  oracle: Oracle;
  command: string | null;
  tier: Tier;
  gate: 'observe' | 'enforce';
  environment: string | null;
  visual_design: string | null;
  rendering_environment: string | null;
  contract_command: string | null;
  line: number;
}

export interface ManifestInvalidEntry {
  line: number;
  message: string;
  claim_id: string | null;
  scope: Scope | null;
}

export type ManifestParseResult =
  | { present: false }
  | { present: true; parseError: { code: string; message: string; line: number } }
  | {
      present: true;
      entries: ManifestEntry[];
      invalidEntries: ManifestInvalidEntry[];
      rawCount: number;
    };

const RawEntrySchema = z
  .object({
    claim_id: z.string().min(1),
    scope: z.string().min(1),
    oracle: z.string().min(1),
    command: z.string().min(1).optional(),
    tier: z.string().min(1),
    gate: z.string().min(1),
    environment: z.string().min(1).optional(),
    visual_design: z.string().min(1).optional(),
    rendering_environment: z.string().min(1).optional(),
    contract_command: z.string().min(1).optional(),
  })
  .strict();

function headerLines(source: string): number[] {
  const lines = source.split(/\r?\n/);
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[\[\s*check\s*\]\]\s*(?:#.*)?$/.test(lines[i])) out.push(i + 1);
  }
  return out;
}

function validateEntry(
  raw: Record<string, unknown>,
  line: number,
): { ok: true; entry: ManifestEntry } | { ok: false; invalid: ManifestInvalidEntry } {
  const parsed = RawEntrySchema.safeParse(raw);
  const rawClaimId = typeof raw.claim_id === 'string' ? raw.claim_id : null;
  const rawScope =
    typeof raw.scope === 'string' ? canonicalScope(raw.scope) : null;
  const fail = (message: string): { ok: false; invalid: ManifestInvalidEntry } => ({
    ok: false,
    invalid: { line, message, claim_id: rawClaimId, scope: rawScope },
  });
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(entry)'}: ${i.message}`)
      .join('; ');
    return fail(msg);
  }
  const data = parsed.data;
  const scope = canonicalScope(data.scope);
  if (!scope) return fail(`unknown scope: ${data.scope}`);
  const oracle = canonicalOracle(data.oracle);
  if (!oracle) return fail(`unknown oracle: ${data.oracle}`);
  const tierRaw = data.tier.toLowerCase();
  if (!['cheap', 'invariant', 'e2e'].includes(tierRaw)) {
    return fail(`unknown tier: ${data.tier} (expected cheap | invariant | e2e)`);
  }
  const gateRaw = data.gate.toLowerCase();
  if (!['observe', 'enforce'].includes(gateRaw)) {
    return fail(`unknown gate: ${data.gate} (expected observe | enforce)`);
  }
  const runnable = isRunnableOracle(oracle);
  if (runnable) {
    if (!data.command) return fail('runnable oracle requires command');
    if (!data.environment) return fail('runnable oracle requires environment');
  }
  return {
    ok: true,
    entry: {
      claim_id: data.claim_id,
      scope,
      oracle,
      command: data.command ?? null,
      tier: tierRaw as Tier,
      gate: gateRaw as 'observe' | 'enforce',
      environment: data.environment ?? null,
      visual_design: data.visual_design ?? null,
      rendering_environment: data.rendering_environment ?? null,
      contract_command: data.contract_command ?? null,
      line,
    },
  };
}

export function readManifest(view: BaseView): ManifestParseResult {
  const bytes = view.show('verifier.toml');
  if (!bytes) return { present: false };
  const source = new TextDecoder().decode(bytes);
  let doc: unknown;
  try {
    doc = parseToml(source);
  } catch (err: any) {
    const message = String(err?.message ?? err);
    return {
      present: true,
      parseError: {
        code: 'manifest_parse_error',
        message,
        line: 1,
      },
    };
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return {
      present: true,
      parseError: { code: 'manifest_invalid', message: 'verifier.toml must be a TOML table', line: 1 },
    };
  }
  const obj = doc as Record<string, unknown>;
  const extraKeys = Object.keys(obj).filter((k) => k !== 'check');
  if (extraKeys.length > 0) {
    return {
      present: true,
      parseError: {
        code: 'manifest_invalid',
        message: `unknown top-level key(s): ${extraKeys.join(', ')}`,
        line: 1,
      },
    };
  }
  const rawChecks = obj.check;
  if (rawChecks === undefined) {
    return { present: true, entries: [], invalidEntries: [], rawCount: 0 };
  }
  if (!Array.isArray(rawChecks)) {
    return {
      present: true,
      parseError: { code: 'manifest_invalid', message: '`check` must be an array of tables ([[check]])', line: 1 },
    };
  }
  const lines = headerLines(source);
  const entries: ManifestEntry[] = [];
  const invalidEntries: ManifestInvalidEntry[] = [];
  rawChecks.forEach((raw, idx) => {
    const line = lines[idx] ?? 1;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      invalidEntries.push({
        line,
        message: 'manifest entry is not a table',
        claim_id: null,
        scope: null,
      });
      return;
    }
    const res = validateEntry(raw as Record<string, unknown>, line);
    if (res.ok) entries.push(res.entry);
    else invalidEntries.push(res.invalid);
  });
  return { present: true, entries, invalidEntries, rawCount: rawChecks.length };
}
