/**
 * Signals for the child and the processes below it: a signal sent to a runner alone does not reach
 * what it started when the runner ends without passing it on (`bun run --parallel` and `--filter`,
 * Bun 1.4.5).
 */

import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import process, { platform, stderr } from 'node:process';

/** Pid and parent pid of a process. */
export type ProcessEntry = readonly [pid: number, parent: number];

/** Reads the output of `ps -o pid=,ppid=`, one process a line; lines of anything else are left out. */
export function parseProcessTable(text: string): ProcessEntry[] {
  return text
    .split('\n')
    .map(line => line.trim().split(/\s+/).map(Number))
    .filter(
      (fields): fields is [number, number] => fields.length === 2 && fields.every(Number.isInteger)
    )
    .map(([pid, parent]) => [pid, parent] as const);
}

/** The processes below `root`, each before those it started. */
export function descendantsOf(root: number, table: readonly ProcessEntry[]): number[] {
  const below = (pid: number, seen: ReadonlySet<number>): number[] =>
    table
      .filter(([child, parent]) => parent === pid && !seen.has(child))
      .flatMap(([child]) => [child, ...below(child, new Set([...seen, child]))]);
  return below(root, new Set([root]));
}

/** The process table of the system; none where `ps` fails or hangs. */
export function readProcessTable(): ProcessEntry[] | undefined {
  try {
    return parseProcessTable(
      execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      })
    );
  } catch {
    return undefined;
  }
}

let warned = false;

/**
 * Hands `signal` to `child`; a `SIGTERM` or `SIGHUP` reaches the processes below it as well, once
 * the child is gone (not on Windows). The child decides when to go away, and a runner passing the
 * signal on is not doubled: only those left behind get it, read before the child ends, as they move
 * to another parent then. `SIGINT` goes to the child alone, Ctrl-C reaches every process of the
 * terminal's job anyway.
 */
export function forwardSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  // the pid of a child gone may belong to another process already
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (signal === 'SIGINT' || platform === 'win32' || child.pid === undefined) {
    child.kill(signal);
    return;
  }
  const table = readProcessTable();
  if (table === undefined && !warned) {
    warned = true;
    stderr.write(`logbox: ps failed, ${signal} reaches the child only\n`);
  }
  const below = descendantsOf(child.pid, table ?? []);
  child.kill(signal);
  child.once('exit', () =>
    below.forEach(pid => {
      try {
        process.kill(pid, signal);
      } catch {
        // gone with the child
      }
    })
  );
}
