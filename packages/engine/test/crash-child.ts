// Child engine for crash.test.ts: started and SIGKILLed repeatedly.
import { testChat } from './kit/index.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { startEngine } from '../src/index.ts';
import { LEASE_MS, SlowProvider } from './crash-fixture.ts';

const [dbFile, dataDir, marker, origin] = process.argv.slice(2) as [string, string, string, string];
const engine = await startEngine({
  dbFile,
  dataDir,
  port: 0,
  leaseMs: LEASE_MS,
  providers: () => new SlowProvider(marker),
  env: {},
  // Durability is under test, not the sandbox (#316 S5: always on, test harnesses opt out): the command step writes its marker in the data dir, which the sandbox denies.
  sandbox: { enabled: false },
  // A command step (#273) clones a local bare repo standing in for GitHub.
  workflowCommand: { clone: async (_repo, dir) => void execFileSync('git', ['clone', '-q', origin, dir]) },
  memoryReview: false,
  projects: { clone: async (_repo, dir) => void mkdirSync(dir, { recursive: true }) },
});
if (!engine.db.prepare("SELECT 1 FROM projects WHERE id = 'home'").get()) {
  engine.projects.create({ name: 'Home', repo: null });
  engine.settings.update({ defaultModel: 'sonnet' });
  // A one-shot time trigger (#170) due half a second from now: whatever the kills, it fires once, and its step makes
  // one chat (a new chat each run).
  engine.workflows.createOneStep({ modelId: 'sonnet', title: 'Once', prompt: 'Look at the backups', kind: 'at', at: new Date(Date.now() + 500).toISOString(), createCard: true, projectId: 'home' }, 'user');
  for (let i = 0; i < 3; i++) {
    const card = await testChat(engine, { project: 'home', title: `crash ${i}` });
    engine.kanban.appendMessage(card.id, 'user', 'user', [{ type: 'text', text: 'go' }]);
    engine.runner.wake(card.id);
  }
  // A waiting run (#261, #423): a Wait step for Master's reply in a chat, killed and restarted 50 times while it waits.
  const waiting = await testChat(engine, { project: 'home', title: 'waiting' });
  const w = engine.workflows.create(
    {
      name: 'Wait',
      projectId: 'home',
      nodes: [
        { id: 'trigger', kind: 'trigger', x: 0, y: 0, config: { kind: 'manual' } },
        { id: 'w', kind: 'wait', x: 0, y: 0, config: { for: 'reply', limitMin: 600 } },
        { id: 'n', kind: 'action', x: 0, y: 0, config: { do: 'notify', text: 'Master answered' } },
      ],
      edges: [
        { from: 'trigger', exit: 'start', to: 'w' },
        { from: 'w', exit: 'event', to: 'n' },
      ],
    },
    'user',
  );
  engine.workflows.runNow(w.id, { chat: waiting.id });
  // A command step killed at a random instant (#273): it runs at most once by itself, never again after a cut.
  const p = engine.projects.create({ name: 'Crash', repo: 'crash/crash' });
  const c = engine.workflows.create(
    {
      name: 'Command',
      projectId: p.id,
      nodes: [
        { id: 'trigger', kind: 'trigger', x: 0, y: 0, config: { kind: 'manual' } },
        { id: 'c', kind: 'action', x: 0, y: 0, config: { do: 'command', title: 'Count', command: `echo ran >> "${dataDir}/command-runs"; sleep 0.3 # ${marker}`, secrets: [], limitMin: 5 } },
      ],
      edges: [{ from: 'trigger', exit: 'start', to: 'c' }],
    },
    'user',
  );
  engine.workflows.runNow(c.id);
}
// Triggers fired and step chats made at a random instant too: the kill may come before, during or after.
setTimeout(() => engine.workflows.start(5), Math.random() * 300);
process.stdout.write('ready\n');
