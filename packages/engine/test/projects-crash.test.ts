import { describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startEngine } from '../src/index.ts';
import { spawnClone } from '../src/projects.ts';
import { expectNoProcessLeft } from './kit/index.ts';
import { LEASE_MS, SlowProvider } from './crash-fixture.ts';

/**
 * #218, #560 — a SIGKILL during the clone of a repo project's chat checkout, repeated at random instants, then a last
 * engine that must find it whole (design §6, §17). `CRASH_KILLS=n` shortens it (default 20).
 */
const KILLS = Number(process.env.CRASH_KILLS ?? 20);
const child = join(import.meta.dirname, 'projects-crash-child.ts');

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: GIT_ENV, stdio: 'pipe' });
function remote(): string {
  const remotes = mkdtempSync(join(tmpdir(), 'atlas-remotes-'));
  const work = mkdtempSync(join(tmpdir(), 'atlas-src-'));
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'README.md'), 'datinel readme\n');
  writeFileSync(join(work, 'CLAUDE.md'), 'DATINEL-RULES\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  mkdirSync(join(remotes, 'datinel'), { recursive: true });
  git(remotes, 'clone', '-q', '--bare', work, 'datinel/datinel.git');
  return remotes;
}

/** Start the child, wait until it has said `after`, then kill it a random time later. */
function runChild(dbFile: string, dataDir: string, marker: string, remotes: string, after: string, window: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', child, dbFile, dataDir, marker, remotes], { stdio: ['ignore', 'pipe', 'inherit'] });
    let killed = false;
    p.stdout.on('data', (d: Buffer) => {
      if (killed || !d.toString().includes(after)) return;
      killed = true;
      setTimeout(() => p.kill('SIGKILL'), Math.random() * window);
    });
    p.on('exit', () => resolve());
    p.on('error', reject);
  });
}

describe('projects survive a kill (#218)', () => {
  it(`a kill in the middle of a clone, ${KILLS} times: the last engine has the checkout once, whole, with no half folder`, async (ctx) => {
    const remotes = remote();
    const dataDir = mkdtempSync(join(tmpdir(), 'atlas-pcrash-'));
    const dbFile = join(dataDir, 'atlas.db');
    const marker = 'atlas-pcrash-' + randomUUID().slice(0, 8);
    for (let i = 0; i < KILLS; i++) await runChild(dbFile, dataDir, marker, remotes, 'ready', 250);

    const cloned: string[] = [];
    const engine = await startEngine({
      dbFile,
      dataDir,
      port: 0,
      leaseMs: LEASE_MS,
      providers: () => new SlowProvider(marker),
      env: {},
      manageLocal: false,
      projects: {
        clone: (repo, dir, o) => {
          cloned.push(dir);
          return spawnClone('git', ['clone', '--quiet', join(remotes, `${repo}.git`), dir], o);
        },
      },
    });
    try {
      const ws = await engine.projects.chatCheckout('datinel');
      expect(ws).toBe(join(dataDir, 'projects', 'datinel', 'chat')); // #245: clones live outside every workdir
      expect(readFileSync(join(ws, 'README.md'), 'utf8')).toBe('datinel readme\n');
      expect(existsSync(join(ws, 'partial.txt'))).toBe(false); // the partial folder of a killed clone is never the checkout
      expect(git(ws, 'status', '--porcelain').toString()).toBe('');
      expect(existsSync(`${ws}.cloning`)).toBe(false);
      expect(readdirSync(join(dataDir, 'projects', 'datinel')).filter((f) => f.endsWith('.cloning'))).toEqual([]);
      // Cloned at most once by the last engine (none if a child had finished it), and a second ask reuses it.
      expect(cloned.length).toBeLessThanOrEqual(1);
      expect(await engine.projects.chatCheckout('datinel')).toBe(ws);
      expect(cloned.length).toBeLessThanOrEqual(1);
    } finally {
      await engine.stop();
    }
    expectNoProcessLeft(marker, ctx);
  }, 180_000);
});
