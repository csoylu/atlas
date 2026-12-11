// Child engine for projects-crash.test.ts (#218, #560): started and SIGKILLed repeatedly in the middle of the clone of
// a repo project's checkout (the one its chats make their worktrees from). The clone writes into its folder, waits a
// random time and then runs the real `git clone` from a local bare repo.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { startEngine } from '../src/index.ts';
import { spawnClone, type CloneRun } from '../src/projects.ts';
import { LEASE_MS, SlowProvider } from './crash-fixture.ts';

const [dbFile, dataDir, marker, remotes] = process.argv.slice(2) as [string, string, string, string];

/** The real clone, started after a random pause with a partial folder already on disk (what a kill leaves behind). */
const slowClone: CloneRun = async (repo, dir, o) => {
  execFileSync('mkdir', ['-p', dir]);
  execFileSync('sh', ['-c', `echo partial > '${join(dir, 'partial.txt')}'`]);
  await new Promise((r) => setTimeout(r, Math.random() * 300));
  o.signal.throwIfAborted();
  execFileSync('rm', ['-rf', dir]);
  return spawnClone('git', ['clone', '--progress', join(remotes, `${repo}.git`), dir], o);
};

const engine = await startEngine({ dbFile, dataDir, port: 0, leaseMs: LEASE_MS, providers: () => new SlowProvider(marker), env: {}, manageLocal: false, sandbox: { enabled: false }, projects: { clone: slowClone } });
if (!engine.projects.list().some((p) => p.id === 'datinel')) engine.projects.create({ name: 'Datinel', repo: 'datinel/datinel' });
process.stdout.write('ready\n');
engine.projects.chatCheckout('datinel').catch((e: unknown) => console.error('clone:', e instanceof Error ? e.message : e));
