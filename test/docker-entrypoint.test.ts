import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dir: string;
let marker: string;
let child: ChildProcess;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'entrypoint-'));
  marker = join(dir, 'bridge-fatal');
  // Stands in for the bridge: exits with $EXIT, otherwise runs until SIGTERM.
  writeFileSync(
    join(dir, 'node'),
    '#!/bin/sh\n[ "$EXIT" ] && exit "$EXIT"\ntrap "echo stopped; exit 0" TERM\necho up\nwhile :; do sleep 0.05; done\n',
    { mode: 0o700 },
  );
});

afterEach(() => {
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    /* already gone */
  }
  rmSync(dir, { recursive: true, force: true });
});

function start(exit = '', markerPath = marker) {
  child = spawn('sh', [resolve('scripts/docker-entrypoint.sh'), markerPath], {
    detached: true,
    env: { PATH: `${dir}:${process.env.PATH}`, EXIT: exit },
  });
  let output = '';
  child.stdout!.on('data', (data) => {
    output += data;
  });
  const exited = new Promise<number | null>((done) => child.on('exit', done));
  const printed = (text: string) => vi.waitFor(() => expect(output).toContain(text));
  return { exited, printed };
}

it('leaves an ordinary failure to the restart policy', async () => {
  expect(await start('1').exited).toBe(1);
  expect(existsSync(marker)).toBe(false);
});

it('stays up and marked after a fatal close until it is stopped', async () => {
  const run = start('78');
  await run.printed('waiting for a manual restart');
  expect(existsSync(marker)).toBe(true);
  expect(child.exitCode).toBeNull();
  child.kill('SIGTERM');
  expect(await run.exited).toBe(0);
});

it('keeps holding when the marker cannot be written', async () => {
  const run = start('78', join(dir, 'missing', 'bridge-fatal'));
  await run.printed('could not write the fatal marker');
  await run.printed('waiting for a manual restart');
  expect(child.exitCode).toBeNull();
});

it('clears an old marker and forwards SIGTERM to the bridge', async () => {
  writeFileSync(marker, '');
  const run = start();
  await run.printed('up');
  expect(existsSync(marker)).toBe(false);
  child.kill('SIGTERM');
  await run.printed('stopped');
  expect(await run.exited).toBe(0);
});
