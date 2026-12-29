import { readFileSync } from 'node:fs';
import { GateError } from './git';
import { canonicalScope, type Scope } from './claims';

export interface NotImpactedEntry {
  flat?: string;
  byScope: Map<Scope, string>;
}

export type NotImpactedMap = Map<string, NotImpactedEntry>;

function invalid(message: string): GateError {
  return new GateError('not_impacted_invalid', `--not-impacted: ${message}`, 2);
}

export function parseNotImpactedSource(source: string, path: string): NotImpactedMap {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (err) {
    throw invalid(`file is not valid JSON (${path}): ${String((err as Error)?.message ?? err)}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalid('file must be a JSON object mapping claim id to a non-empty reason');
  }
  const out: NotImpactedMap = new Map();
  for (const [claimId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (claimId.trim() === '') throw invalid('empty claim id');
    if (typeof value === 'string') {
      if (value.trim() === '') throw invalid(`reason for ${claimId} must be non-empty`);
      out.set(claimId, { flat: value, byScope: new Map() });
      continue;
    }
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) throw invalid(`scope map for ${claimId} must not be empty`);
      const byScope = new Map<Scope, string>();
      for (const [scopeRaw, reason] of entries) {
        const scope = canonicalScope(scopeRaw);
        if (!scope) throw invalid(`unknown scope '${scopeRaw}' for ${claimId}`);
        if (typeof reason !== 'string' || reason.trim() === '') {
          throw invalid(`reason for ${claimId}/${scopeRaw} must be a non-empty string`);
        }
        if (byScope.has(scope)) throw invalid(`duplicate scope '${scope}' for ${claimId}`);
        byScope.set(scope, reason);
      }
      out.set(claimId, { byScope });
      continue;
    }
    throw invalid(
      `entry for ${claimId} must be a non-empty string or an object of scope -> non-empty string`,
    );
  }
  return out;
}

export function readNotImpactedFile(path: string): NotImpactedMap {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (err) {
    throw invalid(`cannot read file ${path}: ${String((err as Error)?.message ?? err)}`);
  }
  return parseNotImpactedSource(source, path);
}

export function lookupNotImpacted(
  map: NotImpactedMap,
  claimId: string,
  scope: string,
): string | undefined {
  const entry = map.get(claimId);
  if (!entry) return undefined;
  if (entry.flat !== undefined) return entry.flat;
  return entry.byScope.get(scope as Scope);
}
