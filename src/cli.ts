#!/usr/bin/env bun
import { GateError } from './git';
import { evaluatePointers, formatPointersHuman, type PointersReport } from './pointers';
import { buildMatrix, formatMatrixHuman, matrixErrorReport, type MatrixReport } from './matrix';

export const VERSION = '0.1.0';

const USAGE = `spec-gate ${VERSION}

Usage:
  spec-gate --version
  spec-gate pointers --base <ref> [--repo <path>] [--json]
  spec-gate matrix --base <ref> --head <ref> [--repo <path>] [--json]

Exit codes:
  0  clean / ok
  1  not clean (pointers: stale or unresolved pointer; matrix: built with defects or unbound checks)
  2  could not run (bad arguments, not a git repo, bad ref, manifest parse error)
`;

interface ParsedArgs {
  command: 'version' | 'pointers' | 'matrix' | 'help';
  base?: string;
  head?: string;
  repo?: string;
  json: boolean;
}

class UsageError extends GateError {
  constructor(message: string) {
    super('usage_error', message, 2);
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0) throw new UsageError('missing command (pointers | matrix)');
  const first = argv[0];
  if (first === '--version' || first === 'version') {
    if (argv.length > 1) throw new UsageError('--version takes no arguments');
    return { command: 'version', json: false };
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    return { command: 'help', json: false };
  }
  if (first !== 'pointers' && first !== 'matrix') {
    throw new UsageError(`unknown command: ${first}`);
  }
  const out: ParsedArgs = { command: first, json: false };
  const seen = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    let name = arg;
    let inline: string | undefined;
    if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      name = arg.slice(0, idx);
      inline = arg.slice(idx + 1);
    }
    if (name === '--json') {
      if (inline !== undefined) throw new UsageError('--json takes no value');
      out.json = true;
      continue;
    }
    if (name === '--base' || name === '--head' || name === '--repo') {
      if (seen.has(name)) throw new UsageError(`duplicate flag: ${name}`);
      seen.add(name);
      let value = inline;
      if (value === undefined) {
        i++;
        if (i >= argv.length) throw new UsageError(`missing value for ${name}`);
        value = argv[i];
      }
      if (value === '' || value.startsWith('--')) {
        throw new UsageError(`missing value for ${name}`);
      }
      if (name === '--base') out.base = value;
      else if (name === '--head') out.head = value;
      else out.repo = value;
      continue;
    }
    if (arg.startsWith('-')) throw new UsageError(`unknown flag: ${arg}`);
    throw new UsageError(`unexpected argument: ${arg}`);
  }
  if (!out.base) throw new UsageError('--base <ref> is required');
  if (out.command === 'matrix' && !out.head) throw new UsageError('--head <ref> is required');
  if (out.command === 'pointers' && out.head) throw new UsageError('--head is only valid for matrix');
  return out;
}

function pointersErrorReport(code: string, message: string, baseRef: string): PointersReport {
  return {
    schema: 'spec-gate/pointers/v1',
    base: '',
    base_ref: baseRef,
    result: 'error',
    errors: [{ code, message }],
    active_specs: [],
    claims: [],
    unparsed: [],
    summary: { active_specs: 0, claims: 0, ok: 0, not_run: 0 },
  };
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function main(argv: string[]): number {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
    process.stderr.write(`error ${e.code}: ${e.message}\n`);
    if (e.code === 'usage_error') process.stderr.write(USAGE);
    if (argv.includes('--json')) {
      const isMatrix = argv[0] === 'matrix';
      printJson(
        isMatrix
          ? matrixErrorReport(e.code, e.message, '', '')
          : pointersErrorReport(e.code, e.message, ''),
      );
    }
    return 2;
  }

  if (args.command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (args.command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  const repo = args.repo ?? process.cwd();
  const baseRef = args.base!;

  if (args.command === 'pointers') {
    try {
      const report = evaluatePointers(repo, baseRef);
      if (args.json) printJson(report);
      else process.stdout.write(formatPointersHuman(report));
      return report.result === 'clean' ? 0 : 1;
    } catch (err) {
      const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
      const report = pointersErrorReport(e.code, e.message, baseRef);
      if (args.json) printJson(report);
      else process.stderr.write(`error ${e.code}: ${e.message}\n`);
      return 2;
    }
  }

  const headRef = args.head!;
  try {
    const { report, exitCode } = buildMatrix({ repo, baseRef, headRef });
    if (args.json) printJson(report);
    else process.stdout.write(formatMatrixHuman(report));
    return exitCode;
  } catch (err) {
    const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
    const report: MatrixReport = matrixErrorReport(e.code, e.message, baseRef, headRef);
    if (args.json) printJson(report);
    else process.stderr.write(`error ${e.code}: ${e.message}\n`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}

export { main };
