// A throwaway Atlas for `ui:check` (#314): a real engine (dispatch off, no model, no GitHub) on a seeded database in
// $TMPDIR, serving the built UI. It prints `PORT <n>` once it is up and removes its data when it is stopped.
//
//   node --import tsx scripts/ui-check/engine.ts [--ui packages/ui/dist]
//
// Why not the running app: agent commands run in a sandbox (#298) that cannot reach the live engine, its database or
// the shared /tmp. The seed stands in for live data: four agents, one chat with a long mixed history, tasks in
// every board column with short and very long titles and one long brief, documents of every kind, memories, a second
// folder. What it cannot stand in for: the live volume (hundreds of tasks, long real titles and messages), real model
// names and plan accounts, other projects, schedules, a real chat history; ui-check's own fixtures (pins, reports,
// tool rows, the Datinel project, workflows, secrets) are added on top in both cases. Compare a run with live data
// by running ui-check against it on Master's Mac (`--port N`, outside the sandbox); this file says what differs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startEngine } from '../../packages/engine/src/index.ts';
import { FakeProvider } from '../../packages/engine/src/providers/fake.ts';
import { reviewGraph, reviewWorkflowOf } from '../../packages/engine/src/reviewFlow.ts';
import { CHAT_AGENT, type ContentBlock } from '@atlas/shared';

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const uiDir = resolve(arg('ui') ?? join(import.meta.dirname, '..', '..', 'packages', 'ui', 'dist'));
const dataDir = mkdtempSync(join(tmpdir(), 'atlas-ui-check-data-'));
mkdirSync(join(dataDir, 'workspaces', 'atlas'), { recursive: true });
const noGitHub = async () => {
  throw new Error('no GitHub in ui-check');
};
const engine = await startEngine({
  dbFile: join(dataDir, 'atlas.db'),
  dataDir,
  port: 0,
  uiDir,
  providers: () => new FakeProvider([]),
  manageLocal: false,
  memoryReview: false,
  dispatch: false, // no runs, no schedules
  env: {},
  sandbox: { enabled: false }, // no agent commands here; inside an agent's sandbox a nested one cannot start (#316)
  prs: { read: noGitHub, intervalMs: false },
  projects: { clone: noGitHub },
  // The desktop Mac notifier with a failure (#350): Settings → Appearance shows its longest rows.
  notifier: { status: () => ({ by: 'osascript', error: 'osascript exited with code 1: execution error: Not authorized to send Apple events to System Events. (-1743)' }) },
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await engine.stop().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(s, stop);
// The parent holds our stdin: when it dies (even killed), the pipe closes and the data dir goes with us.
process.stdin.on('end', stop).on('error', stop).resume();

const api = engine.url + '/api';
const json = { 'content-type': 'application/json' };
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(api + path, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`seed ${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : ((await r.json()) as any);
};
const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
/** A `size`² PNG: a blue disc on a light square. */
function png(size: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(t.length + 8);
    out.writeUInt32BE(data.length, 0);
    t.copy(out, 4);
    out.writeUInt32BE(crc(t), t.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8; // 8 bits, RGB
  head[9] = 2;
  const rows = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const inDisc = (x - size / 2) ** 2 + (y - size / 2) ** 2 < (size * 0.35) ** 2;
      rows.set(inDisc ? [0x55, 0x66, 0xcc] : [0xee, 0xee, 0xff], y * (size * 3 + 1) + 1 + x * 3);
    }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

// Past the first-run welcome sheet (it would cover the UI).
await call('PATCH', '/settings', { userName: 'Master', userAbout: 'Software engineer at a crypto data company.' });
for (const [id, role] of [
  ['munih', 'You are munih, a product engineer. You build features end to end, small and tested.'],
  ['paris', 'You are paris, a product designer. You make mockups and check the built UI with screenshots.'],
  ['zurich', 'You are zurich, the QA lead. You review pull requests, run the checks and report what you see.'],
]) await call('POST', '/agents', { id, rolePrompt: role, modelId: 'sonnet' });

// The one chat the screens test: a long history of mixed content (prose, a list, a table, code, a long unbroken word). Its
// first message is the chat title, long on purpose (#323: it truncates before the « N tasks » chip).
const chat = await call('POST', '/agents/atlas/chats');
const LONG_WORD = 'a_very_long_unbroken_identifier_that_must_wrap_or_scroll_instead_of_widening_the_page_'.repeat(2);
const turns: [string, string][] = [
  ['Can you give me the status of the release work?', 'Three tasks are in review, two are blocked on a question, and the rest are ready. The blocked ones need a decision from you.'],
  ['What is blocking the updater?', '## Updater\n\nThe installer needs a signed build. Steps left:\n\n- Sign the dmg\n- Upload it to the release\n- Check the update badge in Settings → About\n\nOnce signed, the badge appears within a minute.'],
  ['Show me the open tasks by owner.', '| Owner | Open | Blocked |\n| --- | --- | --- |\n| atlas | 4 | 1 |\n| munih | 7 | 0 |\n| paris | 3 | 1 |\n| zurich | 2 | 0 |\n\nmunih has the most open work.'],
  ['Which command runs the checks?', 'Run it from the clone:\n\n```sh\nnpm ci\nnpm run typecheck && npm test\nnpm run build && npm run ui:check\n```\n\nThe last step takes about 75 seconds.'],
  ['The log shows a long identifier, how does it look?', `The identifier is \`${LONG_WORD}\` and it has to stay inside the message.`],
  ...Array.from({ length: 10 }, (_, i): [string, string] => [`Question ${i + 1}: what changed in step ${i + 1}?`, `Step ${i + 1} changed the ${['board', 'inbox', 'library', 'settings', 'chat'][i % 5]} layout and its tests. Nothing else moved, and the check at four widths passed.`]),
];
// A picture in atlas's workspace and a reply linking to it (#339: the link opens it in the side panel).
writeFileSync(join(dataDir, 'workspaces', 'atlas', 'avatar.png'), png(160));
turns.push(['Show me the avatar.', 'Here it is: [avatar.png](/api/files/atlas/avatar.png).']);
for (const [q, a] of turns) {
  engine.kanban.appendMessage(chat.id, 'user', 'user', text(q));
  engine.kanban.appendMessage(chat.id, 'assistant', 'atlas', text(a));
}
await call('POST', '/agents/zurich/chats').then((c) => {
  engine.kanban.appendMessage(c.id, 'user', 'user', text('Review the latest PR.'));
  engine.kanban.appendMessage(c.id, 'assistant', 'zurich', text('Reviewed: CI green, the change list matches the task. One question on the changelog line.'));
});

// Tasks in every column; the longest brief is the one the side panel and the modal show.
const BRIEF = '## Goal\n\n' + Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: describe what the screen shows, what the user does, and what must not happen at 390 px.`).join('\n\n') + '\n\n## Done when\n\n' + Array.from({ length: 8 }, (_, i) => `- Check ${i + 1} passes at four widths`).join('\n');
const tasks: [string, string, string, string][] = [
  ['Triage the incoming bug reports', 'triage', '', ''],
  ['Write the release notes', 'todo', 'Short brief.', ''],
  ['Pick a storage layout for documents', 'ready', BRIEF, 'atlas'],
  ['Fix the sidebar scroll on phones', 'ready', 'The sidebar jumps when the keyboard opens.', 'munih'],
  ['Mockup for the Workspaces settings page', 'ready', 'Three states: sandbox ok, unavailable, change pending.', 'paris'],
  ['Review the pull request for the network levels', 'ready', 'Check the matrix on Mac.', 'zurich'],
  ['A very long task title that must end in an ellipsis instead of pushing the layout wider than the screen it is shown on', 'ready', 'Long title, short brief.', 'atlas'],
  ['Old export format', 'closed', 'Dropped.', ''],
  ['Ship the dark theme', 'done', 'Done and released.', 'paris'],
];
for (const [title, status, body, assignee] of tasks) await call('POST', '/cards', { title, status, body, ...(assignee ? { assignee } : {}) });

// Messages between agents (#441): paris's task asks zurich (answered) and munih (waiting), and gets a task message
// from munih's task (read). The screens chat-amsg (paris's task: the sent lines, the answer, the received card) and
// chat-amsg-in (zurich's chat: the received card and « Sent back ») show them.
{
  const all = engine.kanban.list();
  const byTitle = (t: string) => all.find((c) => c.title.startsWith(t))!;
  const mock = byTitle('Mockup for the Workspaces');
  const fix = byTitle('Fix the sidebar scroll');
  const k = engine.kanban;
  const use = (id: string, name: string, input: unknown): ContentBlock => ({ type: 'tool_use', id, name, input });
  const result = (id: string, content: string): ContentBlock => ({ type: 'tool_result', tool_use_id: id, content });
  k.appendMessage(mock.id, 'user', 'user', text('Make the mockup for the Workspaces settings page: the three states.'));
  const ask = 'Which sandbox states can the Workspaces page show today?\n\nI need the exact list before I draw the three states: **ok**, **unavailable**, and what a change pending looks like.';
  k.appendMessage(mock.id, 'assistant', 'paris', [...text('I check the states with zurich first.'), use('tu_amsg_ask', 'agent_message', { agent: 'zurich', text: ask })]);
  k.appendMessage(mock.id, 'user', 'tool', [result('tu_amsg_ask', 'message sent to @zurich (its main chat); its answer will come back here')]);
  const zchat = k.sendAgentMessage('paris', mock.id, 'zurich', ask, 'tu_amsg_ask');
  const answer = 'Three states today: **ok** (the sandbox runs), **unavailable** (no Seatbelt or bwrap: commands are refused), and **change pending** (a new network level waits for the next run). Nothing else is reachable from the UI.';
  k.appendMessage(zchat.id, 'assistant', 'zurich', text(answer));
  const row = k.pendingAgentMessages().find((m) => m.toCard === zchat.id)!;
  k.replyAgentMessage(row.id, `reply from @zurich: ${answer}`);
  const fixRef = k.ref(fix.id);
  const note = 'The sidebar fix changes the settings nav height on phones: keep the Workspaces page header to one row.';
  k.appendMessage(fix.id, 'assistant', 'munih', [use('tu_amsg_note', 'task_message', { id: k.ref(mock.id), text: note })]);
  k.appendMessage(fix.id, 'user', 'tool', [result('tu_amsg_note', `message posted on ${k.ref(mock.id)}`)]);
  k.sendTaskMessage('munih', fix.id, mock.id, note, 'tu_amsg_note');
  const seen = k.messages(mock.id).at(-1)!.seq;
  const q = 'Does the phone nav keep the page title in one row, or does it wrap under the tabs?';
  k.appendMessage(mock.id, 'assistant', 'paris', [...text(`Noted for ${fixRef}: the header stays one row. One more check with munih.`), use('tu_amsg_q', 'agent_message', { agent: 'munih', text: q })], seen);
  k.appendMessage(mock.id, 'user', 'tool', [result('tu_amsg_q', 'message sent to @munih (its main chat); its answer will come back here')]);
  k.sendAgentMessage('paris', mock.id, 'munih', q, 'tu_amsg_q');
}

// The chat tree (#543): a chat of atlas that started five sub-agent chats in every state (working with a grandchild,
// done with its result, failed, stopped, queued) and got one message up from the working one. The rows are what the
// engine (#542, children.ts) stores: chat_children links, runs, a running tool call, the notes in the parent. The
// screens chat-tree (the parent: cards, dock, Stop all) and chat-tree-kid (a child: breadcrumb, « Started by ») show it.
{
  const k = engine.kanban;
  const db = engine.db;
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const use = (id: string, name: string, input: unknown): ContentBlock => ({ type: 'tool_use', id, name, input });
  const result = (id: string, content: string): ContentBlock => ({ type: 'tool_result', tool_use_id: id, content });
  const parent = await call('POST', '/agents/atlas/chats');
  k.renameChat(parent.id, 'Release checks for v0.42');
  k.appendMessage(parent.id, 'user', 'user', text('Run the release checks in parallel: tests, the kill/restart check, the screenshots, the changelog.'));
  const kids: { title: string; state: 'working' | 'done' | 'failed' | 'stopped' | 'queued'; reply?: string }[] = [
    { title: 'Kill/restart test', state: 'working' },
    { title: 'Screenshots at 390 px', state: 'done', reply: 'All 14 screens pass at 1440 and 390 px, both themes. One label was cut on the phone board; fixed and pushed on the branch.' },
    { title: 'Changelog check', state: 'failed' },
    { title: 'Bundle size report', state: 'stopped' },
    { title: 'Dependency audit', state: 'queued' },
  ];
  const made = kids.map((x) => ({ ...x, card: k.insertChildChat('atlas', 'atlas', null, 'atlas') }));
  const link = db.prepare("INSERT INTO chat_children (chat_id, parent_id, depth, workspace_state, tool_use_id, created_at) VALUES (?, ?, ?, 'ready', ?, ?)");
  // A running row is owned by another engine with a lease a day ahead: this one's sweep (run/lease.ts) never takes it back.
  const lease = new Date(Date.now() + 86_400_000).toISOString();
  const run = db.prepare(`INSERT INTO runs (id, card_id, agent_id, status, error, started_at, ended_at, owner, lease_until) VALUES (?, ?, ?, ?, ?, ?, ?, 'ui-check-fixture', '${lease}')`);
  made.forEach((x, i) => {
    k.renameChat(x.card.id, x.title);
    link.run(x.card.id, parent.id, 1, `tu_tree_${i}`, at(20 - i));
  });
  k.appendMessage(parent.id, 'assistant', 'atlas', [
    ...text('I start one sub-agent per check; their results come back here.'),
    ...made.map((x, i) => use(`tu_tree_${i}`, 'agent_run', { prompt: `${x.title}: run it and report.` })),
  ]);
  k.appendMessage(parent.id, 'user', 'tool', made.map((x, i) => result(`tu_tree_${i}`, `started sub-agent chat ${x.card.id} ("${x.title}", depth 1). Its result comes back here as a note and wakes you: end your turn now unless you have other work.`)));
  const label = (x: (typeof made)[number]) => `Sub-agent chat [${x.title}](#/chat/${x.card.id}) (${x.card.id})`;
  for (const [i, x] of made.entries()) {
    k.appendMessage(x.card.id, 'user', 'atlas', text(`${x.title}: run it and report.`));
    if (x.state === 'queued') continue;
    const status = x.state === 'working' ? 'running' : x.state === 'failed' ? 'failed' : x.state === 'stopped' ? 'stopped' : 'done';
    run.run(`r_tree_${i}`, x.card.id, 'atlas', status, x.state === 'failed' ? 'the model returned 529 (overloaded) three times' : null, at(18 - i), x.state === 'working' ? null : at(4 - i / 2));
    if (x.reply) k.appendMessage(x.card.id, 'assistant', 'atlas', text(x.reply));
  }
  // The working child: a running shell step, a grandchild that works too, and a message up.
  const w = made[0]!;
  db.prepare("INSERT INTO tool_calls (run_id, tool_use_id, name, input, status, started_at) VALUES ('r_tree_0', 'tu_tree_sh', 'shell', ?, 'running', ?)").run(JSON.stringify({ command: 'npm run test:full -- restart' }), at(1));
  const g = k.insertChildChat('atlas', 'atlas', null, 'atlas');
  k.renameChat(g.id, 'Lease expiry case');
  link.run(g.id, w.card.id, 2, 'tu_tree_g', at(6));
  run.run('r_tree_g', g.id, 'atlas', 'running', null, at(6), null);
  k.appendMessage(parent.id, 'user', 'system', text(`${label(w)} writes (answer with agent_run, chat: "${w.card.id}"):\n\nThe store suite is green; now the 50-kill run on the kanban and the scheduler.`));
  k.appendMessage(parent.id, 'user', 'system', text(`${label(made[1]!)} finished its turn. Its result:\n\n${made[1]!.reply}`));
  k.appendMessage(parent.id, 'user', 'system', text(`${label(made[2]!)} failed: the model returned 529 (overloaded) three times. Continue it with agent_run (chat: "${made[2]!.card.id}"), or start another.`));

  // #544: the done child linked its PR (CI green, QA validated: Accept is live) with its tests; a sixth child asked
  // Master with ask_user (« waits for you »: the question, its artifact, the options) and is in Inbox → Needs you.
  db.prepare(
    `INSERT INTO card_prs (card_id, repo, number, url, linked_at, branch, base, head_sha, state, mergeable, ci, qa, qa_description, checked_at, additions, deletions, changed_files, tests)
     VALUES (?, 'csoylu/atlas', 195, 'https://github.com/csoylu/atlas/pull/195', ?, 'fix/539-browser-pane', 'main', ?, 'open', 1, 'success', 'success', 'zurich: validated', ?, 94, 9, 5, '22 passed · browserTools.test.ts')`,
  ).run(made[1]!.card.id, at(5), 'a'.repeat(40), at(1));
  const asker = k.insertChildChat('atlas', 'atlas', null, 'atlas');
  k.renameChat(asker.id, 'Mockup: release notes page');
  link.run(asker.id, parent.id, 1, 'tu_tree_ask', at(3));
  k.appendMessage(parent.id, 'assistant', 'atlas', [use('tu_tree_ask', 'agent_run', { prompt: 'Mockup: release notes page. Draw it and ask Master.' })]);
  k.appendMessage(parent.id, 'user', 'tool', [result('tu_tree_ask', `started sub-agent chat ${asker.id} ("Mockup: release notes page", depth 1). Its result comes back here as a note and wakes you: end your turn now unless you have other work.`)]);
  k.appendMessage(asker.id, 'user', 'atlas', text('Mockup: release notes page. Draw it and ask Master.'));
  run.run('r_tree_ask', asker.id, 'atlas', 'done', null, at(3), at(2));
  const mock = engine.documents.create('atlas', { kind: 'html', title: 'Release notes page', content: '<!doctype html><title>Release notes</title><body><h1>Release notes</h1></body>' }, 'atlas');
  db.prepare("INSERT INTO chat_asks (chat_id, question, options, doc_id, tool_use_id, at) VALUES (?, ?, ?, ?, 'tu_ask_fixture', ?)").run(
    asker.id,
    'The mockup is ready: one page per release, newest first, each entry with its task link. Build it as shown?',
    JSON.stringify(['OK, build it', 'Changes…']),
    mock.id,
    at(2),
  );

  // #549: the done child's PR went through Atlas's Review workflow, set to merge « after Master's Accept »: zurich
  // reviewed it in a review chat under it (« Review · PR 195 », its line on the child's card, its row in the sidebar),
  // and the merge step waits for Master (Inbox → Needs you: the accept item; Workflows: « Waiting for your Accept »).
  const built = made[1]!.card.id;
  const rc = k.insertChildChat('zurich', 'atlas', null, 'workflow:fixture');
  k.renameChat(rc.id, 'Review · PR 195');
  db.prepare("INSERT INTO chat_children (chat_id, parent_id, depth, workspace_state, review_pr, created_at) VALUES (?, ?, 2, 'ready', ?, ?)").run(rc.id, built, 'https://github.com/csoylu/atlas/pull/195', at(4));
  k.appendMessage(rc.id, 'user', 'workflow', text('Review https://github.com/csoylu/atlas/pull/195. Check it the way the project says (its CLAUDE.md), then give your verdict with pr_validate.'));
  k.appendMessage(rc.id, 'assistant', 'zurich', text('Validated: 22 tests pass, the 390 px screens match, no conflict.'));
  run.run('r_tree_rc', rc.id, 'zurich', 'done', null, at(4), at(2));
  const wid = reviewWorkflowOf(db, 'atlas')?.id ?? engine.workflows.createReview('atlas');
  const rg = reviewGraph({ reviewer: 'zurich', other: 'atlas' });
  const rev = engine.workflows.get(wid).revision;
  engine.workflows.saveGraph(wid, { revision: rev, nodes: rg.nodes.map((n) => (n.id === 'merge' ? { ...n, config: { ...n.config, when: 'accept' } } : n)) as typeof rg.nodes, edges: rg.edges }, 'user');
  db.prepare("INSERT INTO workflow_runs (id, workflow_id, number, state, trigger, started_at, subject_card, subject_pr, event, context) VALUES ('wr_fixture_acc', ?, 1, 'waiting', 'task', ?, ?, ?, 'review_requested', ?)").run(
    wid,
    at(6),
    built,
    'https://github.com/csoylu/atlas/pull/195',
    JSON.stringify({ depth: 0, fields: { 'pr.url': 'https://github.com/csoylu/atlas/pull/195', 'pr.number': '195', 'pr.ci': 'success', 'pr.conflict': 'no', 'project.id': 'atlas', 'project.name': 'Atlas' } }),
  );
  const step = db.prepare("INSERT INTO workflow_run_steps (run_id, node_id, kind, round, state, exit, card_id, summary, started_at, ended_at, data) VALUES ('wr_fixture_acc', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)");
  step.run('trigger', 'trigger', 'done', 'start', null, 'task event « review_requested » on chat « Screenshots at 390 px »', at(6), at(6), null);
  step.run('ci', 'wait', 'done', 'event', null, 'CI finished: success', at(6), at(5), null);
  step.run('checks', 'condition', 'done', 'yes', null, 'pr.ci is not failure, pr.conflict is not yes', at(5), at(5), null);
  step.run('own', 'condition', 'done', 'yes', null, 'task.assignee is not zurich', at(5), at(5), null);
  step.run('review', 'agent', 'done', 'approved', rc.id, '@zurich on PR #195: 22 tests pass, the 390 px screens match, no conflict', at(4), at(2), JSON.stringify({ chat: rc.id, verdictSha: 'a'.repeat(40) }));
  step.run('merge', 'action', 'waiting', null, null, null, at(2), null, JSON.stringify({ repo: 'csoylu/atlas', number: 195, url: 'https://github.com/csoylu/atlas/pull/195', sha: 'a'.repeat(40), accept: true }));
  // A task's PR whose run waits at « CI finished on the PR »: it says « Waiting », not « Waiting for you » (#549).
  const task = db.prepare("SELECT id FROM cards WHERE board != 'direct' ORDER BY created_at LIMIT 1").pluck().get() as string;
  db.prepare("INSERT INTO workflow_runs (id, workflow_id, number, state, trigger, started_at, subject_card, subject_pr, event, context) VALUES ('wr_fixture_ci', ?, 2, 'waiting', 'task', ?, ?, ?, 'review_requested', ?)").run(
    wid,
    at(1),
    task,
    'https://github.com/csoylu/atlas/pull/196',
    JSON.stringify({ depth: 0, fields: { 'pr.url': 'https://github.com/csoylu/atlas/pull/196', 'pr.number': '196', 'project.id': 'atlas', 'project.name': 'Atlas' } }),
  );
  db.prepare("INSERT INTO workflow_run_steps (run_id, node_id, kind, round, state, exit, card_id, summary, started_at, ended_at, deadline_at) VALUES ('wr_fixture_ci', ?, ?, 1, ?, ?, NULL, ?, ?, ?, ?)").run('trigger', 'trigger', 'done', 'start', 'review requested', at(1), at(1), null);
  db.prepare("INSERT INTO workflow_run_steps (run_id, node_id, kind, round, state, exit, card_id, summary, started_at, ended_at, deadline_at) VALUES ('wr_fixture_ci', ?, ?, 1, ?, ?, NULL, ?, ?, ?, ?)").run('ci', 'wait', 'waiting', null, null, at(1), null, new Date(Date.now() + 119 * 60_000).toISOString());
}

// Chats without a named agent (#560): one in Atlas with a conversation and a sub-chat, a free one with a conversation, and
// an empty one of each (the new-chat screens: chat-new-atlas, chat-new-free). They show in the sidebar's project tree and
// under « Free chats ».
{
  const k = engine.kanban;
  const atlasChat = await call('POST', '/chats', { project: 'atlas' });
  k.renameChat(atlasChat.id, 'Atlas v2: tasks and agents go away');
  k.appendMessage(atlasChat.id, 'user', 'user', text('Plan the Atlas v2 cut: what goes, what stays, in four tasks.'));
  k.appendMessage(atlasChat.id, 'assistant', CHAT_AGENT, text('Four tasks: projects as briefs, chats without named agents, workflows without agents, then the cut itself.'));
  const kid = k.insertChildChat(CHAT_AGENT, 'atlas', null, atlasChat.id);
  k.renameChat(kid.id, 'Mockup: v2 sidebar and project page');
  engine.db.prepare("INSERT INTO chat_children (chat_id, parent_id, depth, workspace_state, created_at) VALUES (?, ?, 1, 'ready', ?)").run(kid.id, atlasChat.id, new Date().toISOString());
  const free = await call('POST', '/chats', { project: null });
  k.renameChat(free.id, 'Translate a letter to French');
  k.appendMessage(free.id, 'user', 'user', text('Translate this letter to French, keep it formal.'));
  k.appendMessage(free.id, 'assistant', CHAT_AGENT, text('Here it is, in a formal register.'));
  const empty = await call('POST', '/chats', { project: 'atlas' });
  await call('POST', '/chats', { project: null });
  // No GitHub here: the Atlas chats' worktrees fail to be made. Once they have, say they were (as on a real Mac), so the
  // screens show the chat, not the clone error.
  for (const id of [atlasChat.id, empty.id]) {
    const state = () => engine.db.prepare('SELECT state FROM chat_spaces WHERE chat_id = ?').pluck().get(id);
    for (let i = 0; i < 100 && state() === 'pending'; i++) await new Promise((r) => setTimeout(r, 50));
    engine.db.prepare("DELETE FROM messages WHERE conversation_id = (SELECT conversation_id FROM cards WHERE id = ?) AND author = 'system'").run(id);
    engine.db.prepare("UPDATE chat_spaces SET state = 'ready', error = NULL, workspace = ?, branch = ? WHERE chat_id = ?").run(join(dataDir, 'chats', id), 'chat/' + id, id);
  }
}

// Documents of every kind (the Library lists, the panel opens them).
const docs: [string, 'markdown' | 'html' | 'diagram' | 'url', string][] = [
  // A short title: the composer's eye chip (#305) shows it and shrinks to « Release… » at 390 px, which the label check reads as wrong.
  ['Plan', 'markdown', '# Plan\n\n## One\n\nText with a [link](https://example.com), and the notes the team reads first.\n\n## Two\n\n- a\n- b\n\n| a | b |\n| - | - |\n| 1 | 2 |\n'],
  // Numbered sections, a quote and a table of figures (the Library's contents rail and numbered H2s, #372).
  [
    'Spec: sandbox',
    'markdown',
    '# Spec\n\nWhat agent commands can reach, measured on the seed.\n\n> Update: the network levels are in.\n\n## Scope\n\n| Measure | Value |\n| - | - |\n| Agents | 4 |\n| Allowed hosts | 12 (3 shared) |\n\n## Lines\n\n' +
      Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of a longer document, so it scrolls.`).join('\n\n') +
      '\n\n## After the OK\n\nShip it.\n',
  ],
  ['Mockup', 'html', '<!doctype html><title>Mockup</title><body style="font-family:sans-serif"><h1>Mockup</h1><p>A page.</p></body>'],
  ['Diagram', 'diagram', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#eef"/><circle cx="100" cy="50" r="30" fill="#66c"/></svg>'],
];
docs.push(['Atlas repository', 'url', 'https://github.com/csoylu/atlas']);
for (const [title, kind, content] of docs) engine.documents.create('atlas', { kind, title, content, ...(title.startsWith('Spec') ? { folder: 'Specs' } : {}) }, 'atlas');

// Memory: a few of each kind.
for (const [kind, scope, t] of [
  ['rule', 'global', 'Always answer in the language Master writes in.'],
  ['preference', 'global', 'Master prefers short answers with the result first.'],
  ['fact', 'shared', 'The repository is github.com/csoylu/atlas, default branch main.'],
  ['rule', 'agent:atlas', 'Triage every new report into a task before answering.'],
] as const) await call('POST', '/memories', { kind, scope, text: t });

console.log('PORT', new URL(engine.url).port);
