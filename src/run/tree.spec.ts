// Runtime-agnostic test: runs under both `bun test` and `node --test`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process, { execPath, platform } from 'node:process';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { descendantsOf, forwardSignal, parseProcessTable, readProcessTable } from './tree.js';

describe('parseProcessTable', () => {
  test('reads pid and parent pid of each line, padded as ps pads them', () => {
    assert.deepEqual(parseProcessTable('    1     0\n  412     1\n\n  413   412\n'), [
      [1, 0],
      [412, 1],
      [413, 412],
    ]);
  });

  test('leaves out lines of anything else', () => {
    assert.deepEqual(parseProcessTable('  PID  PPID\nnoise\n  7  1\n'), [[7, 1]]);
  });
});

describe('descendantsOf', () => {
  const table = [
    [1, 0],
    [10, 1],
    [11, 10],
    [12, 10],
    [13, 11],
    [20, 1],
  ] as const;

  test('finds every process below, each before those it started', () => {
    assert.deepEqual(descendantsOf(10, table), [11, 13, 12]);
  });

  test('finds none below a process without children', () => {
    assert.deepEqual(descendantsOf(20, table), []);
  });

  test('stops at a process met before', () => {
    assert.deepEqual(
      descendantsOf(5, [
        [6, 5],
        [5, 6],
      ]),
      [6]
    );
  });
});

// a process that reports each TERM and leaves a moment after the first, like a script cleaning up
const SCRIPT = `
  process.on('SIGTERM', () => {
    process.stdout.write('TERM\\n');
    setTimeout(() => process.exit(0), 300);
  });
  process.stdout.write('ready ' + process.pid + '\\n');
  setInterval(() => {}, 1000);
`;

// a runner starting the script, which on TERM either ends right away (leaving the script behind) or
// passes it on and waits for the script
const runner = (passesOn: boolean): string => `
  const script = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(SCRIPT)}], {
    stdio: ['ignore', 'inherit', 'ignore'],
  });
  ${passesOn ? "process.on('SIGTERM', () => { script.kill('SIGTERM'); script.on('exit', () => process.exit(0)); });" : ''}
  setInterval(() => {}, 1000);
`;

const within = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    sleep(ms, undefined, { ref: false }).then(() =>
      Promise.reject(new Error(`no end within ${ms} ms`))
    ),
  ]);

/** Sends TERM to a runner once its script is up; the TERM lines the script wrote. */
async function terminate(passesOn: boolean): Promise<string[]> {
  // the script shares the runner's stdout, so 'close' waits for both to be gone
  const child = spawn(execPath, ['-e', runner(passesOn)], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  const ready = new Promise<void>(resolve =>
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('ready')) {
        resolve();
      }
    })
  );
  try {
    await within(ready, 5000);
    forwardSignal(child, 'SIGTERM');
    await within(once(child, 'close'), 5000);
    return out.split('\n').filter(line => line === 'TERM');
  } finally {
    const script = Number(/ready (\d+)/.exec(out)?.[1]);
    [child.pid, script]
      .filter((pid): pid is number => Number.isInteger(pid))
      .forEach(pid => {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      });
  }
}

describe(
  'forwardSignal',
  { skip: platform === 'win32' || readProcessTable() === undefined },
  () => {
    test('reaches the script a runner leaves behind', async () => {
      assert.deepEqual(await terminate(false), ['TERM']);
    });

    test('does not double the signal a runner passes on', async () => {
      assert.deepEqual(await terminate(true), ['TERM']);
    });

    test('leaves the pid of a child gone alone', async () => {
      const child = spawn(execPath, ['-e', ''], { stdio: 'ignore' });
      await once(child, 'exit');
      child.kill = () => assert.fail('signalled a child gone');
      forwardSignal(child, 'SIGTERM');
    });
  }
);
