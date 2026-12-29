#!/usr/bin/env bun
import { GateError } from './git';
import { VERSION } from './version';
import { evaluatePointers, formatPointersHuman, type PointersReport } from './pointers';
import { buildMatrix, formatMatrixHuman, matrixErrorReport, type MatrixReport } from './matrix';
import { verify, formatVerifyHuman, verifyErrorReport } from './verify';
import { publish, formatPublishHuman, publishErrorReport } from './publish';

export { VERSION };

const USAGE = `spec-gate ${VERSION}

Usage:
  spec-gate --version
  spec-gate pointers --base <ref> [--repo <path>] [--json]
  spec-gate matrix --base <ref> --head <ref> [--repo <path>] [--json]
  spec-gate verify --base <ref> --head <ref> --out <dir> [--repo <path>] [--not-impacted <file>] [--jobs <n>] [--json]
  spec-gate publish --out <dir> [--repo <path>] [--remote origin] [--branch verification-records] [--json]

Exit codes:
  0  clean / ok
  1  not clean (pointers: stale or unresolved pointer; matrix: built with defects or unbound checks; verify: not clean, record written)
  2  could not run (bad arguments, not a git repo, bad ref, manifest parse error, merge conflict, existing run.json, invalid --not-impacted file, write failure; publish: missing/invalid run dir or log, evidence already on branch, remote/fetch failure, rejected push)
`;

type ValueFlag = '--base' | '--head' | '--repo' | '--out' | '--not-impacted' | '--remote' | '--branch' | '--jobs';

const COMMAND_FLAGS: Record<string, Set<string>> = {
  pointers: new Set(['--base', '--repo', '--json']),
  matrix: new Set(['--base', '--head', '--repo', '--json']),
  verify: new Set(['--base', '--head', '--repo', '--out', '--not-impacted', '--jobs', '--json']),
  publish: new Set(['--repo', '--out', '--remote', '--branch', '--json']),
};

const VALUE_FLAGS: readonly ValueFlag[] = [
  '--base',
  '--head',
  '--repo',
  '--out',
  '--not-impacted',
  '--remote',
  '--branch',
  '--jobs',
];

interface ParsedArgs {
  command: 'version' | 'pointers' | 'matrix' | 'verify' | 'publish' | 'help';
  base?: string;
  head?: string;
  repo?: string;
  out?: string;
  notImpacted?: string;
  remote?: string;
  branch?: string;
  jobs?: number;
  json: boolean;
}

class UsageError extends GateError {
  constructor(message: string) {
    super('usage_error', message, 2);
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  if (argv.length === 0) throw new UsageError('missing command (pointers | matrix | verify | publish)');
  const first = argv[0];
  if (first === '--version' || first === 'version') {
    if (argv.length > 1) throw new UsageError('--version takes no arguments');
    return { command: 'version', json: false };
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    return { command: 'help', json: false };
  }
  if (first !== 'pointers' && first !== 'matrix' && first !== 'verify' && first !== 'publish') {
    throw new UsageError(`unknown command: ${first}`);
  }
  const command = first as 'pointers' | 'matrix' | 'verify' | 'publish';
  const allowed = COMMAND_FLAGS[command];
  const out: ParsedArgs = { command, json: false };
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
    if (!allowed.has(name)) {
      if ((VALUE_FLAGS as readonly string[]).includes(name) || name === '--json') {
        throw new UsageError(`flag ${name} is not valid for ${command}`);
      }
      if (arg.startsWith('-')) throw new UsageError(`unknown flag: ${arg}`);
      throw new UsageError(`unexpected argument: ${arg}`);
    }
    if (name === '--json') {
      if (inline !== undefined) throw new UsageError('--json takes no value');
      out.json = true;
      continue;
    }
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
    else if (name === '--repo') out.repo = value;
    else if (name === '--out') out.out = value;
    else if (name === '--not-impacted') out.notImpacted = value;
    else if (name === '--remote') out.remote = value;
    else if (name === '--branch') out.branch = value;
    else if (name === '--jobs') {
      const n = /^[0-9]+$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new UsageError(`invalid --jobs value: ${value} (expected integer >= 1)`);
      }
      out.jobs = n;
    }
  }
  if (command !== 'publish' && !out.base) throw new UsageError('--base <ref> is required');
  if ((command === 'matrix' || command === 'verify') && !out.head) {
    throw new UsageError('--head <ref> is required');
  }
  if ((command === 'verify' || command === 'publish') && !out.out) {
    throw new UsageError('--out <dir> is required');
  }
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

async function main(argv: string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
    process.stderr.write(`error ${e.code}: ${e.message}\n`);
    if (e.code === 'usage_error') process.stderr.write(USAGE);
    if (argv.includes('--json')) {
      const first = argv[0];
      const report =
        first === 'matrix'
          ? matrixErrorReport(e.code, e.message, '', '')
          : first === 'verify'
            ? verifyErrorReport(e.code, e.message, '', '')
            : first === 'publish'
              ? publishErrorReport(e.code, e.message, 'origin', 'verification-records')
              : pointersErrorReport(e.code, e.message, '');
      printJson(report);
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

  if (args.command === 'publish') {
    const remote = args.remote ?? 'origin';
    const branch = args.branch ?? 'verification-records';
    try {
      const report = publish({ repo, outDir: args.out!, remote, branch });
      if (args.json) printJson(report);
      else process.stdout.write(formatPublishHuman(report));
      return 0;
    } catch (err) {
      const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
      const report = publishErrorReport(e.code, e.message, remote, branch);
      if (args.json) printJson(report);
      else process.stderr.write(`error ${e.code}: ${e.message}\n`);
      return 2;
    }
  }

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

  if (args.command === 'verify') {
    const headRef = args.head!;
    try {
      const { record, exitCode } = await verify({
        repo,
        baseRef,
        headRef,
        outDir: args.out!,
        notImpactedPath: args.notImpacted,
        jobs: args.jobs,
      });
      if (args.json) printJson(record);
      else process.stdout.write(formatVerifyHuman(record));
      return exitCode;
    } catch (err) {
      const e = err instanceof GateError ? err : new GateError('internal_error', String(err), 2);
      const report = verifyErrorReport(e.code, e.message, baseRef, headRef);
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
  process.exit(await main(process.argv.slice(2)));
}

export { main };
