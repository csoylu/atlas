// Child engine for tree-crash.test.ts (#542): started and SIGKILLed repeatedly while a chat starts two sub-agents, they
// run, and their results go up. A start with `fresh` = 1 opens a new parent chat (its id added to a file) and wakes it,
// so the kills keep landing in a tree's life (spawn, child runs, delivery), not after every tree finished.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startEngine } from '../src/index.ts';
import { LEASE_MS } from './crash-fixture.ts';
import { PARENT, TreeProvider } from './tree-crash-fixture.ts';

const [dbFile, dataDir, marker, fresh] = process.argv.slice(2) as [string, string, string, string];
const engine = await startEngine({
  dbFile,
  dataDir,
  port: 0,
  dispatch: false,
  leaseMs: LEASE_MS,
  providers: () => new TreeProvider(marker),
  env: {},
  sandbox: { enabled: false },
  memoryReview: false,
  manageLocal: false,
});
const idFile = join(dataDir, 'parent-chats');
if (fresh === '1') {
  const chat = engine.kanban.newChat('atlas');
  engine.kanban.appendMessage(chat.id, 'user', 'user', [{ type: 'text', text: `${PARENT}: start the jobs` }]);
  engine.runner.wake(chat.id, { kind: 'chat' });
  appendFileSync(idFile, chat.id + '\n');
}
process.stdout.write(`ready ${readFileSync(idFile, 'utf8').trim().split('\n').length}\n`);
