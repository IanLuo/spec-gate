import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEMPLATE = join(import.meta.dir, '..', 'templates', 'spec-gate.yml');

const STUB_NIX = [
  '#!/bin/sh',
  'echo "$*" >> "$STUB_LOG"',
  'cmd=""',
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    verify|publish) cmd="$arg" ;;',
  '  esac',
  'done',
  'if [ "$cmd" = "verify" ]; then',
  '  if [ "${STUB_VERIFY_WRITE_RUN:-1}" = "1" ]; then',
  '    mkdir -p "$RUNNER_TEMP/spec-gate-run"',
  '    printf "{}\\n" > "$RUNNER_TEMP/spec-gate-run/run.json"',
  '  fi',
  '  exit "${STUB_VERIFY_EXIT:-0}"',
  'fi',
  'if [ "$cmd" = "publish" ]; then',
  '  exit "${STUB_PUBLISH_EXIT:-0}"',
  'fi',
  'exit 1',
  '',
].join('\n');

function extractVerifyScript(): string {
  const lines = readFileSync(TEMPLATE, 'utf8').split('\n');
  const nameIdx = lines.findIndex((l) => l.trim() === '- name: Verify PR and publish evidence');
  if (nameIdx < 0) throw new Error('verify step not found in template');
  let runIdx = -1;
  for (let i = nameIdx + 1; i < lines.length; i++) {
    if (/^\s*run: \|\s*$/.test(lines[i])) {
      runIdx = i;
      break;
    }
  }
  if (runIdx < 0) throw new Error('run block not found in verify step');
  const runIndent = lines[runIdx].match(/^(\s*)/)![1].length;
  const block: string[] = [];
  let contentIndent: number | null = null;
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      block.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/)![1].length;
    if (indent <= runIndent) break;
    if (contentIndent === null) contentIndent = indent;
    block.push(line.slice(Math.min(indent, contentIndent)));
  }
  return block.join('\n');
}

function runVerifyStep(opts: {
  verifyExit: number;
  publishExit: number;
  writeRun: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), 'spec-gate-template-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const nixPath = join(bin, 'nix');
  writeFileSync(nixPath, STUB_NIX);
  chmodSync(nixPath, 0o755);
  const scriptPath = join(root, 'step.sh');
  writeFileSync(scriptPath, extractVerifyScript() + '\n');
  const runnerTemp = join(root, 'runner');
  mkdirSync(runnerTemp);
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const res = spawnSync('bash', ['-e', scriptPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      RUNNER_TEMP: runnerTemp,
      BASE_REF: 'main',
      HEAD_SHA: '0123456789abcdef0123456789abcdef01234567',
      SPEC_GATE_REPO: 'github:IanLuo/spec-gate',
      SPEC_GATE_REV: 'pinnedrev',
      STUB_LOG: log,
      STUB_VERIFY_EXIT: String(opts.verifyExit),
      STUB_PUBLISH_EXIT: String(opts.publishExit),
      STUB_VERIFY_WRITE_RUN: opts.writeRun ? '1' : '0',
    },
  });
  const calls = readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => (l.includes(' verify ') ? 'verify' : l.includes(' publish ') ? 'publish' : l));
  return { exitCode: res.status, calls };
}

describe('template: PR job exit code', () => {
  test('publish runs whenever run.json exists and its failure fails the job', () => {
    const cases = [
      { name: 'verify 0, publish 0', verifyExit: 0, publishExit: 0, writeRun: true, exitCode: 0, calls: ['verify', 'publish'] },
      { name: 'verify 1, publish 0', verifyExit: 1, publishExit: 0, writeRun: true, exitCode: 1, calls: ['verify', 'publish'] },
      { name: 'verify 2, no run.json', verifyExit: 2, publishExit: 0, writeRun: false, exitCode: 2, calls: ['verify'] },
      { name: 'verify 0, publish 2', verifyExit: 0, publishExit: 2, writeRun: true, exitCode: 2, calls: ['verify', 'publish'] },
      { name: 'verify 1, publish 2', verifyExit: 1, publishExit: 2, writeRun: true, exitCode: 1, calls: ['verify', 'publish'] },
    ];
    for (const c of cases) {
      const res = runVerifyStep(c);
      expect({ name: c.name, exitCode: res.exitCode }).toEqual({ name: c.name, exitCode: c.exitCode });
      expect({ name: c.name, calls: res.calls }).toEqual({ name: c.name, calls: c.calls });
    }
  });
});
