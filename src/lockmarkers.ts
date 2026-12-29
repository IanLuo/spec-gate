import { extractSections } from './markdown';

export interface LockInfo {
  path: string;
  locked: boolean;
  namespace?: string;
  markerSha?: string;
  markerDate?: string;
  type?: string;
  markerLine?: number;
  supersededBy?: string; // 'N/A' or a path / logical document name
  supersededLine?: number;
}

const MARKER_RE =
  /^\s*<!--\s*([A-Za-z][A-Za-z0-9_-]*):locked:([0-9a-f]+)\s+([0-9-]+)(?:\s+type=([a-z0-9-]+))?\s*-->\s*$/;

const SUPERSEDED_RE =
  /^\s*(?:[-*]\s+)?\*{0,2}Superseded by\*{0,2}\s*:\s*\*{0,2}\s*(.+?)\s*$/;

export function parseLockInfo(bytes: Uint8Array, path: string): LockInfo {
  const text = new TextDecoder().decode(bytes);
  const lines = text.split(/\r?\n/);
  const info: LockInfo = { path, locked: false };
  let fenceMarker: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceMarker === null) {
      const fence = trimmed.match(/^(`{3,}|~{3,})/);
      if (fence) {
        fenceMarker = fence[1];
        continue;
      }
    } else {
      const close = trimmed.match(/^(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fenceMarker[0] && close[1].length >= fenceMarker.length) {
        fenceMarker = null;
      }
      continue;
    }

    if (!info.locked) {
      const m = line.match(MARKER_RE);
      if (m) {
        info.locked = true;
        info.namespace = m[1];
        info.markerSha = m[2];
        info.markerDate = m[3];
        info.type = m[4];
        info.markerLine = i + 1;
        continue;
      }
    }

    if (info.supersededBy === undefined && !trimmed.startsWith('<!--')) {
      const s = line.match(SUPERSEDED_RE);
      if (s) {
        info.supersededBy = parseSupersededTarget(s[1]);
        info.supersededLine = i + 1;
      }
    }
  }
  return info;
}

function parseSupersededTarget(value: string): string {
  let s = value.trim();
  const tick = s.match(/^`([^`]+)`/);
  if (tick) {
    s = tick[1].trim();
  } else {
    s = s.split(/\s+/)[0] ?? '';
  }
  s = s.replace(/[.;,]+$/, '');
  if (/^(n\/?a|none)$/i.test(s)) return 'N/A';
  return s;
}

export interface ResolvedDoc {
  path: string;
  bytes: Uint8Array;
  lock: LockInfo;
}

export type ResolveResult =
  | { ok: true; doc: ResolvedDoc }
  | {
      ok: false;
      reason: 'pointed_document_not_found' | 'pointed_document_ambiguous';
      detail: string;
    };

export const LOGICAL_DOC_NAMES = ['system-design', 'architecture', 'visual-design'] as const;

export class BaseView {
  private showCache = new Map<string, Uint8Array | null>();
  private sectionsCache = new Map<string, ReturnType<typeof extractSections>>();
  private lockedDocsCache: Map<string, LockInfo> | null = null;

  constructor(
    readonly git: { show(commit: string, path: string): Uint8Array | null; grepLockedMd(commit: string): string[] },
    readonly baseSha: string,
  ) {}

  show(path: string): Uint8Array | null {
    if (!this.showCache.has(path)) {
      this.showCache.set(path, this.git.show(this.baseSha, path));
    }
    return this.showCache.get(path) ?? null;
  }

  lockedDocs(): Map<string, LockInfo> {
    if (this.lockedDocsCache) return this.lockedDocsCache;
    const out = new Map<string, LockInfo>();
    for (const path of this.git.grepLockedMd(this.baseSha)) {
      const bytes = this.show(path);
      if (!bytes) continue;
      const lock = parseLockInfo(bytes, path);
      if (lock.locked) out.set(path, lock);
    }
    this.lockedDocsCache = out;
    return out;
  }

  /** Active locked specs: type=spec and not marked Superseded by. Sorted by path. */
  activeSpecs(): LockInfo[] {
    return [...this.lockedDocs().values()]
      .filter((d) => d.type === 'spec' && d.supersededBy === undefined)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  docsOfType(type: string): LockInfo[] {
    return [...this.lockedDocs().values()]
      .filter((d) => d.type === type && d.supersededBy === undefined)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  sections(path: string) {
    if (!this.sectionsCache.has(path)) {
      const bytes = this.show(path);
      if (!bytes) return null;
      this.sectionsCache.set(path, extractSections(bytes));
    }
    return this.sectionsCache.get(path) ?? null;
  }

  resolveDocument(name: string): ResolveResult {
    if ((LOGICAL_DOC_NAMES as readonly string[]).includes(name)) {
      const candidates = this.docsOfType(name);
      if (candidates.length === 0) {
        return { ok: false, reason: 'pointed_document_not_found', detail: `no_active_candidate:${name}` };
      }
      if (candidates.length > 1) {
        return { ok: false, reason: 'pointed_document_ambiguous', detail: `multiple_active_candidates:${name}` };
      }
      const doc = candidates[0];
      const bytes = this.show(doc.path);
      if (!bytes) {
        return { ok: false, reason: 'pointed_document_not_found', detail: `missing:${doc.path}` };
      }
      return { ok: true, doc: { path: doc.path, bytes, lock: doc } };
    }
    return this.resolvePath(name);
  }

  private resolvePath(path: string): ResolveResult {
    const visited = new Set<string>([`path:${path}`]);
    let current = this.loadLockedPath(path);
    if (!current.ok) return current;
    let hops = 0;
    while (current.doc.lock.supersededBy !== undefined) {
      if (++hops > 20) {
        return { ok: false, reason: 'pointed_document_not_found', detail: 'superseded_loop' };
      }
      const target = current.doc.lock.supersededBy;
      if (target === 'N/A') {
        return { ok: false, reason: 'pointed_document_not_found', detail: 'superseded_na' };
      }
      if ((LOGICAL_DOC_NAMES as readonly string[]).includes(target)) {
        const key = `logical:${target}`;
        if (visited.has(key)) {
          return { ok: false, reason: 'pointed_document_not_found', detail: 'superseded_loop' };
        }
        visited.add(key);
        const candidates = this.docsOfType(target);
        if (candidates.length === 0) {
          return { ok: false, reason: 'pointed_document_not_found', detail: `superseded_target_missing:${target}` };
        }
        if (candidates.length > 1) {
          return { ok: false, reason: 'pointed_document_ambiguous', detail: `superseded_target_ambiguous:${target}` };
        }
        const doc = candidates[0];
        const bytes = this.show(doc.path)!;
        current = { ok: true, doc: { path: doc.path, bytes, lock: doc } };
      } else {
        const key = `path:${target}`;
        if (visited.has(key)) {
          return { ok: false, reason: 'pointed_document_not_found', detail: 'superseded_loop' };
        }
        visited.add(key);
        const next = this.loadLockedPath(target);
        if (!next.ok) {
          return {
            ok: false,
            reason: 'pointed_document_not_found',
            detail: `superseded_target_${next.reason === 'pointed_document_not_found' ? 'missing_or_unlocked' : 'ambiguous'}:${target}`,
          };
        }
        current = next;
      }
    }
    return current;
  }

  private loadLockedPath(path: string): ResolveResult {
    const bytes = this.show(path);
    if (!bytes) {
      return { ok: false, reason: 'pointed_document_not_found', detail: `missing:${path}` };
    }
    const lock = parseLockInfo(bytes, path);
    if (!lock.locked) {
      return { ok: false, reason: 'pointed_document_not_found', detail: `unlocked:${path}` };
    }
    return { ok: true, doc: { path, bytes, lock } };
  }
}
