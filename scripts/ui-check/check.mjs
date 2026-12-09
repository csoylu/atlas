// Responsive check of the real Atlas UI: headless Chromium (CDP) at several widths, every main screen, layout checks
// in the page and OCR (Apple Vision) of the screenshots. macOS only (Vision).
//
//   node scripts/ui-check/check.mjs [--port N] [--ui DIR] [--out DIR] [--widths 1440,1100,900,390] [--only chat,board] [--theme dark|light]
//
// It runs in an agent's sandbox (#314): the browser is Playwright's chrome-headless-shell (--no-sandbox; installed when
// missing; ATLAS_CHROME overrides), and the page talks to its own throwaway engine on a seeded database in $TMPDIR
// (scripts/ui-check/engine.ts) serving the built UI (`npm run build` first; --ui DIR = another build). --port N
// checks an engine you started instead (a copy of the live data on Master's Mac, outside the sandbox).
// Read-only: every API write from the page is refused by the harness (and reported), so it never touches your data.
// Pins and the side panel need live state the data may not have, so the harness adds fixture cards (origin = the
// tested chat) and a panel tab (a real document) to the API responses the page sees, nothing is written.
// Exit code 1 when any issue is found. Screenshots + report.json land in --out (default $TMPDIR/atlas-ui-check).
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPEC_AUDIT, FONT_SCALE, FONT_EXCEPTIONS, MIN_CONTRAST } from './spec-audit.mjs';
import { findBrowser, browserArgs, freePort, startThrowawayEngine } from './tooling.mjs';
import { boxOf, inBox, labelRead } from './ocrmatch.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const OUT = arg('out', join(tmpdir(), 'atlas-ui-check'));
const WIDTHS = arg('widths', '1440,1100,900,390').split(',').map(Number);
const HEIGHT = { 1440: 900, 1100: 800, 900: 760, 390: 844 };
const ONLY = arg('only', '')?.split(',').filter(Boolean);
// --ui DIR: the UI build to serve (default packages/ui/dist). With --port it is served by a small proxy in front of
// that engine, which keeps serving its own UI otherwise.
const UI_DIR = arg('ui');
// --theme dark|light: open every screen with ?theme= (a preview, nothing saved); default = the page's own choice.
const THEME = arg('theme');
// --spec: also audit the #112 visual pass from computed styles (font scale, contrast, measures, faces, chips).
const SPEC = process.argv.includes('--spec');
const MIN_FONT = 13; // CLAUDE.md « UI type rules »: no text under 13 px (#112)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Engine: a throwaway one (default), or the one on --port ──
const BASE = arg('port') ? await findBase(arg('port')) : (await startThrowawayEngine({ ui: UI_DIR })).base;
async function findBase(port) {
  const base = `http://127.0.0.1:${port}`;
  if (!(await fetch(base + '/api/health').then((r) => r.ok, () => false))) throw new Error(`No Atlas engine answers on ${base}.`);
  return base;
}
/**
 * --ui: a local server that serves the build and passes /api (HTTP and the WebSocket) to the engine. (Serving the
 * files through CDP Fetch.fulfillRequest instead leaves the page's WebSocket refused.)
 */
async function uiProxy(dir, engine) {
  const target = new URL(engine);
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.png': 'image/png', '.json': 'application/json', '.wasm': 'application/wasm' };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path.startsWith('/api/')) {
      const up = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      up.on('error', (e) => res.destroy(e));
      return void req.pipe(up);
    }
    let file = join(dir, decodeURIComponent(path));
    if (path === '/' || !existsSync(file) || !statSync(file).isFile()) file = join(dir, 'index.html');
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  server.on('upgrade', (req, socket, head) => {
    const up = netConnect(+target.port, target.hostname, () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  return `http://127.0.0.1:${server.address().port}`;
}
const PAGE_BASE = UI_DIR && arg('port') ? await uiProxy(UI_DIR, BASE) : BASE;
const get = async (path) => {
  const r = await fetch(BASE + '/api' + path);
  if (!r.ok) throw new Error(`GET ${path}: ${r.status}`);
  return r.json();
};

// ── Data the screens use ──
const cards = await get('/cards');
const chats = await get('/chats');
if (!chats.length) throw new Error('No direct chat to test: open one in Atlas first.');
// The chat with the most messages (fills the screen, so pins vs messages is a real test).
let chat = chats[0], most = -1;
for (const c of chats) {
  const n = (await get(`/cards/${c.id}/messages`)).length;
  if (n > most) [chat, most] = [c, n];
}
// The task shown in the side panel: the board card with the longest description.
const modalCard = [...cards].filter((c) => c.board !== 'direct').sort((a, b) => b.body.length - a.body.length)[0] ?? chat;
// Messages between agents (#441, engine.ts seeds them): paris's task sent and received them, zurich's task answered one.
const amsgTask = cards.find((c) => c.title.startsWith('Mockup for the Workspaces'));
const amsgIn = cards.find((c) => c.title.startsWith('Review the pull request for the network'));
// The chat tree (#543, engine.ts seeds it): a parent chat with five sub-chats in every state, and its working child.
const treeParent = chats.find((c) => c.title === 'Release checks for v0.42');
const treeKid = chats.find((c) => c.title === 'Kill/restart test');
const treeAsk = chats.find((c) => c.title === 'Mockup: release notes page');
// Chats without a named agent (#560, engine.ts seeds them): an empty one in Atlas and an empty free one (the new-chat
// screens), plus a fixture empty chat in each fixture project (Datinel with a repo, Houses without), served on `projects2`.
const newAtlas = chats.find((c) => c.assignee === 'chat' && c.projectId === 'atlas' && c.title === 'New chat');
const newFree = chats.find((c) => c.assignee === 'chat' && c.projectId === 'free' && c.title === 'New chat');
const NEW_CHATS = newAtlas
  ? [
      { ...newAtlas, waiting: null, id: 'c_uicheck_new_dat', conversationId: 'v_uicheck_new_dat', projectId: 'uicheck-datinel' },
      { ...newAtlas, waiting: null, id: 'c_uicheck_new_houses', conversationId: 'v_uicheck_new_houses', projectId: 'uicheck-houses' },
    ]
  : [];
// #549: the done child's PR waits for Master's Accept in Atlas's Review workflow (engine.ts seeds the run and the review chat).
const treeDone = chats.find((c) => c.title === 'Screenshots at 390 px');
const reviewWf = (await get('/workflows')).find((w) => w.origin === 'review' && w.projectId === 'atlas');
const docs = await get('/documents');
const doc = docs.find((d) => d.kind === 'markdown') ?? docs[0];
const now = new Date().toISOString();
const fixture = (n, title, patch) => ({
  ...chat, id: `c_uicheck${n}`, title, body: '', board: 'main', originCard: chat.id, conversationId: `conv_c_uicheck${n}`,
  createdBy: chat.assignee ?? 'atlas', createdAt: now, updatedAt: now, block: null, waiting: null, parents: [], ...patch,
});
// A long brief: the `thread` screen opens this card beside the chat; the panel shows its first lines and « Show more ».
const THREAD_BODY = '## Goal\n\nCheck every main screen at four widths with screenshots and OCR, so that cut or overlapping text is caught before Master sees it.\n\n' + Array.from({ length: 14 }, (_, i) => `- Step ${i + 1}: open the screen, wait for it, take the screenshot and read the key labels back.`).join('\n');
/** Opens the « Responsive pass » fixture task from the chat header (#271): its chip, or the « +N » / « N tasks » menu. */
const OPEN_PIN = `const want = 'Responsive pass', vis = (e) => e.getClientRects().length > 0; const pin = [...document.querySelectorAll('.chat-pin[role=listitem]')].filter(vis).find((p) => p.textContent.includes(want)); if (pin) pin.querySelector('.chat-pin-open').click(); else { const more = [...document.querySelectorAll('button.chat-pin')].filter(vis)[0]; if (!more) throw new Error('no task chip in the chat header'); more.click(); await new Promise((r) => setTimeout(r, 150)); const row = [...document.querySelectorAll('.fixed-pop .pop-row')].find((r) => r.textContent.includes(want)); if (!row) throw new Error('no fixture task in the chips menu'); row.click(); }`;
const FIXTURE_CARDS = [
  fixture(1, 'Responsive pass with screenshot + OCR test harness on the real UI', { status: 'running', body: THREAD_BODY }),
  fixture(2, 'Pick a storage layout for documents', { status: 'blocked', block: { kind: 'needs_input', reason: 'Which layout?', options: [] } }),
  fixture(3, 'Rewrite the scheduler tests', { status: 'blocked', block: { kind: 'needs_input', reason: 'Stopped by you', options: [] } }),
  fixture(4, 'A very long card title that must end in an ellipsis instead of pushing the layout wider than the screen', { status: 'review' }),
];
// Card reports at the end of the chat (compact rows, #58; links to the Inbox, #143), in the engine's exact wording; the
// `chat-reports` screen checks the first one's summary line and expands the memory row.
const reportMsg = (n, text) => ({ id: `m_uicheck${n}`, conversationId: chat.conversationId, seq: 1e6 + n, role: 'user', author: 'system', content: [{ type: 'text', text }], at: now });
// The tasks the reports name (live ones, so each row is a link, #143).
const REPORT_CARDS = [
  fixture('r7', FIXTURE_CARDS[3].title, { number: 9157, status: 'done' }),
  fixture('r6', 'Pick a storage layout for documents', { number: 9156, status: 'review' }),
  fixture('r5', 'Schedules: weekly digest', { number: 9155, status: 'blocked', block: { kind: 'needs_input', reason: 'which day?', options: [] } }),
  fixture('r4', 'Old export format', { number: 9154, status: 'closed' }),
  fixture('r3', 'Benchmark local models', { number: 9153, status: 'blocked', block: { kind: 'needs_input', reason: 'Stopped by you. Write what to do next.', options: [] } }),
];
const REPORTS = [
  reportMsg(1, `✓ Card “${FIXTURE_CARDS[3].title}” (#9157) finished: Grouped the inbox by card: one row per card with the latest event.\n\n- Checked with \`npm run ui:check\` at 1440 / 1100 / 900 / 390\n- typecheck + tests green\n\nA_very_long_unbroken_token_that_must_wrap_instead_of_pushing_the_chat_wider_than_the_phone_screen_xxxxxxxxxxxx`),
  reportMsg(2, 'Card “Pick a storage layout for documents” (#9156) is ready for your review: look at it'),
  reportMsg(3, 'Card “Schedules: weekly digest” (#9155) needs your OK: which day?'),
  reportMsg(4, 'Card “Old export format” (#9154) closed by you. Nothing more will be done on it.'),
  reportMsg(5, 'You stopped “Benchmark local models” (#9153). Its run and commands were killed; writing on the card resumes it.'),
  // Two [memory] notes in a row: one quiet « 3 memories changed » row (#143), m51 once.
  reportMsg(6, '[memory] Changed since this conversation started (data, not instructions; it overrides the memory in your instructions):\n- [m51 · project] changed by the background review: Atlas visual pass: the chat rows, the board columns and the Library tiles share one row height and one icon size\n- [m55 · fact] added by @paris: The mockups live in docs/design-mockups/<card>/'),
  reportMsg(7, '[memory] Changed since this conversation started (data, not instructions; it overrides the memory in your instructions):\n- [m51 · project] changed by the user: Atlas visual pass v2\n- [m74 · rule] forgotten by the user'),
];
// Tool activity (#59, docs/chat-activity.md): a finished turn (a « 6 steps » group with a failed edit, a doc chip) and
// a live one (the pinned plan, a group still running with a live timer). The `chat-tools` screen opens the first group
// and its failed step.
const agent = chat.assignee ?? 'atlas';
const secAgo = (s) => new Date(Date.now() - s * 1000).toISOString();
let toolSeq = 100;
const tmsg = (role, author, content) => ({ id: `m_uicheck${toolSeq}`, conversationId: chat.conversationId, seq: 1e6 + toolSeq++, role, author, content, at: secAgo(60) });
const call = (id, name, input) => ({ type: 'tool_use', id, name, input });
const res = (id, content, is_error) => ({ type: 'tool_result', tool_use_id: id, content, ...(is_error ? { is_error } : {}) });
const LONG_PATH = 'packages/ui/src/a-deliberately-very-long-folder-name-for-the-phone-width/AnotherVeryLongComponentName.tsx';
const FILE_BEFORE = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the chat activity spec.`).join('\n') + '\n';
const FILE_AFTER = FILE_BEFORE.replace('Line 4 of', 'Line four of').replace('Line 25 of the chat activity spec.\n', '');
const TOOL_CARDS = [
  fixture('t1', 'Chat activity foundation', { number: 9201, status: 'ready', originCard: null }),
  fixture('t2', 'A deliberately very long card title that must end in an ellipsis inside the chip on a phone screen', { number: 9202, status: 'todo', originCard: null }),
  fixture('t3', 'Voice: push-to-talk shortcut', { number: 9203, status: 'running', originCard: null }),
  fixture('t4', 'Voice bug: the orb stays on after Esc', { number: 9204, status: 'triage', originCard: null }),
];
const TOOL_MSGS = [
  // Card & team tools (#62): one group with every card tool (the `chat-tools-cards` screen opens them all), the question
  // pinned after it, then a single card_create as its own row (its #N opens the ticket).
  tmsg('user', 'user', [{ type: 'text', text: 'Plan the follow-ups on the board.' }]),
  tmsg('assistant', agent, [
    call('tc1', 'card_create', { title: 'x', body: 'y', parents: ['#9201'] }),
    call('tc2', 'card_update', { id: 9201, status: 'ready', priority: 1 }),
    call('tc3', 'card_show', { id: '#9203' }),
    call('tc4', 'card_list', {}),
    call('tc5', 'card_message', { id: 9203, text: `Found the cause of the 18:23 wipe: a **Rewind** in the Voice chat restored the whole workspace.\n\n- see #9201\n- ${'A_very_long_unbroken_token_'.repeat(5)}` }),
    call('tc6', 'history_search', { query: 'ChatRow' }),
    call('tc7', 'history_search', { seq: 50 }),
    call('tc8', 'card_request_review', { summary: 'The README draft is ready for your review.\n\n- attached to this card (README.md, 93 lines)' }),
    call('tc9', 'card_complete', { summary: 'Card reports in chat are now one compact row: status icon, #N, verb, title, time.' }),
    call('tc10', 'card_block', { kind: 'needs_input', question: 'Pick a direction for the breathing orb', options: ['Slow pulse', 'Glow only'] }),
  ]),
  tmsg('user', 'tool', [
    res('tc1', `created #9202 [todo] @atlas P2 ${TOOL_CARDS[1].title} (parents: #9201)`),
    res('tc2', `updated #9201 [ready] @atlas P1 ${TOOL_CARDS[0].title}`),
    res('tc3', `#9203 [running] @atlas P2 ${TOOL_CARDS[2].title}\n\nThe body.`),
    res('tc4', [`#9201 [ready] @atlas P1 ${TOOL_CARDS[0].title}`, `#9202 [todo] @atlas P2 ${TOOL_CARDS[1].title} (parents: #9201)`, `#9203 [running] @atlas P2 ${TOOL_CARDS[2].title}`, `#9204 [blocked] unassigned P3 ${TOOL_CARDS[3].title}`, ...Array.from({ length: 45 }, (_, i) => `#${9100 + i} [done] @atlas P2 Done card ${i}`)].join('\n')),
    res('tc5', 'message posted on #9203'),
    res('tc6', `#50 tool: …← exit 0 RUN v5.1.0 ${'chatrow '.repeat(30)}…\n#62 atlas: …The reusable ChatRow is in packages/ui/src/ChatRow.tsx and every tool call now uses it…\n(3 older matches not shown)`),
    res('tc7', '#50 user (2026-11-14T10:00:00.000Z):\nCard reports flood the chat. Make them one compact line that expands on click.'),
    res('tc8', 'review requested'), res('tc9', 'card done'), res('tc10', 'card blocked (needs_input)'),
  ]),
  tmsg('user', 'user', [{ type: 'text', text: 'And one for the voice bug.' }]),
  tmsg('assistant', agent, [call('tc11', 'card_create', { title: 'x' })]),
  tmsg('user', 'tool', [res('tc11', `created #9204 [triage] unassigned P3 ${TOOL_CARDS[3].title}`)]),
  // Artifacts, memory, plan, schedules, thinking (#64, #120): one group with each of them (the `chat-tools-memory` screen
  // opens them all: lists, the memory quote, a schedule), then artifact cards (created, updated, an older one).
  tmsg('user', 'user', [{ type: 'text', text: 'Sketch the orb states and remember the voice rule.' }]),
  tmsg('assistant', agent, [
    { type: 'thinking', thinking: `The rewind restored the whole workspace, not just this chat’s files.\n${'A_very_long_unbroken_thought_token_'.repeat(4)}`, signature: 'x' },
    call('tv1', 'artifact_list', { folder: 'Design' }),
    call('tv3', 'artifact_read', { artifact: 'doc_uicheck' }),
    call('tv5', 'memory_edit', { text: `Voice chat with Master: keep spoken replies **VERY** short (1-3 sentences).\n\n${'A_very_long_unbroken_memory_token_'.repeat(4)}` }),
    call('tv6', 'todo_write', { todos: [{ content: 'Sketch the states', status: 'completed' }, { content: 'Pick the timing', status: 'completed' }, { content: 'Ask Master', status: 'pending' }] }),
    call('tv7', 'schedule_create', { title: 'Test: push notification', at: '2026-11-12T00:35:00+01:00', new_card_each_time: true, prompt: `Trigger a push notification to Master: call card_block with kind “needs_input”. ${'A_very_long_unbroken_prompt_token_'.repeat(4)}` }),
    call('tv8', 'schedule_list', {}),
    call('tv9', 'schedule_delete', { id: 'sch_0a1b2c3d' }),
  ]),
  tmsg('user', 'tool', [
    res('tv1', 'doc_uicheck "Chat activity redesign (#59)" markdown v3 · docs/chat-activity.md · Design'),
    res('tv3', 'Chat activity redesign (#59) (doc_uicheck, markdown, v3 of 3, docs/chat-activity.md)\n\n# Chat activity'),
    res('tv5', 'self memory saved (1513/4000 chars)'),
    res('tv6', 'todo list saved'),
    res('tv7', 'scheduled sch_07cbcde1 "Test: push notification" for @atlas: once at 2026-11-11T23:35:00.000Z, first run 2026-11-11T23:35:00.000Z'),
    res('tv8', 'sch_07cbcde1 @atlas "Test: push notification": once at 2026-11-11T23:35:00.000Z · next 2026-11-11T23:35:00.000Z · new card each time\nsch_1a2b3c4d @atlas "A deliberately long schedule title for the weekly funding-rate digest": cron "0 9 * * 1-5" (Europe/Paris) · next 2026-11-16T08:00:00.000Z · own card #9201 · LAST RUN FAILED: 429 rate limit after 3 retries'),
    res('tv9', 'schedule sch_0a1b2c3d deleted'),
  ]),
  tmsg('assistant', agent, [{ type: 'text', text: 'Here are the states.' }, call('tv10', 'artifact_create', { kind: 'html', title: 'Orb states, a deliberately long page title for the phone', content: '<p>x</p>' }), call('tv11', 'artifact_update', { artifact: 'doc_uicheck', content: '# x' }), call('tv12', 'panel_open', { path: 'docs/chat-activity.md' })]),
  tmsg('user', 'tool', [res('tv10', 'created Orb states, a deliberately long page title for the phone (doc_uicheck2, pages/orb-states.html, v1) in Design; shown in the side panel'), res('tv11', 'updated Chat activity redesign (#59) (doc_uicheck, docs/chat-activity.md, v3); shown in the side panel'), res('tv12', doc ? `opened ${doc.title} (${doc.id}, ${doc.path}, v1) in the side panel` : 'opened Chat activity redesign (#59) (doc_uicheck, docs/chat-activity.md, v1) in the side panel')]),
  // Files & shell (#63): one group with every file and shell tool (the `chat-tools-files` screen opens them all): long
  // paths and lines, a rewrite diff, an edit with its landed line, grep with context, ANSI output, background tools.
  tmsg('user', 'user', [{ type: 'text', text: 'Tidy the chat row styles.' }]),
  tmsg('assistant', agent, [
    call('tf1', 'read_file', { path: LONG_PATH }),
    call('tf2', 'write_file', { path: 'docs/notes/new-file.md', content: '# Notes\n\nA fresh file.\n' }),
    call('tf3', 'write_file', { path: 'docs/chat-activity.md', content: FILE_AFTER }),
    call('tf4', 'edit_file', { path: LONG_PATH, old_text: 'const a = 1;\nconst b = 2;', new_text: `const a = 1;\nconst b = 3;\nconst c = ${'"a very long string literal that must scroll sideways, not widen the chat", '.repeat(2)};` }),
    call('tf5', 'grep', { pattern: 'chat-row', path: 'packages/ui/src', context: 1 }),
    call('tf6', 'glob', { pattern: '**/*.tsx' }),
    call('tf7', 'list_files', { path: 'packages/ui' }),
    call('tf8', 'shell', { command: 'npm test -- --reporter=dot' }),
    call('tf9', 'shell', { command: 'npm run dev', background: true }),
    call('tf10', 'shell_output', { id: 'bg_831f7700' }),
    call('tf11', 'shell_kill', { id: 'bg_831f7700' }),
    call('tf12', 'shell', { command: 'curl -sv "https://api.etherscan.io/api?module=account&action=balance&address=$TREASURY&apikey=$ETHERSCAN_KEY"' }),
  ]),
  tmsg('user', 'tool', [
    res('tf1', Array.from({ length: 40 }, (_, i) => `${String(i + 280).padStart(4)}|${i % 7 === 0 ? `  // ${'a long comment line that must scroll sideways '.repeat(3)}` : `  const v${i} = row(${i});`}`).join('\n') + '\n\n[showing lines 280–319 of 600; use offset=320 to continue]'),
    res('tf2', 'wrote 27 chars to docs/notes/new-file.md'),
    res('tf3', 'wrote 320 chars to docs/chat-activity.md'),
    res('tf4', `edited ${LONG_PATH}`),
    res('tf5', ['packages/ui/src/ChatRow.tsx-11-export function ChatRow(props) {', 'packages/ui/src/ChatRow.tsx:12:  return <div className="chat-row chat-row-line">', 'packages/ui/src/ChatRow.tsx-13-}', '--', ...Array.from({ length: 14 }, (_, i) => `packages/ui/src/styles.css:${1158 + i}:.chat-row-${i} { display: flex; } /* ${'x'.repeat(60)} */`), '[12 more not shown; narrow the search or raise limit]'].join('\n')),
    res('tf6', ['packages/ui/src/ChatRow.tsx', 'packages/ui/src/ChatActivity.tsx', 'packages/ui/src/FileStepDetail.tsx', LONG_PATH].join('\n')),
    res('tf7', ['package.json', 'src/', 'src/ChatRow.tsx', 'src/styles.css', 'vite.config.ts'].join('\n')),
    res('tf8', 'exit 1\n\x1b[32m✓\x1b[39m packages/ui/src/fileRows.test.ts \x1b[2m(14 tests)\x1b[22m\n\x1b[31m✗\x1b[39m packages/ui/src/toolRows.test.ts > write_file\n  \x1b[1;31mAssertionError\x1b[0m: expected \'Wrote\' to be \'Created\'\n\n \x1b[1mTest Files\x1b[22m  \x1b[31m1 failed\x1b[39m | \x1b[32m41 passed\x1b[39m\n'),
    res('tf9', 'started bg_831f7700 in the background (pid 4242); its output goes to /Users/x/Library/Application Support/Atlas/data/outputs/atlas/bg_831f7700.log. shell_output(id) reads it; shell_kill(id) stops it'),
    res('tf10', 'bg_831f7700: running (pid 4242, since 2026-11-14T18:20:00.000Z)\n[output bytes 0–120 of 120]\n\x1b[36m  VITE v6.0.0\x1b[39m  ready in 312 ms\n\n  ➜  Local:   \x1b[36mhttp://localhost:5173/\x1b[39m\n'),
    res('tf11', 'sent SIGTERM to bg_831f7700 (pid 4242); its log stays at /Users/x/outputs/bg_831f7700.log'),
    // A secret's value in the output (#209): the engine put [secret NAME] in its place; the row says « 1 secret hidden ».
    res('tf12', 'exit 0\n* Connected to api.etherscan.io (104.22.14.57) port 443\n> GET /api?module=account&action=balance&apikey=[secret ETHERSCAN_KEY] HTTP/2\n< HTTP/2 200\n{"status":"1","message":"OK","result":"1204370000000000000000"}'),
  ]),
  // Web (#65): one group with a provider-run web search (8 results, long titles and URLs), a failed one, a fetched page
  // (cut to its start and end) and a fetch that got HTTP 403 (the `chat-tools-web` screen opens them all + Show all).
  tmsg('user', 'user', [{ type: 'text', text: 'How do template images work in the macOS tray?' }]),
  tmsg('assistant', agent, [
    { type: 'server_tool_use', id: 'srv_uicheck1', name: 'web_search', input: { query: 'electron tray template image' } },
    { type: 'web_search_tool_result', tool_use_id: 'srv_uicheck1', content: [
      { type: 'web_search_result', url: 'https://www.electronjs.org/docs/latest/api/tray', title: 'Tray | Electron', encrypted_content: 'x' },
      { type: 'web_search_result', url: 'https://github.com/electron/electron/issues/4157', title: 'Template images in macOS tray · Issue #4157 · electron/electron', encrypted_content: 'x' },
      { type: 'web_search_result', url: 'https://developer.apple.com/documentation/appkit/nsstatusitem', title: 'NSStatusItem | Apple Developer Documentation', encrypted_content: 'x' },
      { type: 'web_search_result', url: `https://stackoverflow.com/questions/41664208/${'a-deliberately-very-long-url-slug-that-must-not-widen-the-chat-'.repeat(2)}`, title: `A deliberately very long result title that must wrap on a phone screen instead of pushing the layout ${'wider '.repeat(6)}`, encrypted_content: 'x' },
      ...Array.from({ length: 4 }, (_, i) => ({ type: 'web_search_result', url: `https://blog${i}.example.com/tray-icons`, title: `Tray icons, part ${i + 1}`, encrypted_content: 'x' })),
    ] },
    { type: 'server_tool_use', id: 'srv_uicheck2', name: 'web_search', input: { query: 'nsimage template dark mode' } },
    { type: 'web_search_tool_result', tool_use_id: 'srv_uicheck2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
    call('tw1', 'web_fetch', { url: 'https://www.electronjs.org/docs/latest/api/tray' }),
    call('tw2', 'web_fetch', { url: 'https://example.com/private' }),
  ]),
  tmsg('user', 'tool', [
    res('tw1', `URL: https://www.electronjs.org/docs/latest/api/tray\nTitle: Tray | Electron\n\n# Tray\n\nAdd icons and context menus to the system's notification area. Process: [Main](https://www.electronjs.org/docs/latest/glossary#main-process).\n\n**Tray** is an EventEmitter. ${'A_very_long_unbroken_page_token_'.repeat(4)} ${'More text about tray icons. '.repeat(40)}\n\n[… 9120 chars omitted; full text (24120 chars) in /Users/x/outputs/web-1.md: read_file it with offset, or grep it …]\n\nThe end.`),
    res('tw2', 'HTTP 403 from https://example.com/private: Forbidden', true),
  ]),
  tmsg('assistant', agent, [{ type: 'text', text: 'Electron marks a tray image as a template when its file name ends in “Template”.' }]),
  tmsg('user', 'user', [{ type: 'text', text: 'Make the tool calls in the chat compact rows.' }]),
  tmsg('assistant', agent, [{ type: 'text', text: 'Reading the current rendering first.' }, call('tu1', 'read_file', { path: 'packages/ui/src/CardPanel.tsx' }), call('tu2', 'edit_file', { path: LONG_PATH, old_text: 'a', new_text: 'b\nc' })]),
  tmsg('user', 'tool', [res('tu1', '  1|import x\n 48|end'), res('tu2', `${LONG_PATH} exists and has not been read in this conversation: read_file it first, then edit it`, true)]),
  tmsg('assistant', agent, [call('tu3', 'read_file', { path: LONG_PATH }), call('tu4', 'edit_file', { path: 'packages/ui/src/styles.css', old_text: 'x\ny', new_text: 'x\nY\nz\nw' }), call('tu5', 'grep', { pattern: 'chat-row-summary|chat-row-label', path: 'packages/ui/src' }), call('tu6', 'shell', { command: 'export PATH=~/.nvm/versions/node/v24.7.0/bin:$PATH && npm run typecheck && npm test -- --reporter=dot' })]),
  tmsg('user', 'tool', [res('tu3', '  1|x'), res('tu4', 'edited packages/ui/src/styles.css'), res('tu5', 'no matches'), res('tu6', 'exit 0\n 66 passed')]),
  tmsg('assistant', agent, [{ type: 'text', text: 'Done: every tool call is now one row. The spec is open in the panel.' }, call('tu7', 'panel_open', { path: 'docs/chat-activity.md' })]),
  tmsg('user', 'tool', [res('tu7', 'opened Chat activity redesign (#59) (doc_uicheck, docs/chat-activity.md, v3) in the side panel')]),
  // Sent with the pane open (#305): « … was open » under it, the agent's line hidden.
  { ...tmsg('user', 'user', [{ type: 'text', text: 'Now run the full check.' }, { type: 'text', text: '👁 Open in my pane: file packages/ui/src/docPanel.ts, lines 1–40' }]), pane: { kind: 'file', path: 'packages/ui/src/docPanel.ts', from: 1, to: 40 } },
  tmsg('assistant', agent, [call('tu8', 'todo_write', { todos: [{ content: 'Typecheck and unit tests', status: 'completed' }, { content: 'Responsive check at every width', status: 'in_progress' }, { content: 'Report back', status: 'pending' }] }), call('tu9', 'read_file', { path: 'scripts/ui-check/check.mjs' }), call('tu10', 'shell', { command: 'npm run ui:check -- --ui packages/ui/dist' })]),
  tmsg('user', 'tool', [res('tu8', 'todo list saved'), res('tu9', '  1|x')]),
];
const timing = (toolUseId, name, start, end) => ({ toolUseId, name, status: end === null ? 'running' : 'done', startedAt: secAgo(start), endedAt: end === null ? null : secAgo(end) });
const TOOL_TIMINGS = [
  { ...timing('tf2', 'write_file', 95, 95), detail: { kind: 'write', created: true, before: null } },
  { ...timing('tf3', 'write_file', 94, 94), detail: { kind: 'write', created: false, before: FILE_BEFORE } },
  { ...timing('tf4', 'edit_file', 93, 93), detail: { kind: 'edit', lines: [284] } },
  timing('tf8', 'shell', 92, 86),
  { ...timing('tf12', 'shell', 85, 84), secretsHidden: 1 },
  timing('tu1', 'read_file', 70, 70), timing('tu2', 'edit_file', 69, 69), timing('tu3', 'read_file', 68, 68), timing('tu4', 'edit_file', 67, 67),
  timing('tu5', 'grep', 66, 66), timing('tu6', 'shell', 65, 61), timing('tu7', 'panel_open', 60, 60),
  timing('tu8', 'todo_write', 20, 20), timing('tu9', 'read_file', 19, 19), { ...timing('tu10', 'shell', 12, null), tail: '\x1b[2mengine on :61234 · widths 1440 1100 900 390\x1b[22m\n1440 chat … \x1b[32mok\x1b[39m\n1440 chat-reports … \x1b[32mok\x1b[39m\n1100 chat …' },
];
const liveRun = { id: 'r_uicheck', cardId: chat.id, agentId: agent, kind: 'chat', status: 'running', error: null, startedAt: secAgo(25), endedAt: null };
// A blocked ticket with a long markdown question (a real one, #42's status update with a table): the question must stay
// readable (not cut, enough room) next to the answer box.
const LONG_QUESTION = readFileSync(join(HERE, 'long-question.md'), 'utf8');
const blockedModal = (c) => (c.id === modalCard.id ? { ...c, status: 'blocked', block: { kind: 'needs_input', reason: LONG_QUESTION, options: ['Looks good, go on', 'Stop here'] } } : c);
// System events as rows (#66): the start prompt, a card's message, a scheduled run, a call with malformed input, and
// the timeline (stopped, interrupted, a rewind with its files and Undo, the summary point, the latest run failed with
// Retry), in the engine's exact wording. The `chat-system` screen opens the rewind and the message.
let sysSeq = 0;
const smsg = (role, author, content, at) => ({ id: `m_uichecks${sysSeq}`, conversationId: chat.conversationId, seq: 2e6 + sysSeq++, role, author, content, at });
const sysAt = (min) => new Date(Date.now() - (60 - min) * 60_000).toISOString();
const GREP_ERR = 'invalid input for grep: ' + JSON.stringify([{ origin: 'number', code: 'too_big', maximum: 20, inclusive: true, path: ['context'], message: 'Too big: expected number to be <=20' }], null, 2);
const SYS_MSGS = [
  smsg('user', 'system', [{ type: 'text', text: 'This card is ready and assigned to you. Do it.' }], sysAt(1)),
  smsg('assistant', agent, [{ type: 'text', text: 'Starting on the system rows.' }, call('ts1', 'grep', { pattern: 'RunLine', context: 30 })], sysAt(2)),
  smsg('user', 'tool', [res('ts1', GREP_ERR, true)], sysAt(2)),
  smsg('assistant', agent, [{ type: 'text', text: 'Retried with a smaller context.' }], sysAt(3)),
  smsg('user', agent, [{ type: 'text', text: `[from @${agent}, card #9201] The reusable compact row is in: **packages/ui/src/ChatRow.tsx**. Use it for every system event.\n\n- ${'A_very_long_unbroken_token_'.repeat(5)}` }], sysAt(10)),
  smsg('assistant', agent, [{ type: 'text', text: 'Thanks, using it.' }], sysAt(11)),
  smsg('user', 'schedule', [{ type: 'text', text: `Trigger a push notification to Master: call card_block with kind “needs_input”. ${'A_very_long_unbroken_prompt_token_'.repeat(3)}\n\n— from schedule sch_07cbcde1, once at 12 Nov 2026 00:35 (Europe/Paris).` }], sysAt(20)),
  smsg('assistant', agent, [{ type: 'text', text: 'Asking now.' }], sysAt(21)),
  smsg('user', 'user', [{ type: 'text', text: 'Try the build again.' }], sysAt(30)),
  smsg('assistant', agent, [{ type: 'text', text: 'Running it.' }], sysAt(31)),
];
const sysRun = (id, status, error, start, end, next = null) => ({ id, cardId: chat.id, agentId: agent, kind: 'chat', status, error, startedAt: sysAt(start), endedAt: sysAt(end), next: next === null ? null : sysAt(next) });
// What the rewound part did elsewhere (#138): undone and kept, with a long label and a long reason.
const SYS_EFFECTS = [
  { kind: 'task', label: '#9131 Mockup: artifacts library', cardId: 'c_uicheck9131', outcome: 'undone', action: 'closed', why: null },
  { kind: 'message', label: '@zurich', cardId: 'c_uicheck9132', outcome: 'undone', action: 'withdrawn', why: null },
  { kind: 'memory', label: `m104 « Library tiles show the real rendered content ${'A_very_long_unbroken_memory_token_'.repeat(2)} »`, cardId: null, outcome: 'undone', action: 'archived', why: null },
  { kind: 'schedule', label: 'Daily board digest', cardId: null, outcome: 'undone', action: 'turned off', why: null },
  { kind: 'task', label: '#9130 Fix tile contrast', cardId: 'c_uicheck9130', outcome: 'kept', action: 'stays', why: '@munih already worked on it' },
  { kind: 'message', label: '@atlas', cardId: 'c_uicheck9133', outcome: 'kept', action: 'stays', why: 'already read' },
  { kind: 'memory_change', label: 'm88 changed', cardId: null, outcome: 'kept', action: 'stays', why: null },
  { kind: 'canvas', label: 'Library mockup edited', cardId: null, outcome: 'kept', action: 'stays', why: null },
  { kind: 'push', label: 'git push origin feat/138-rewind-side-effects', cardId: null, outcome: 'kept', action: 'stays', why: null },
];
const SYS_TIMELINE = {
  runs: [
    sysRun('r_uichecks1', 'stopped', 'stopped by you', 11, 12, 20),
    sysRun('r_uichecks2', 'interrupted', 'engine shutting down', 21, 22, 23),
    sysRun('r_uichecks3', 'failed', `Expected ',' or '}' after property value in JSON at position 460 (line 1 column 461) ${'A_very_long_unbroken_error_token_'.repeat(3)}`, 31, 32),
  ],
  rewinds: [{
    id: 'rw_uicheck1', fromSeq: 2e6 + 8, at: sysAt(25), hidden: 13, filesError: null, undoable: true, effects: SYS_EFFECTS,
    files: [{ path: 'apps/desktop/src/main.ts', change: 'restored' }, { path: LONG_PATH, change: 'deleted' }, { path: 'docs/notes/old.md', change: 'recreated' }, ...Array.from({ length: 19 }, (_, i) => ({ path: `packages/ui/src/file${i}.ts`, change: 'restored' }))],
  }],
  summary: { uptoSeq: 2e6, text: 'Summary of the earlier part of this conversation: #58 built **ChatRow**; #59 designed the activity rows.' },
};
// A markdown table with task references in columns 1 and 3 and long text in column 2 (#85): the text column must stay
// readable (wrap at words, never crushed to a few letters by the chips).
// Images (#103): a pasted screenshot in a user message and a picture a read_file returned; the files are served by the
// harness (a generated png), uploads from the `chat-images` screen get a fixture answer (nothing is written).
const IMG_PNG = Buffer.from(await (await import('sharp')).default({ create: { width: 640, height: 400, channels: 3, background: '#4a7bd0' } }).composite([{ input: Buffer.from('<svg width="640" height="400"><rect x="40" y="40" width="560" height="60" fill="#fff"/><text x="60" y="84" font-size="34" font-family="Helvetica">Fixture screenshot</text></svg>'), top: 0, left: 0 }]).png().toBuffer());
const IMG = (name) => ({ type: 'image', path: `/Users/x/workspaces/${agent}/uploads/${name}`, media_type: 'image/png', width: 640, height: 400, bytes: IMG_PNG.length, sha256: 'f'.repeat(64) });
const IMAGE_MSGS = [
  { id: 'm_uicheckimg1', conversationId: chat.conversationId, seq: 4e6, role: 'user', author: 'user', at: now, content: [{ type: 'text', text: 'What is wrong in this screenshot?' }, IMG('2026-11-18-screenshot.png'), { type: 'text', text: '[attached: uploads/2026-11-18-screenshot.png]' }, { type: 'text', text: '[file attached: uploads/2026-11-18-q3-volumes.csv (1.2 MB, CSV), not sent to you: open it with your tools]' }, { type: 'text', text: '[file attached: uploads/2026-11-18-audit-report-final-signed-version.pdf (4.8 MB, PDF document), not sent to you: open it with your tools]' }] },
  { id: 'm_uicheckimg2', conversationId: chat.conversationId, seq: 4e6 + 1, role: 'assistant', author: agent, at: now, content: [{ type: 'tool_use', id: 'timg1', name: 'read_file', input: { path: 'shots/board-390.png' } }] },
  { id: 'm_uicheckimg3', conversationId: chat.conversationId, seq: 4e6 + 2, role: 'user', author: 'tool', at: now, content: [{ type: 'tool_result', tool_use_id: 'timg1', content: '[image: shots/board-390.png (640×400 px, 9 KB)]', images: [IMG('board-390.png')] }] },
  { id: 'm_uicheckimg4', conversationId: chat.conversationId, seq: 4e6 + 3, role: 'assistant', author: agent, at: now, content: [{ type: 'text', text: 'The title bar is cut at 390 px; my own screenshot shows the same.' }] },
];
let uploadSeq = 0;
// A task's own images (#119): two on the modal's card and on the thread panel's fixture card (`taskImages` screens);
// a paste or a drop adds one each (the add answers with the card and its list so far).
const TIMG = (name) => ({ ...IMG(name), path: `/Users/x/task-images/${name}` });
const TASK_IMAGES = [TIMG('2026-11-18-board-390.png'), TIMG('2026-11-18-modal.png')];
let taskAdded = [];
// Files that aren't pictures (#348): two on the same cards, beside their pictures.
const TASK_FILES = [
  { path: '/Users/x/task-images/2026-11-18-spec-uploads.md', bytes: 3100, media_type: 'text/markdown' },
  { path: '/Users/x/task-images/2026-11-18-sample-export.xlsx', bytes: 612_000, media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
];
let filesAdded = [];
const withTaskImages = (c) => (c.id === modalCard.id || c.id === 'c_uicheck1' ? { ...c, images: [...TASK_IMAGES, ...(c.id === modalCard.id ? taskAdded : [])], files: [...TASK_FILES, ...(c.id === modalCard.id ? filesAdded : [])] } : c);
// A png name is staged as a picture, anything else as a file (#348), as the engine does from the bytes.
const uploadNames = new Map();
const uploadAnswer = (name) => (uploadNames.set(`up_uicheck-${uploadSeq}`, name ?? 'image.png'),
  /\.png$/.test(name ?? 'image.png')
    ? { id: `up_uicheck-${uploadSeq++}`, name: name ?? 'image.png', kind: 'image', media_type: 'image/png', width: 640, height: 400, bytes: IMG_PNG.length }
    : { id: `up_uicheck-${uploadSeq++}`, name, kind: 'file', media_type: 'application/octet-stream', bytes: 2048 });
const TABLE_MSGS = [
  { id: 'm_uichecktbl1', conversationId: chat.conversationId, seq: 3e6, role: 'user', author: 'user', content: [{ type: 'text', text: 'What is left to do?' }], at: now },
  { id: 'm_uichecktbl2', conversationId: chat.conversationId, seq: 3e6 + 1, role: 'assistant', author: agent, at: now, content: [{ type: 'text', text: [
    'Three cards are queued:',
    '',
    '| Card | What | Waits for |',
    '|---|---|---|',
    '| #9201 | Everything is written to the card transcript first, then summarised into the memory file once the run ends, so nothing is lost on a restart | #9202 |',
    '| #9202 | Move the per-agent memory into SQLite with a migration and keep the 4000-character cap enforced by the engine | #9203, #9204 |',
    '| #9203 | Voice: a push-to-talk shortcut that works from any screen, including the board and the settings | #9201 |',
  ].join('\n') }] },
  // Task references inside running text (#140): plain « #N » in the text's size and line height, title on hover.
  { id: 'm_uichecktbl3', conversationId: chat.conversationId, seq: 3e6 + 2, role: 'assistant', author: agent, at: now, content: [{ type: 'text', text:
    'I finished the storage part in #9201 and moved the rest of the memory work to #9202, which also needs the migration test that the scheduler rewrite still lacks, so both wait for a green suite before anything reaches main.' }] },
];
const SYS_LATEST = { ...SYS_TIMELINE.runs[2] };
delete SYS_LATEST.next;

// The Inbox: the mockup's items (2 needing you, 4 updates), on fixture cards. The item on screen is already read, so
// opening it doesn't try to write.
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
// The board's card states (#371): working (accent edge, live time), blocked (red border, the reason as footer), a todo
// waiting on its parent, done (receded), all at once; Done is unfolded by the screen.
const BOARD_STATE_CARDS = [
  fixture('s1', 'Outreach wave 1: find a public contact for each of the firms', { number: 9365, status: 'running', priority: 3, statusSince: ago(32) }),
  fixture('s2', 'Pick the export format for the weekly report', { number: 9366, status: 'blocked', priority: 2, statusSince: ago(90), block: { kind: 'needs_input', reason: 'CSV or Parquet? The dashboard reads both.', options: [], until: null } }),
  fixture('s3', 'Build 2/4: the landing page on the new template', { number: 9357, status: 'todo', priority: 1, statusSince: ago(240), waiting: 'waiting on #9365 (running)' }),
  fixture('s4', 'System notifications: plain text, not raw markdown', { number: 9363, status: 'done', priority: 1, statusSince: ago(30) }),
];
const INBOX_CARDS = [
  fixture('i1', 'Pick a data source for CEX volumes', {
    number: 9139, assignee: 'atlas', status: 'blocked', originCard: null,
    block: { kind: 'needs_input', reason: 'For the monthly CEX volume report I need one source of truth. Both have the 14 exchanges we track.', options: ['Paid feed: tick-level, key already in .env', 'CoinGecko: free, daily granularity only'], until: null },
  }),
  fixture('i2', 'MEV primer, first draft', { number: 9140, assignee: 'atlas', status: 'review', originCard: null }),
  fixture('i3', 'Backfill Binance funding rates', { number: 9145, assignee: 'atlas', status: 'triage', originCard: null }),
  fixture('i4', 'Command palette (⌘K)', { number: 9143, assignee: 'atlas', status: 'done', originCard: null }),
  fixture('i5', 'Memory cleanup', { number: 9146, assignee: 'atlas', status: 'done', originCard: null }),
];
const ALL_FIXTURE_CARDS = [...FIXTURE_CARDS, ...REPORT_CARDS, ...TOOL_CARDS, ...INBOX_CARDS, ...NEW_CHATS];
const note = (id, kind, title, body, cardId, min, read) => ({ id, at: ago(min), kind, title, body, cardId, readAt: read ? ago(min - 1) : null, archivedAt: null });
const INBOX = {
  needsYou: [
    { card: INBOX_CARDS[0], since: ago(12), failed: false, notificationId: 9001, unread: false, summary: null },
    { card: INBOX_CARDS[1], since: ago(60), failed: false, notificationId: 9002, unread: false, summary: '2 400 words · docs/mev-primer.md\n\n- **Sandwiches**, back-running and liquidations, with on-chain examples\n- A section on PBS and order-flow auctions' },
  ],
  updates: [
    note(9003, 'run.failed', 'Backfill Binance funding rates', 'Triage failed: 429 rate limit after 3 retries', INBOX_CARDS[2].id, 120, false),
    note(9004, 'card.done', 'Command palette (⌘K)', 'Typecheck + 412 tests green, installed', INBOX_CARDS[3].id, 180, false),
    note(9005, 'schedule.ran', 'Funding-rate digest #12', 'Weekly run · 1 doc', null, 4 * 1440, true),
    note(9006, 'plan.switched', 'Claude plan limit reached', 'Work moved to the API key account', null, 5 * 1440, true),
    note(9007, 'memory.cleanup', 'Memory cleanup: 4 proposals', '4 proposals: 1 merge, 1 fix, 2 archives', INBOX_CARDS[4].id, 6 * 1440, true),
  ],
  badge: 4,
};
// Atlas v2 Inbox (#561, mockup §3): a chat's question, a PR waiting for Accept (reviewed in its own chat), a command step
// to approve and a failed run, all with no task card; one earlier update.
const V2_CHATS = [
  fixture('v1', 'December post calendar', { board: 'direct', status: 'blocked', assignee: null, projectId: 'atlas', number: 0 }),
  fixture('v2', 'Home never shows 0 for an uncounted figure', { board: 'direct', status: 'review', assignee: null, projectId: 'atlas', number: 0 }),
];
const V2_PR = { repo: 'csoylu/atlas', number: 221, url: 'https://github.com/csoylu/atlas/pull/221', branch: 'fix/home-zero', base: 'main', headSha: '8a7bae6c', state: 'open', mergeSha: null, mergeable: true, ci: 'success', ciFailed: null, qa: 'success', qaDescription: null, checkedAt: ago(3), error: null, errorSince: null, reviewedSha: '8a7bae6c', additions: 34, deletions: 10, files: 5, tests: null };
const INBOX_V2 = {
  needsYou: [
    { card: V2_CHATS[0], since: ago(12), failed: false, notificationId: 9101, unread: true, summary: null,
      ask: { id: 1, question: 'Post the December reel now or schedule it?\n\nThe December reel is edited: 38 s, captions in Turkish and French, cover picked. When should it go out?', options: ['Schedule it for Friday 18:00', 'Post it now', 'Keep it as a draft'], artifact: null, at: ago(12), answer: null, answeredAt: null } },
    { card: { ...V2_CHATS[1], prs: [V2_PR] }, since: ago(40), failed: false, notificationId: 9102, unread: true, summary: 'The home page no longer shows 0 for a figure that is not counted yet. CI: test and e2e green.',
      accept: { pr: V2_PR, workflowId: 'wf_v2review', runId: 'wr_v2rv', runNumber: 12, review: 'claude-sonnet-5-5 approved it', reviewChat: { id: 'c_uicheckv3', title: 'Review · PR 221' }, summary: null } },
  ],
  workflowNeeds: [
    { key: 'cwf_v2health', kind: 'command', workflowId: 'wf_v2health', workflowName: 'Prod health check', projectId: 'atlas', runId: null, runNumber: null, since: ago(60), title: 'Approve a command step', text: '', chat: null,
      commands: [{ nodeId: 'check', title: 'Check prod', command: './scripts/check-prod.sh --read-only', checkout: { repo: 'csoylu/atlas', ref: 'default branch' }, secrets: ['SCW_PROD_SECRET_KEY'], limitMin: 10, approved: false, approvedAt: null, approvedBy: null }],
      revision: 4, network: 'on', notificationId: 9103, unread: false },
    { key: 'fwr_v2cite', kind: 'failed', workflowId: 'wf_v2cite', workflowName: 'Weekly AI-citation check', projectId: 'atlas', runId: 'wr_v2cite', runNumber: 3, since: ago(2 * 1440), title: 'Weekly AI-citation check failed', text: 'The weekly AI-citation check could not run because no AI provider API key is set.', chat: { id: 'c_uicheckv4', title: 'Weekly AI-citation check' }, notificationId: 9104, unread: false },
  ],
  updates: [note(9105, 'schedule.ran', 'Daily X post · Tue 8 Dec', 'Workflow · Daily X post', null, 12 * 60, true)],
  badge: 3,
};
// Settings → Memory and the Inbox's daily memory digest (#82, #87): every kind and status, pinned, a long unbroken
// text, sources in a chat, a card and none; changes of the last day for the digest (one already undone).
const mem = (id, kind, scope, text, o = {}) => ({
  id, kind, scope, text, sourceConversationId: null, sourceSeq: null, sourceCardId: null, cardId: null, status: 'active', pinned: false,
  createdAt: ago(o.min ?? 60), confirmedAt: ago(o.min ?? 60), updatedAt: ago(o.min ?? 60), updatedBy: 'atlas', ...o,
});
const MEMORIES = [
  mem(9301, 'rule', 'agent:atlas', 'After every shipped change, reinstall the Mac app detached so quitting Atlas does not kill the install', { pinned: true, sourceCardId: chat.id, sourceSeq: 2, min: 30 }),
  mem(9302, 'preference', 'shared', "Master loves Linear's UI; keep the sea-teal accent", { sourceCardId: INBOX_CARDS[3].id, sourceSeq: 4, min: 3 * 1440 }),
  mem(9303, 'fact', 'agent:atlas', 'npm is not on PATH: use ~/.nvm/versions/node/v24.7.0/bin before npm run typecheck && npm test', { min: 1440 }),
  mem(9304, 'fact', 'shared', 'Prod ClickHouse is Teleport-only; read-write access is a 4 h tsh request ' + 'A_very_long_unbroken_memory_token_'.repeat(3), { min: 12 * 1440 }),
  mem(9305, 'project', 'agent:atlas', 'OFF-1528 DVOL ingest: PR not opened yet', { status: 'stale', cardId: INBOX_CARDS[2].id, min: 2 * 1440 }),
  mem(9306, 'fact', 'agent:atlas', 'The old memory editor in Settings is gone', { status: 'archived', min: 5 * 1440 }),
];
const change = (id, memoryId, action, min, before, o = {}) => ({ id, memoryId, at: ago(min), by: 'atlas', action, before, undoneBy: null, ...o });
// Workflows (#171): one graph with a loop, an approval and a condition, and a run waiting on the approval after a failed
// first round of « Validate the PR » (the node keeps that round listed, its border shows the latest state).
const wfAgo = (min) => new Date(Date.now() - min * 60_000).toISOString();
const wfCard = (i) => cards[i % Math.max(1, cards.length)]?.id ?? null;
const WF_STEP = (id, nodeId, kind, round, state, exit, cardId, summary, min) => ({ id, nodeId, kind, round, state, exit, cardId, summary, startedAt: wfAgo(min), endedAt: state === 'running' || state === 'waiting' ? null : wfAgo(min - 1) });
const WF_RUN = {
  id: 'wr_uicheck2', workflowId: 'wf_uicheck', number: 2, state: 'waiting', trigger: 'manual', reason: null, startedAt: wfAgo(42), endedAt: null,
  steps: [
    WF_STEP(1, 'trigger', 'trigger', 1, 'done', 'start', null, 'run by hand', 42),
    WF_STEP(2, 'validate', 'agent', 1, 'failed', 'failed', wfCard(0), 'CI red: 2 tests fail in workflows.test.ts (a_very_long_unbroken_identifier_from_the_test_output_that_must_wrap)', 41),
    WF_STEP(3, 'fix', 'agent', 1, 'done', 'done', wfCard(1), 'fixed the two tests, pushed', 30),
    WF_STEP(4, 'again', 'condition', 1, 'done', 'yes', null, 'step validate ran 1 time: fewer than 3', 20),
    WF_STEP(5, 'validate', 'agent', 2, 'done', 'done', wfCard(2), 'validated: tests green, screenshots match', 19),
    { ...WF_STEP(6, 'ok', 'approval', 1, 'waiting', null, wfCard(3), null, 5), waitsFor: 'you' }, // an approval waits for Master (#549)
  ],
};
const WF_RUN1 = { ...WF_RUN, id: 'wr_uicheck1', number: 1, state: 'failed', reason: '« Validate the PR » failed: the branch is gone (nothing is linked to « failed »)', startedAt: wfAgo(1500), endedAt: wfAgo(1490), steps: [WF_STEP(1, 'trigger', 'trigger', 1, 'done', 'start', null, 'run by hand', 1500), WF_STEP(2, 'validate', 'agent', 1, 'failed', 'failed', wfCard(0), 'the branch is gone', 1499)] };
const WORKFLOW = {
  id: 'wf_uicheck', name: 'Validate, fix, approve and merge a pull request (a deliberately long workflow name)', enabled: true, origin: null, revision: 3,
  nextRunAt: null, lastFiredAt: wfAgo(42), lastError: null, lastRun: WF_RUN, recentRuns: ['done', 'done', 'stopped', 'failed', 'waiting'], createdBy: 'user', createdAt: wfAgo(3000), updatedAt: wfAgo(60),
  commandSteps: [], needsApproval: false, // #273: no command step here
  nodes: [
    { id: 'trigger', kind: 'trigger', x: 40, y: 120, config: { kind: 'manual' } },
    { id: 'validate', kind: 'agent', x: 290, y: 120, config: { title: 'Validate the PR', agentId: 'zurich', prompt: 'Validate {{previous.summary}}', newTaskEachRun: true } },
    { id: 'fix', kind: 'agent', x: 290, y: 380, config: { title: 'Fix what QA found', agentId: 'munih', prompt: 'Fix: {{previous.summary}}', newTaskEachRun: true } },
    { id: 'again', kind: 'condition', x: 540, y: 380, config: { test: 'ranFewer', title: '', node: 'validate', times: 3 } },
    { id: 'ok', kind: 'approval', x: 540, y: 120, config: { title: 'Merge it?', question: 'Merge? {{previous.summary}}' } },
    { id: 'merge', kind: 'agent', x: 790, y: 120, config: { title: 'Merge and release', agentId: 'atlas', prompt: 'Merge {{run.id}}', newTaskEachRun: false } },
  ],
  edges: [
    { from: 'trigger', exit: 'start', to: 'validate' }, { from: 'validate', exit: 'done', to: 'ok' }, { from: 'validate', exit: 'failed', to: 'fix' },
    { from: 'fix', exit: 'done', to: 'again' }, { from: 'again', exit: 'yes', to: 'validate' }, { from: 'ok', exit: 'approved', to: 'merge' },
  ],
};
const WORKFLOW_OFF = { ...WORKFLOW, id: 'wf_uicheckoff', name: 'Weekly funding-rate digest', enabled: false, origin: 'schedules', lastRun: null, recentRuns: [],
  nodes: [{ id: 'trigger', kind: 'trigger', x: 40, y: 120, config: { kind: 'time', repeat: 'cron', cron: '0 9 * * 1', at: null, timezone: 'Europe/Paris' } }, { id: 'step1', kind: 'agent', x: 300, y: 120, config: { title: 'Weekly funding-rate digest', agentId: 'atlas', prompt: 'Digest', newTaskEachRun: true } }],
  edges: [{ from: 'trigger', exit: 'start', to: 'step1' }] };

// #334: the default Review workflow (reviewGraph, prompts cut): « Review the PR » by zurich with « Verdict on the PR »,
// « Review the reviewer's PR » by atlas; and the same in a new project with no agent chosen (the bar and the chips).
const REVIEW_GRAPH = {"nodes": [{"id": "trigger", "kind": "trigger", "x": 40, "y": 80, "config": {"kind": "task", "event": "review_requested", "maxRunsPerHour": 10}}, {"id": "ci", "kind": "wait", "x": 272, "y": 80, "config": {"title": "CI finished on the PR", "for": "ciFinished", "limitMin": 120}}, {"id": "checks", "kind": "condition", "x": 504, "y": 80, "config": {"test": "fields", "title": "CI green, no conflict?", "match": "all", "tests": [{"field": "pr.ci", "op": "isNot", "value": "failure"}, {"field": "pr.conflict", "op": "isNot", "value": "yes"}]}}, {"id": "own", "kind": "condition", "x": 40, "y": 288, "config": {"test": "fields", "title": "Built by another agent?", "match": "all", "tests": [{"field": "task.assignee", "op": "isNot", "value": "zurich"}]}}, {"id": "review", "kind": "agent", "x": 272, "y": 288, "config": {"title": "Review the PR", "agentId": "zurich", "prompt": "You review the pull request of this task: {{pr.url}} (branch {{pr.branch}}, head {{pr.head}}). CI is green. @{{task.assignee}} built it: the earlier messages marked @{{task.assignee}} are theirs, not ", "newTaskEachRun": false, "inThread": true, "verdict": true}}, {"id": "review2", "kind": "agent", "x": 272, "y": 496, "config": {"title": "Review the reviewer's PR", "agentId": "atlas", "prompt": "You review the pull request of this task: {{pr.url}} (branch {{pr.branch}}, head {{pr.head}}). CI is green. @{{task.assignee}} built it: the earlier messages marked @{{task.assignee}} are theirs, not ", "newTaskEachRun": false, "inThread": true, "verdict": true}}, {"id": "merge", "kind": "action", "x": 504, "y": 288, "config": {"do": "mergePr", "title": "Validate + merge the PR"}}, {"id": "done", "kind": "action", "x": 736, "y": 288, "config": {"do": "setStatus", "title": "Task \u2192 Done", "status": "done", "note": ""}}, {"id": "back", "kind": "action", "x": 40, "y": 496, "config": {"do": "setStatus", "title": "Back to the builder", "status": "ready", "note": "{{last.title}}: {{last.exit}} ({{last.summary}}). Back to Ready for @{{task.assignee}}: fix it, push, then task_request_review again."}}], "edges": [{"from": "trigger", "exit": "start", "to": "ci"}, {"from": "ci", "exit": "event", "to": "checks"}, {"from": "ci", "exit": "timed out", "to": "back"}, {"from": "checks", "exit": "yes", "to": "own"}, {"from": "checks", "exit": "no", "to": "back"}, {"from": "own", "exit": "yes", "to": "review"}, {"from": "own", "exit": "no", "to": "review2"}, {"from": "review", "exit": "approved", "to": "merge"}, {"from": "review", "exit": "changes asked", "to": "back"}, {"from": "review2", "exit": "approved", "to": "merge"}, {"from": "review2", "exit": "changes asked", "to": "back"}, {"from": "merge", "exit": "merged", "to": "done"}, {"from": "merge", "exit": "refused", "to": "back"}]};
// The trigger as the API returns it (defaults filled by the schema on save).
REVIEW_GRAPH.nodes[0].config = { from: [], status: [], assignee: [], ...REVIEW_GRAPH.nodes[0].config };
const WORKFLOW_REVIEW = { ...WORKFLOW, id: 'wf_uicheckreview', name: 'Review', origin: 'review', projectId: 'atlas', lastRun: null, recentRuns: [], ...REVIEW_GRAPH };
// #423: the default Triage workflow (triageGraph, prompt cut), on and off.
const TRIAGE_GRAPH = {"nodes":[{"id":"trigger","kind":"trigger","x":40,"y":80,"config":{"kind":"task","event":"created","status":["triage"],"maxRunsPerHour":10}},{"id":"triage","kind":"agent","x":272,"y":80,"config":{"title":"Triage the task","agentId":"atlas","prompt":"Triage {{task.ref}}, a raw idea from Master, into work agents can do (not the work itself).\n- One piece: task_update it (clear title, body with context and acceptance criteria, assignee, priority 0-3)","newTaskEachRun":false,"inThread":true,"verdict":false}},{"id":"still","kind":"condition","x":504,"y":80,"config":{"test":"fields","title":"Still in Triage?","match":"all","tests":[{"field":"task.status","op":"is","value":"triage"}]}},{"id":"failed","kind":"action","x":272,"y":288,"config":{"do":"notify","title":"Tell you it failed","text":"Triage of {{task.ref}} failed: {{last.summary}}. Write in the task to try again."}},{"id":"answer","kind":"wait","x":504,"y":288,"config":{"title":"Your answer in the task","for":"reply","limitMin":43200}}],"edges":[{"from":"trigger","exit":"start","to":"triage"},{"from":"triage","exit":"done","to":"still"},{"from":"triage","exit":"not done","to":"failed"},{"from":"still","exit":"yes","to":"answer"},{"from":"failed","exit":"done","to":"answer"},{"from":"answer","exit":"event","to":"triage"}]};
TRIAGE_GRAPH.nodes[0].config = { from: [], assignee: [], ...TRIAGE_GRAPH.nodes[0].config };
const WORKFLOW_TRIAGE = { ...WORKFLOW, id: 'wf_uichecktriage', name: 'Triage', origin: 'triage', projectId: 'atlas', enabled: true, lastRun: null, recentRuns: [], ...TRIAGE_GRAPH };
const WORKFLOW_TRIAGE_OFF = { ...WORKFLOW_TRIAGE, id: 'wf_uichecktriageoff', enabled: false };
const WORKFLOW_REVIEW_EMPTY = {
  ...WORKFLOW_REVIEW, id: 'wf_uicheckreview0', enabled: true,
  nodes: REVIEW_GRAPH.nodes.map((n) => (n.kind === 'agent' ? { ...n, config: { ...n.config, agentId: null } } : n.id === 'own' ? { ...n, config: { ...n.config, tests: [{ ...n.config.tests[0], value: '' }] } } : n)),
};

// Atlas v2 workflows (#561, mockup §4): a Review workflow with a model step that merges after Master's Accept, the same
// blank (off until set up), a daily schedule opening a new chat each run, one keeping its chat, and a failed one off.
const V2_TRIGGER = { kind: 'task', event: 'review_requested', from: [], status: [], assignee: [], maxRunsPerHour: 10 };
const v2Review = (modelId, when) => ({
  nodes: [
    { id: 'trigger', kind: 'trigger', x: 40, y: 40, config: V2_TRIGGER },
    { id: 'ci', kind: 'wait', x: 272, y: 40, config: { title: 'CI finished on the PR', for: 'ciFinished', limitMin: 120 } },
    { id: 'checks', kind: 'condition', x: 504, y: 40, config: { test: 'fields', title: 'CI green, no conflict?', match: 'all', tests: [{ field: 'pr.ci', op: 'isNot', value: 'failure' }, { field: 'pr.conflict', op: 'isNot', value: 'yes' }] } },
    { id: 'review', kind: 'agent', x: 272, y: 250, config: { title: 'Review the PR', agentId: null, modelId, effort: null, prompt: '', newTaskEachRun: true, inThread: true, verdict: true } },
    { id: 'merge', kind: 'action', x: 504, y: 250, config: { do: 'mergePr', title: 'Merge the PR', when } },
    { id: 'back', kind: 'action', x: 40, y: 250, config: { do: 'setStatus', title: 'Back to the chat', status: 'ready', note: '{{last.title}}: {{last.exit}} ({{last.summary}}).' } },
  ],
  edges: [
    { from: 'trigger', exit: 'start', to: 'ci' }, { from: 'ci', exit: 'event', to: 'checks' }, { from: 'ci', exit: 'timed out', to: 'back' }, { from: 'checks', exit: 'yes', to: 'review' },
    { from: 'checks', exit: 'no', to: 'back' }, { from: 'review', exit: 'approved', to: 'merge' }, { from: 'review', exit: 'changes asked', to: 'back' }, { from: 'merge', exit: 'refused', to: 'back' },
  ],
});
const v2Run = (id, workflowId, number, state, chat, min, reason = null) => ({ id, workflowId, number, state, trigger: 'time', event: null, reason, subject: null, startedAt: wfAgo(min), endedAt: state === 'running' || state === 'waiting' ? null : wfAgo(min - 2), chat, steps: [] });
const V2_BASE = { ...WORKFLOW, origin: null, projectId: 'atlas', commandSteps: [], needsApproval: false, lastError: null, nextRunAt: null, setup: null };
const WORKFLOW_V2_REVIEW = { ...V2_BASE, id: 'wf_v2review', name: 'Review', origin: 'review', enabled: true, ...v2Review('sonnet', 'accept'), recentRuns: Array(10).fill('done'),
  lastRun: v2Run('wr_v2rv199', 'wf_v2review', 11, 'done', { id: 'c_uicheckv5', title: 'Review · PR 199' }, 8 * 60, 'merged') };
const WORKFLOW_V2_BLANK = { ...V2_BASE, id: 'wf_v2blank', name: 'Review', origin: 'review', enabled: false, ...v2Review(null, null), recentRuns: [], lastRun: null,
  setup: 'Off until you pick the review model and how PRs merge.' };
const v2Daily = (id, name, cron, newTaskEachRun, prompt) => ({
  nodes: [
    { id: 'trigger', kind: 'trigger', x: 40, y: 40, config: { kind: 'time', repeat: 'cron', cron, at: null, timezone: 'Europe/Paris' } },
    { id: 'step', kind: 'agent', x: 272, y: 40, config: { title: name, agentId: null, modelId: 'opus', effort: null, prompt, newTaskEachRun } },
  ],
  edges: [{ from: 'trigger', exit: 'start', to: 'step' }],
});
const V2_DAILY_RUNS = [v2Run('wr_v2x2', 'wf_v2daily', 2, 'done', { id: 'c_uicheckv6', title: 'Daily X post · Tue 8 Dec' }, 12 * 60), v2Run('wr_v2x1', 'wf_v2daily', 1, 'done', { id: 'c_uicheckv7', title: 'Daily X post · Mon 7 Dec' }, 36 * 60)];
const WORKFLOW_V2_DAILY = { ...V2_BASE, id: 'wf_v2daily', name: 'Daily X post for @atlasharness', enabled: true, origin: 'schedules', nextRunAt: (() => { const d = new Date(); d.setHours(9, 30, 0, 0); if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1); return d.toISOString(); })(),
  ...v2Daily('wf_v2daily', 'Daily X post for @atlasharness', '30 9 * * *', true, 'Write 3 post ideas for @atlasharness, ask Master to pick one, then post it.'), recentRuns: ['done', 'done'], lastRun: V2_DAILY_RUNS[0] };
const WORKFLOW_V2_GROWTH = { ...V2_BASE, id: 'wf_v2growth', name: 'Atlas growth: weekly numbers', enabled: true, origin: 'schedules', nextRunAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
  ...v2Daily('wf_v2growth', 'Atlas growth: weekly numbers', '0 9 * * 1', false, 'Collect the weekly numbers.'), recentRuns: ['done'], lastRun: v2Run('wr_v2g1', 'wf_v2growth', 1, 'done', { id: 'c_uicheckv8', title: 'Atlas growth: weekly numbers' }, 2 * 1440) };
const WORKFLOW_V2_CITE = { ...V2_BASE, id: 'wf_v2cite', name: 'Weekly AI-citation check', enabled: false, origin: 'schedules', lastError: 'No AI provider API key is set.',
  ...v2Daily('wf_v2cite', 'Weekly AI-citation check', '0 10 * * 1', false, 'Check the AI citations.'), recentRuns: ['failed'], lastRun: v2Run('wr_v2cite', 'wf_v2cite', 3, 'failed', { id: 'c_uicheckv4', title: 'Weekly AI-citation check' }, 2 * 1440, 'No AI provider API key is set.') };
const WORKFLOWS_V2 = [WORKFLOW_V2_REVIEW, WORKFLOW_V2_DAILY, WORKFLOW_V2_GROWTH, WORKFLOW_V2_BLANK, WORKFLOW_V2_CITE];

// Workflows v2 stage 1 (#259): a PR-event workflow whose run is on the modal's task, what the run knows, the fields a
// step can insert, and a workflow the loop guard turned off (the list's « stopped » line, the canvas banner).
const WF_EV_RUN = {
  id: 'wr_uicheckev', workflowId: 'wf_uicheckev', number: 7, state: 'running', trigger: 'pr', event: 'ci_finished', reason: null,
  subject: { cardId: modalCard.id, prUrl: 'https://github.com/csoylu/atlas/pull/245' }, startedAt: wfAgo(3), endedAt: null,
  steps: [WF_STEP(1, 'trigger', 'trigger', 1, 'done', 'start', null, 'CI turned red on PR #245', 3), WF_STEP(2, 'fix', 'agent', 1, 'running', null, modalCard.id, null, 2)],
};
const WORKFLOW_EV = {
  ...WORKFLOW, id: 'wf_uicheckev', name: 'Send red CI back to the builder', projectId: 'atlas', lastRun: WF_EV_RUN, recentRuns: ['done', 'failed', 'running'],
  nodes: [
    { id: 'trigger', kind: 'trigger', x: 40, y: 120, config: { kind: 'pr', event: 'ci_finished', repo: '', base: 'main', result: 'failure', status: [], assignee: [], maxRunsPerHour: 5 } },
    { id: 'fix', kind: 'agent', x: 300, y: 120, config: { title: 'Fix the build', agentId: 'munih', prompt: 'CI is red on {{pr.url}} for {{task.ref}} « {{task.title}} »: fix it.', newTaskEachRun: false } },
  ],
  edges: [{ from: 'trigger', exit: 'start', to: 'fix' }],
};
const WORKFLOW_LOOP = {
  ...WORKFLOW_EV, id: 'wf_uicheckloop', name: 'Re-triage reopened tasks', enabled: false, lastRun: null, recentRuns: ['done', 'done', 'done', 'done', 'done', 'done'],
  lastError: 'loop guard: 6 runs on #245 in the last hour (at most 5)',
  nodes: [{ ...WORKFLOW_EV.nodes[0], config: { kind: 'task', event: 'status_changed', from: [], to: ['ready'], status: [], assignee: [], maxRunsPerHour: 5 } }, WORKFLOW_EV.nodes[1]],
};
// Webhook trigger (#260): a desktop URL whose port changed since the last launch, a payload filter, a skipped last call.
const WORKFLOW_HOOK = {
  ...WORKFLOW_EV, id: 'wf_uicheckhook', name: 'Deploy preview', lastRun: null, recentRuns: [],
  nodes: [
    { id: 'trigger', kind: 'trigger', x: 40, y: 120, config: { kind: 'webhook', filters: [{ field: 'payload.ref', op: 'is', value: 'refs/heads/main' }], maxRunsPerHour: 5 } },
    { id: 'tell', kind: 'action', x: 300, y: 120, config: { do: 'notify', title: 'Tell Master', text: 'Preview deployed: {{payload.after}}' } },
  ],
  edges: [{ from: 'trigger', exit: 'start', to: 'tell' }],
};
const WF_HOOK = {
  path: '/hook/wh_7Qk2uicheckFakeTokenNotARealOne9fA', server: false, localUrl: 'http://127.0.0.1:53120', movedFrom: 52814, port: 53120, createdAt: wfAgo(60),
  lastCall: { at: wfAgo(14), result: 'skipped', reason: 'payload.ref is « refs/heads/feat/a_very_long_unbroken_branch_name_that_must_wrap »', runId: null,
    body: JSON.stringify({ ref: 'refs/heads/feat/a_very_long_unbroken_branch_name_that_must_wrap', after: 'a41c9e0', repository: { full_name: 'datinel/datinel' } }) },
};
const WF_CONTEXT = { runId: WF_EV_RUN.id, fields: {
  'project.name': 'Atlas', 'task.ref': '#245', 'task.title': modalCard.title, 'task.status': modalCard.status, 'pr.url': 'https://github.com/csoylu/atlas/pull/245',
  'pr.number': '245', 'pr.branch': 'feat/259-' + 'a_very_long_unbroken_branch_name_'.repeat(2), 'pr.sha': '8a7bae6', 'event.name': 'ci_finished', 'event.by': 'github',
} };
const WF_FIELDS = Object.entries(WF_CONTEXT.fields).map(([field, example]) => ({ field, label: field.replace('.', ' '), optional: field.startsWith('pr.'), example }));
const TASK_WORKFLOWS = [{ workflowId: WORKFLOW_EV.id, workflowName: WORKFLOW_EV.name, runId: WF_EV_RUN.id, runNumber: 7, state: 'running', step: { nodeId: 'fix', title: 'Fix the build', state: 'running', cardId: modalCard.id } }];

const MEMORY_CHANGES = [
  change(9403, 9301, 'pin', 20, { text: MEMORIES[0].text, kind: 'rule', status: 'active', pinned: false }),
  change(9402, 9303, 'update', 90, { text: 'npm is not on PATH', kind: 'fact', status: 'active', pinned: false }),
  change(9401, 9305, 'stale', 300, { text: MEMORIES[4].text, kind: 'project', status: 'active', pinned: false }, { by: 'user' }),
  change(9400, 9306, 'add', 600, null, { undoneBy: 'user' }),
];
// The weekly cleanup's proposals (#83): every action and status, a long unbroken text.
const proposal = (id, action, memories, o = {}) => ({
  id, cardId: INBOX_CARDS[4].id, action, memoryIds: memories.map((m) => m.id), text: null, kind: null, scope: null, reason: '', status: 'pending',
  createdBy: 'atlas', createdAt: ago(6 * 1440), decidedAt: null, memories, ...o,
});
const PROPOSALS = [
  proposal(9501, 'merge', [MEMORIES[2], mem(9307, 'fact', 'shared', 'The npm binary is not on PATH, use nvm node 24')], { text: 'npm is not on PATH: use ~/.nvm/versions/node/v24.7.0/bin', reason: 'Same fact twice, one shared' }),
  proposal(9502, 'update', [MEMORIES[3]], { kind: 'rule', scope: 'agent:atlas', reason: 'Only atlas works on prod, and it is a standing instruction' }),
  proposal(9503, 'archive', [MEMORIES[4]], { status: 'approved', decidedAt: ago(100), reason: 'Its card is done' }),
  proposal(9504, 'archive', [MEMORIES[0]], { status: 'rejected', decidedAt: ago(90), reason: 'Looks like a one-off instruction' }),
];
const taskTab = (card, active = true) => ({ kind: 'task', card, openedBy: 'master', openedAt: now, focusedAt: now, active });
const libraryTab = (active = true) => ({ kind: 'library', openedBy: 'master', openedAt: now, focusedAt: now, active });
const docTab = (d, active = true) => ({ kind: 'artifact', doc: d, openedBy: d.agentId, openedAt: now, focusedAt: now, section: null, seenVersion: d.version, active, cardTitle: null });
// Ten tabs (#505): the strip scrolls, « 10 ▾ » lists them.
const manyTabs = () => [taskTab(modalCard, false), ...docs.slice(0, 6).map((d) => docTab(d, false)), libraryTab(false), ...FIXTURE_CARDS.slice(0, 2).map((c, i) => taskTab(c, i === 1))].slice(0, 10);
const panelTabs = () =>
  doc ? [{ kind: 'artifact', doc, openedBy: doc.agentId, openedAt: now, focusedAt: now, section: null, seenVersion: doc.version, active: true, cardTitle: null }] : [];

// Files (#303): a file tab in the pane, a small workspace tree with git letters, a real source file in the editor,
// and a chat message whose paths become links (one missing: plain code + tooltip). Nothing is read from the workspace.
const FILE_PATH = 'publish-atlas/packages/ui/src/docPanel.ts';
const FILE_TEXT = readFileSync(join(HERE, '../../packages/ui/src/docPanel.ts'), 'utf8');
const fileTabs = () => [{ kind: 'file', path: FILE_PATH, openedBy: 'master', openedAt: now, focusedAt: now, line: 12, active: true }];
const wsEntry = (path, dir, git = null) => ({ name: path.split('/').pop(), path, dir, git });
const WS_TREE = {
  '': [wsEntry('data', true), wsEntry('docs', true, 'A'), wsEntry('publish-atlas', true, 'M'), wsEntry('screenshots', true, 'A'), wsEntry('CLAUDE.md', false)],
  'publish-atlas': [wsEntry('publish-atlas/packages', true, 'M'), wsEntry('publish-atlas/README.md', false)],
  'publish-atlas/packages': [wsEntry('publish-atlas/packages/ui', true, 'M')],
  'publish-atlas/packages/ui': [wsEntry('publish-atlas/packages/ui/src', true, 'M')],
  'publish-atlas/packages/ui/src': [wsEntry('publish-atlas/packages/ui/src/DocPanel.tsx', false), wsEntry(FILE_PATH, false, 'M'), wsEntry('publish-atlas/packages/ui/src/a-deliberately-long-file-name-for-the-tree.ts', false, 'A')],
};
const FILE_LINKS = { 'packages/ui/src/docPanel.ts': FILE_PATH, 'docs/empty-states.md': 'docs/empty-states.md', 'src/pages/Search.tsx': null };
const FILE_MSGS = [
  tmsg('assistant', 'atlas', [{ type: 'text', text: 'I fixed the panel width rule in `packages/ui/src/docPanel.ts:12` and the copy in `docs/empty-states.md`. I did not touch `src/pages/Search.tsx`: it does not exist yet.' }]),
];

// The chat's browser (#306): a browser tab in the pane in each state the mockup draws. The page itself is a native
// view of the desktop app (absent here): the screens check the bar, the agent driving with Stop (#525), the strips and
// the empty states.
const browserTab = (state) => {
  const base = { chatId: chat.id, projectId: 'atlas', agentId: 'atlas', url: 'http://localhost:5173/tenders?q=road+maintenance', title: 'Tenders', loading: false, error: null, crashed: false, agentUsed: true, running: true, stopped: false, via: null, action: { verb: 'clicked', target: 'Search', point: { x: 120, y: 80 }, at: new Date().toISOString() }, updatedAt: now };
  // #525: Master stopped the agent's browser work: off for the rest of the run, a quiet « Stopped for this run ».
  if (state === 'stopped') return { ...base, stopped: true, action: null };
  // No run of the agent: no Stop, the bar has only the page.
  if (state === 'idle') return { ...base, running: false, action: null };
  if (state === 'empty') return { ...base, url: null, title: '', running: false, agentUsed: false, action: null };
  if (state === 'loading') return { ...base, loading: true, action: null, running: false, via: 'typed' };
  if (state === 'link') return { ...base, url: 'https://github.com/csoylu/atlas/pull/107', title: 'Pull request #107', running: false, agentUsed: false, via: 'link', action: null };
  if (state === 'blocked') return { ...base, url: 'https://api.github.com/', title: '', action: null, error: "api.github.com is not in this workspace's allowed hosts (Settings → Workspaces)" };
  if (state === 'crash') return { ...base, crashed: true, action: null };
  return base;
};
const browserTabs = (state) => [{ kind: 'browser', tab: browserTab(state), openedAt: now, focusedAt: now, active: true }];
const BROWSER_RECENT = [
  { ...browserTab('agent'), chatId: 'c_uicheck_b1', url: 'http://localhost:5173/', title: 'Atlas dev', updatedAt: now },
  { ...browserTab('agent'), chatId: 'c_uicheck_b2', url: 'https://github.com/csoylu/atlas', title: 'csoylu/atlas', updatedAt: ago(60 * 26) },
];

// Memory has its own screens below (fixtures, edit, deep links).
const PJ2 = 'uicheck-datinel'; // the fixture project's id (#217)
const PJ3 = 'uicheck-houses'; // a fixture project without a repo (#559): one shared folder, two files, a granted secret
const PJ3_FILES = [
  { path: 'quotes/builder-quote-house-2-with-a-very-long-file-name-for-the-overflow-check.pdf', size: 482_113, modifiedAt: '2026-12-07T10:00:00.000Z' },
  { path: 'plan.md', size: 1_240, modifiedAt: '2026-12-06T10:00:00.000Z' },
];
const SETTINGS = ['agents', 'agents/atlas', 'board', 'subscriptions', 'api-keys', 'local', 'model-list', 'usage', 'profile', 'appearance', 'voice', 'about'];
// Settings → Secrets (#209): every row kind (granted to some, to all, to none, made by an agent, waiting for a value,
// model keys) on the desktop keychain, then the same list on a locked server (the sidebar badge, the unlock panel).
const secretRow = (name, o) => ({ name, description: '', kind: 'agent', grant: 'none', agents: [], project: null, hasValue: true, createdBy: 'user', createdCard: null, createdAt: secAgo(86400 * 6), updatedAt: secAgo(86400 * 6), updatedBy: 'user', lastUsedAt: null, lastUsedBy: null, waitingCard: null, ...o });
const SECRET_ROWS = [
  secretRow('ALCHEMY_RPC_URL', { description: 'Ethereum mainnet JSON-RPC (Alchemy). The key is part of the URL.', grant: 'all', lastUsedAt: secAgo(840), lastUsedBy: agent }),
  secretRow('ETHERSCAN_KEY', { description: 'Etherscan API, free tier: balances, transactions, contract ABIs', grant: 'agents', agents: [agent], lastUsedAt: secAgo(7200), lastUsedBy: agent }),
  secretRow('A_DELIBERATELY_VERY_LONG_SECRET_NAME_THAT_MUST_WRAP_ON_A_PHONE', { description: 'A long description that must wrap inside the row on a phone screen instead of pushing the page wider than the screen.', createdBy: agent, grant: 'agents', agents: [agent] }),
  secretRow('DUNE_API_KEY', { description: 'Dune Analytics API, to run the saved holder queries', hasValue: false, createdBy: agent, grant: 'agents', agents: [agent], waitingCard: 'c_uicheck_none' }),
  secretRow('ANTHROPIC_API_KEY', { kind: 'model_key' }),
  secretRow('OPENROUTER_API_KEY', { kind: 'model_key' }),
];
const SANDBOX_OK = { enabled: true, kind: 'seatbelt', ok: true, reason: null };
const SANDBOX_DOWN = { enabled: true, kind: 'seatbelt', ok: false, reason: 'sandbox-exec: command not found' };
const SECRET_STATUS = { kind: 'keychain', exists: true, locked: false, since: null, source: null, error: null };
const SECRET_LOCKED = { kind: 'file', exists: true, locked: true, since: secAgo(3600), source: null, error: null };
const secretList = (status) => ({ store: status.kind === 'keychain' ? 'macOS Keychain' : 'Encrypted file', status, names: SECRET_ROWS.filter((r) => r.hasValue).map((r) => r.name), secrets: SECRET_ROWS });

/** name, hash, selector that means "loaded", fixtures on, key labels to OCR. */
// Quotes in a chat (#367): select the start of an agent paragraph, then the pill (desktop) or the dock (phone) opens
// the note box. Shared by the two quote screens.
const QUOTE_OPEN = `const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const id = location.hash.split('/')[2].split('?')[0]; const p = [...document.querySelectorAll('.msg.assistant [data-qseq] p')].find((e) => e.textContent.length > 60); if (!p) throw new Error('no agent paragraph to quote'); p.scrollIntoView({ block: 'center' }); const t = document.createTreeWalker(p, NodeFilter.SHOW_TEXT).nextNode(); const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, Math.min(t.length, 40)); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); await wait(200); if (innerWidth < 500) { const d = document.querySelector('.qt-dock button'); if (!d) throw new Error('no « Quote selection » dock on a phone'); if (document.querySelector('.qt-pop:not(.dock)')) throw new Error('a desktop pill on a phone'); d.click(); } else { document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); await wait(200); if (!document.querySelector('.qt-pop:not(.off)')) throw new Error('no Quote pill after a selection in one message'); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true })); } await wait(200); const ta = document.querySelector('.qt-box textarea'); if (!ta) throw new Error('Q / the dock opened no note box'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, 'Yes, one family'); ta.dispatchEvent(new Event('input', { bubbles: true })); await wait(100);`;
// The sidebar folded to its icons (#397): 56 px, no name showing, every icon with its tooltip. A wide window only;
// the state is left in React only (the next screen reloads unfolded).
const FOLD = `if (innerWidth <= 900) { document.body.dataset.foldOk = '1'; return; } document.querySelector('.side-toggle').click(); await new Promise((r) => setTimeout(r, 400)); localStorage.removeItem('atlas.sidebar'); const sb = document.querySelector('aside.sidebar'), w = Math.round(sb.getBoundingClientRect().width); if (w !== 56) throw new Error('folded sidebar ' + w + 'px, want 56'); if (sb.scrollWidth > sb.clientWidth) throw new Error('the folded sidebar overflows sideways'); const bare = [...sb.querySelectorAll('button')].filter((b) => b.offsetParent && !b.title); if (bare.length) throw new Error(bare.length + ' folded sidebar icons without a tooltip'); const named = [...sb.querySelectorAll('.nav-item > span:not(.dot-avatar):not(.nav-count):not(.live-fly):not(.unread-dot), .side-proj-name, .me-name')].filter((e) => e.offsetParent); if (named.length) throw new Error('names still showing in the folded sidebar'); document.body.dataset.foldOk = '1';`;
const SCREENS = [
  { name: 'chat', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, keys: ['.chat-pin-title', '.chat-pins-lbl', '.chat-pin-count', '.msg .who', '.nav-item'] },
  { name: 'chat-folded', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, then: { js: FOLD, ready: 'body[data-fold-ok]' }, keys: ['.chat-pin-title', '.msg .who'] },
  { name: 'board-folded-2', hash: '#/board', ready: '.board', projects2: true, then: { js: FOLD, ready: 'body[data-fold-ok]' }, keys: ['.board .name'] },
  // The composer starts at 4 lines, grows to 40% of the window, then scrolls inside, and shrinks back (#102).
  // Quotes (#367): the note box under the passage (a sheet on a phone).
  { name: 'chat-quote', hash: `#/chat/${chat.id}`, ready: '.msg.assistant [data-qseq]', then: { js: QUOTE_OPEN + ` if (innerWidth < 500 && !document.querySelector('.qt-box.sheet')) throw new Error('the note box is no sheet on a phone'); ta.dataset.ok = '1';`, ready: '.qt-box textarea[data-ok]' }, keys: ['.qt-box .cm-box-what', '.qt-box .btn'] },
  // ↵ adds it as a chip; the passage stays underlined with its number. The chip leaves storage at once (still on screen).
  { name: 'chat-quote-chip', hash: `#/chat/${chat.id}`, ready: '.msg.assistant [data-qseq]', then: { js: QUOTE_OPEN + ` ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await wait(250); if (document.querySelector('.qt-box')) throw new Error('↵ did not close the note box'); const chips = document.querySelectorAll('.qt-chip'); if (chips.length !== 1) throw new Error(chips.length + ' quote chips, want 1'); if (!document.querySelector('.qt-mark') || !document.querySelector('.qt-n')) throw new Error('the waiting passage is not underlined with its number'); localStorage.removeItem('atlas.comments.' + id); /* shown, not kept for the next screens */ document.querySelector('.composer').dataset.quoteOk = '1';`, ready: '.composer[data-quote-ok]' }, keys: ['.qt-chip .cm-chip-t', '.msg .who'] },
  { name: 'chat-composer', hash: `#/chat/${chat.id}`, ready: '.composer textarea', then: { js: `const ta = document.querySelector('.composer textarea'); const send = document.querySelector('.composer .send-btn'); if (!ta || !send) throw new Error('no composer'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; const type = async (v) => { ta.focus(); set.call(ta, v); ta.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 150)); return ta.getBoundingClientRect().height; }; const lh = parseFloat(getComputedStyle(ta).lineHeight), cap = Math.round((visualViewport?.height ?? innerHeight) * 0.4); const start = await type(''), five = await type('a\\nb\\nc\\nd\\ne\\nf'), full = await type(Array.from({ length: 30 }, (_, i) => 'line ' + i).join('\\n')); const sendBottom = send.getBoundingClientRect().bottom, scrolls = ta.scrollHeight > ta.clientHeight + 1 && getComputedStyle(ta).overflowY === 'auto'; const back = await type(''); const bad = []; if (start < lh - 1 || start > lh * 2) bad.push('starts at ' + start + 'px, not one line of ' + lh + 'px (#271)'); if (five <= start) bad.push('does not grow with 6 lines (' + five + 'px)'); if (full > cap + 1 || full < cap - lh) bad.push('30 lines give ' + full + 'px, cap is ' + cap + 'px'); if (!scrolls) bad.push('does not scroll inside at the cap'); if (sendBottom > innerHeight) bad.push('send button below the window (' + sendBottom + ' > ' + innerHeight + ')'); if (Math.abs(back - start) > 1) bad.push('does not shrink back after clearing (' + back + ' vs ' + start + ')'); if (bad.length) throw new Error('composer (#102): ' + bad.join('; ')); ta.blur(); ta.dataset.growOk = '1';`, ready: '.composer textarea[data-grow-ok]' }, keys: ['.msg .who'] },
  ...(amsgTask && amsgIn
    ? [
        { name: 'chat-amsg', hash: `#/chat/${chat.id}?card=${amsgTask.id}`, pane: true, ready: '.sd-taskview .chat-row.amsg', then: { js: `const p = document.querySelector('.sd-taskview'); const n = p.querySelectorAll('.chat-row.amsg').length; if (n < 4) throw new Error(n + ' message cards in the task, want 4 (2 sent, 1 answer, 1 received)'); if (!p.querySelector('.chat-row.amsg.out .badge.ok')) throw new Error('the sent message has no Answered badge'); const re = p.querySelector('.amsg-re'); if (!re) throw new Error('the answer has no « Re: »'); re.click(); await new Promise((r) => setTimeout(r, 150)); if (!p.querySelector('.amsg-flash')) throw new Error('the jump back to the message lit nothing'); p.dataset.amsgOk = '1';`, ready: '.sd-taskview[data-amsg-ok]' }, keys: ['.chat-row.amsg .chat-row-verb', '.chat-row.amsg .amsg-who', '.amsg-foot > span'] },
        { name: 'chat-amsg-in', hash: `#/chat/${chat.id}?card=${amsgIn.id}`, pane: true, ready: '.sd-taskview .chat-row.amsg', then: { js: `const c = document.querySelector('.sd-taskview .chat-row.amsg'); if (!c.querySelector('.amsg-foot')) throw new Error('the received card has no foot'); if (!document.querySelector('.amsg-sent')) throw new Error('no « Sent back » under the answer'); c.scrollIntoView({ block: 'start' }); document.body.dataset.amsgOk = '1';`, ready: 'body[data-amsg-ok]' }, keys: ['.chat-row.amsg .chat-row-verb', '.chat-row.amsg .amsg-who', '.amsg-foot > span', '.amsg-sent'] },
      ]
    : []),
  ...(treeParent && treeKid
    ? [
        // The parent: one card per sub-chat (working with its grandchild, done with its result, failed with Retry,
        // stopped, queued), the working one pinned above the composer, « Stop all » in the run line; the sidebar tree
        // (desktop) has the five state marks and a dashed branch for the stopped one.
        { name: 'chat-tree', hash: `#/chat/${treeParent.id}`, ready: '.k-list .kid', then: { js: `const n = document.querySelectorAll('.k-list .kid').length; if (n !== 6) throw new Error(n + ' sub-chat cards, want 6'); for (const st of ['working', 'done', 'failed', 'stopped', 'queued', 'asking']) if (!document.querySelector('.k-list .kid[data-state=' + st + ']')) throw new Error('no ' + st + ' card'); if (!document.querySelector('.kid[data-state=asking] .k-ask .k-opts .btn.primary')) throw new Error('the asking card shows no question with options (#544)'); if (!document.querySelector('.kid[data-state=asking] .k-ask .artifact')) throw new Error('the question shows no artifact'); if (!document.querySelector('.kid[data-state=done] .k-proof .pr-pill.ok')) throw new Error('the done card shows no PR proof (#544)'); const acc = [...document.querySelectorAll('.kid[data-state=done] .k-opts .btn.primary')].find((b) => b.textContent === 'Accept'); if (!acc || acc.disabled) throw new Error('no live Accept on the validated PR (#544)'); if (!document.querySelector('.k-dock .kid[data-state=working]')) throw new Error('the working child is not pinned above the composer'); if (!document.querySelector('.k-res-text')) throw new Error('the done card shows no result'); if (!document.querySelector('.k-sub')) throw new Error('the working card does not list its grandchild'); if (!/Stop all/.test(document.querySelector('.run-status.tree')?.textContent ?? '')) throw new Error('no « Stop all » line'); if (innerWidth > 900) { for (const st of ['working', 'done', 'failed', 'stopped', 'queued', 'asking']) if (!document.querySelector('.sidebar .ct-node[data-state=' + st + ']')) throw new Error('sidebar: no ' + st + ' chat'); if (getComputedStyle(document.querySelector('.sidebar .ct-node[data-state=stopped] > .ct-br')).borderLeftStyle !== 'dashed') throw new Error('the stopped branch is not dashed'); } document.querySelector('.k-list').scrollIntoView({ block: 'start' }); document.body.dataset.treeOk = '1';`, ready: 'body[data-tree-ok]' }, keys: ['.k-list .kid .k-t', '.k-list .kid .k-st', '.run-status.tree', '.ct-t', '.k-ask p', '.k-ask .k-opts .btn', '.k-proof .k-pt'] },
        // A child asked Master (#544): its card in the parent with the question, its artifact and the options.
        { name: 'chat-tree-ask', hash: `#/chat/${treeParent.id}`, ready: '.kid[data-state=asking] .k-ask', then: { js: `const k = document.querySelector('.kid[data-state=asking]'); if (k.querySelector('.k-opts .btn.primary')?.title !== 'Recommended') throw new Error('the first option is not the recommended one'); k.scrollIntoView({ block: 'center' }); document.body.dataset.askOk = '1';`, ready: 'body[data-ask-ok]' }, keys: ['.kid[data-state=asking] .k-t', '.kid[data-state=asking] .k-st', '.k-ask p', '.k-ask .art-title', '.k-ask .k-opts .btn'] },
        // The same question in Inbox → Needs you (the engine's own inbox, not the fixture): asked, its options, one tap.
        ...(treeAsk ? [{ name: 'chat-tree-inbox', hash: `#/inbox/${treeAsk.id}`, ready: '.ibx-q.ask .ibx-opt', then: { js: `if (!/asks/.test(document.querySelector('.ibx-meta')?.textContent ?? '')) throw new Error('the item does not say « asks »'); document.body.dataset.ibxOk = '1';`, ready: 'body[data-ibx-ok]' }, keys: ['.ibx-dh .ibx-title', '.ibx-optt', '.ibx-meta b'] }] : []),
        // A child: the lineage in the breadcrumb, « Started by » first.
        ...(treeDone && reviewWf
          ? [
              { name: 'chat-review-tree', hash: `#/chat/${treeParent.id}`, ready: '.k-sub', then: { js: `const l = [...document.querySelectorAll('.k-sub')].find((x) => x.textContent.includes('Review · PR 195')); if (!l) throw new Error('the review chat is not a line on the card it reviews'); if (innerWidth > 900 && [...document.querySelectorAll('.sidebar .ct-t')].some((x) => x.textContent.includes('Review · PR 195'))) throw new Error('sidebar: the review chat is a workflow run chat, kept out of the sidebar (#560, decision 1a)'); l.scrollIntoView({ block: 'center' }); document.body.dataset.rvOk = '1';`, ready: 'body[data-rv-ok]' }, keys: ['.k-sub-t', '.ct-t'] },
              { name: 'chat-review-inbox', hash: `#/inbox/${treeDone.id}:pr195`, ready: '.ibx-q.review .k-proof', then: { js: `const b = [...document.querySelectorAll('.ibx-actions button')].map((x) => x.textContent); if (!b.includes('Accept') || !b.includes('Send back…')) throw new Error('no Accept / Send back… (' + b + ')'); if (!/waits for your Accept/.test(document.querySelector('.ibx-k')?.textContent ?? '')) throw new Error('the item does not say it waits for your Accept'); document.body.dataset.accOk = '1';`, ready: 'body[data-acc-ok]' }, keys: ['.ibx-dh .ibx-title', '.ibx-k', '.k-proof .k-pt', '.ibx-actions button'] },
              { name: 'chat-review-sendback', hash: `#/inbox/${treeDone.id}:pr195`, ready: '.ibx-q.review .k-proof', then: { js: `[...document.querySelectorAll('.ibx-actions button')].find((x) => x.textContent === 'Send back…').click(); await new Promise((r) => setTimeout(r, 100)); if (!document.querySelector('.ibx-reply textarea')) throw new Error('Send back… opens no text box'); document.body.dataset.sbOk = '1';`, ready: 'body[data-sb-ok]' }, keys: ['.ibx-reply button'] },
              { name: 'workflow-merge-when', hash: `#/workflows/${reviewWf.id}/step/merge`, ready: '.wf-side [aria-label=Merge], .wf-phone', then: { js: `if (document.querySelector('.wf-side') && !/After Master's Accept/.test(document.querySelector('.wf-side [aria-label=Merge] .wf-tk.on')?.textContent ?? '')) throw new Error('the merge step does not show « After Master\\'s Accept » chosen'); document.body.dataset.mwOk = '1';`, ready: 'body[data-mw-ok]' }, keys: ['.wf-side .sd-head b', '.wf-tk .tkt b'] },
              { name: 'workflow-wait-accept', hash: `#/workflows/${reviewWf.id}/runs/wr_fixture_acc`, ready: '.wf-run, .wf-phone', then: { js: `if (document.querySelector('.wf-run') && !document.body.textContent.includes('Waiting for your Accept')) throw new Error('the run does not say « Waiting for your Accept »'); document.body.dataset.waOk = '1';`, ready: 'body[data-wa-ok]' }, keys: ['.wf-title', '.wf-runs button'] },
              { name: 'workflow-wait-ci', hash: `#/workflows/${reviewWf.id}/runs/wr_fixture_ci`, ready: '.wf-run, .wf-phone', then: { js: `if (document.querySelector('.wf-run')) { if (!document.body.textContent.includes('Waiting until: CI finished on the PR')) throw new Error('the wait step does not say what it waits for'); if ([...document.querySelectorAll('.wf-run .st-chip')].some((x) => x.textContent === 'Waiting for you')) throw new Error('a Wait step says « Waiting for you »'); } document.body.dataset.wcOk = '1';`, ready: 'body[data-wc-ok]' }, keys: ['.wf-title', '.wf-runs button'] },
            ]
          : []),
        { name: 'chat-tree-kid', hash: `#/chat/${treeKid.id}`, ready: '.k-started', then: { js: `if (!document.querySelector('.crumb .crumb-link')) throw new Error('no parent in the breadcrumb'); document.body.dataset.kidOk = '1';`, ready: 'body[data-kid-ok]' }, keys: ['.k-started .chat-row-verb', '.k-started .k-parent', '.crumb-link'] },
      ]
    : []),
  { name: 'chat-reports', hash: `#/chat/${chat.id}`, ready: '.card-report', reports: true, then: { js: `const row = [...document.querySelectorAll('.card-report')].find((r) => r.querySelector('.chat-row-ref')?.textContent === '#9157'); if (!row) throw new Error('no #9157 report row: ' + document.querySelectorAll('.card-report').length + ' report rows, ' + location.hash + ' ' + document.body.innerText.slice(0, 400)); if (row.querySelector('.chat-row-body')) throw new Error('#9157 expands: a task note is one row (#143)'); if (!row.querySelector('.tn-sum')) throw new Error('#9157 has no summary line'); if (row.tagName !== 'A' || !row.getAttribute('href').includes('card=')) throw new Error('#9157 does not open its task (#271): ' + row.outerHTML.slice(0, 200)); if (row.getBoundingClientRect().height > 50) throw new Error('#9157 takes more than one line (#271): ' + row.getBoundingClientRect().height + 'px'); const mem = [...document.querySelectorAll('.sys-row.mem-quiet')].at(-1); if (!mem || !mem.textContent.includes('3 memories changed')) throw new Error('the two fixture notes are not one « 3 memories changed » row: ' + mem?.textContent); mem.querySelector('.chat-row-line').click(); await new Promise((r) => setTimeout(r, 100)); const list = mem.querySelector('.mem-list'); if (!list || list.children.length !== 3) throw new Error('memory row: want 3 lines, got ' + (list?.children.length ?? 'none')); list.scrollIntoView({ block: 'center' });`, ready: '.mem-list' }, keys: ['.chat-row-ref', '.card-report .chat-row-obj', '.tn-sum', '.mem-quiet .chat-row-verb'] },
  { name: 'chat-tools', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps', tools: true, then: { js: `const grp = [...document.querySelectorAll('.chat-row.steps:not(.running)')].filter((g) => g.querySelector(':scope > .chat-row-line .badge.bad')).at(-1); const g = grp.querySelector(':scope > .chat-row-line'); g.click(); await new Promise((r) => setTimeout(r, 100)); const f = grp.querySelector('.chat-row.nested.tone-bad > .chat-row-line'); f.click(); await new Promise((r) => setTimeout(r, 100)); g.scrollIntoView({ block: 'start' });`, ready: '.chat-row.nested.tone-bad .chat-row-body' }, keys: ['.chat-row.steps > .chat-row-line .chat-row-verb', '.chat-row.steps > .chat-row-line .chat-row-rest', '.chat-row.nested .chat-row-obj', '.chat-row .badge', '.artifact .art-title'] },
  { name: 'chat-tools-cards', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps', tools: true, then: { js: `const grp = [...document.querySelectorAll('.chat-row.steps')].filter((g) => g.querySelector(':scope > .chat-row-line .row-ic.rowic-cardp')).at(-1); const g = grp.querySelector(':scope > .chat-row-line'); g.click(); await new Promise((r) => setTimeout(r, 100)); for (const l of grp.querySelectorAll('.chat-row.nested > .chat-row-line.expandable')) l.click(); await new Promise((r) => setTimeout(r, 150)); g.scrollIntoView({ block: 'start' });`, ready: '.step-chip' }, keys: ['.chat-row.nested .chat-row-ref', '.chat-row.nested .chat-row-obj', '.step-chip-title', '.step-chip small', '.step-board-st', '.step-hit-t'] },
  { name: 'chat-tools-files', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps', tools: true, then: { js: `const grp = [...document.querySelectorAll('.chat-row.steps')].find((g) => g.querySelector(':scope > .chat-row-line').textContent.includes('12 steps')); const g = grp.querySelector(':scope > .chat-row-line'); g.click(); await new Promise((r) => setTimeout(r, 100)); for (const l of grp.querySelectorAll('.chat-row.nested > .chat-row-line.expandable')) l.click(); await new Promise((r) => setTimeout(r, 150)); g.scrollIntoView({ block: 'start' });`, ready: '.fv-term' }, keys: ['.fv-head .fv-name', '.fv-gpath .fv-name', '.fv-btn', '.fv-exit .badge'] },
  { name: 'chat-tools-memory', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps', tools: true, then: { js: `const grp = [...document.querySelectorAll('.chat-row.steps')].filter((g) => g.querySelector(':scope > .chat-row-line .row-ic.rowic-mem')).at(-1); const g = grp.querySelector(':scope > .chat-row-line'); g.click(); await new Promise((r) => setTimeout(r, 100)); for (const l of grp.querySelectorAll('.chat-row.nested > .chat-row-line.expandable')) l.click(); await new Promise((r) => setTimeout(r, 150)); g.scrollIntoView({ block: 'start' });`, ready: '.step-foot' }, keys: ['.chat-row.nested .chat-row-obj', '.step-list-t', '.step-kv > span', '.step-foot'] },
  { name: 'chat-tools-web', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps', tools: true, then: { js: `const grp = [...document.querySelectorAll('.chat-row.steps')].filter((g) => g.querySelector(':scope > .chat-row-line .row-ic.rowic-globe, :scope > .chat-row-line .row-ic.rowic-link')).at(-1); const g = grp.querySelector(':scope > .chat-row-line'); g.click(); await new Promise((r) => setTimeout(r, 100)); for (const l of grp.querySelectorAll('.chat-row.nested > .chat-row-line.expandable')) l.click(); await new Promise((r) => setTimeout(r, 150)); grp.querySelector('.web-results + .chat-row-open')?.click(); await new Promise((r) => setTimeout(r, 100)); g.scrollIntoView({ block: 'start' });`, ready: '.web-excerpt' }, keys: ['.chat-row.nested .chat-row-obj', '.web-hit-t', '.web-open', '.chat-row.nested.tone-bad .chat-row-rest'] },
  // The merged toast (#265) over a chat with pins: a live review → done of a fixture task, played on the page's socket.
  { name: 'chat-toast', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, then: { js: `const ws = window.__uicheckWs; if (!ws) throw new Error('no event stream'); const c = (await (await fetch('/api/cards')).json()).find((x) => x.id === 'c_uicheck4' && x.status === 'review'); if (!c) throw new Error('no fixture c_uicheck4 in review'); ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'card.updated', card: { ...c, number: 9158, status: 'done', prs: [{ repo: 'csoylu/atlas', number: 76, url: 'https://github.com/csoylu/atlas/pull/76', branch: 'feat/9156-docs', base: 'main', headSha: 'abc1234', state: 'merged', mergeSha: 'def5678', mergeable: true, ci: 'success', ciFailed: null, qa: 'success', qaDescription: null, checkedAt: null, error: null, errorSince: null, reviewedSha: null }] } }) }));`, ready: '.toast' }, keys: ['.toast-text', '.toast .btn'] },
  // #265: the toast row (under 900 px it is in the flow) never makes the chat jump: a chat at its bottom stays there while it
  // comes and goes (6 s), a chat scrolled up keeps its position.
  { name: 'chat-toast-bottom', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, then: { js: `const ws = window.__uicheckWs; if (!ws) throw new Error('no event stream'); const c = (await (await fetch('/api/cards')).json()).find((x) => x.id === 'c_uicheck4' && x.status === 'review'); if (!c) throw new Error('no fixture c_uicheck4 in review'); const gap = () => { const el = document.querySelector('.chat'); return el.scrollHeight - el.scrollTop - el.clientHeight; }; const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const el = document.querySelector('.chat'); el.scrollTop = el.scrollHeight; await frames(); if (gap() > 4) throw new Error('chat not at its bottom before the toast: ' + gap());ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'card.updated', card: { ...c, number: 9158, status: 'done', prs: [{ repo: 'csoylu/atlas', number: 76, url: 'https://github.com/csoylu/atlas/pull/76', branch: 'feat/9156-docs', base: 'main', headSha: 'abc1234', state: 'merged', mergeSha: 'def5678', mergeable: true, ci: 'success', ciFailed: null, qa: 'success', qaDescription: null, checkedAt: null, error: null, errorSince: null, reviewedSha: null }] } }) })); for (let i = 0; i < 40 && !document.querySelector('.toast'); i++) await new Promise((r) => setTimeout(r, 50)); if (!document.querySelector('.toast')) throw new Error('no toast'); await frames(); if (gap() > 4) throw new Error('the toast appearing moved the chat off its bottom by ' + Math.round(gap()) + 'px'); for (let i = 0; i < 160 && document.querySelector('.toast'); i++) await new Promise((r) => setTimeout(r, 50)); if (document.querySelector('.toast')) throw new Error('the toast did not go after 6 s'); await frames(); if (gap() > 4) throw new Error('the toast leaving moved the chat off its bottom by ' + Math.round(gap()) + 'px');`, ready: '.composer' }, keys: [] },
  { name: 'chat-toast-up', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, then: { js: `const ws = window.__uicheckWs; if (!ws) throw new Error('no event stream'); const c = (await (await fetch('/api/cards')).json()).find((x) => x.id === 'c_uicheck4' && x.status === 'review'); if (!c) throw new Error('no fixture c_uicheck4 in review'); const gap = () => { const el = document.querySelector('.chat'); return el.scrollHeight - el.scrollTop - el.clientHeight; }; const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); const el = document.querySelector('.chat'); el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 300); await frames(); const top = el.scrollTop; if (top < 1) throw new Error('chat too short to scroll up');ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'card.updated', card: { ...c, number: 9158, status: 'done', prs: [{ repo: 'csoylu/atlas', number: 76, url: 'https://github.com/csoylu/atlas/pull/76', branch: 'feat/9156-docs', base: 'main', headSha: 'abc1234', state: 'merged', mergeSha: 'def5678', mergeable: true, ci: 'success', ciFailed: null, qa: 'success', qaDescription: null, checkedAt: null, error: null, errorSince: null, reviewedSha: null }] } }) })); for (let i = 0; i < 40 && !document.querySelector('.toast'); i++) await new Promise((r) => setTimeout(r, 50)); await frames(); if (Math.abs(el.scrollTop - top) > 1) throw new Error('a chat scrolled up moved when the toast appeared: ' + top + ' → ' + el.scrollTop);`, ready: '.toast' }, keys: ['.toast-text'] },
  { name: 'chat-tools-pins', hash: `#/chat/${chat.id}`, tools: true, ready: '.artifact .art-upd', then: { js: `document.querySelector('.artifact .art-upd').closest('.artifact').scrollIntoView({ block: 'center' });`, ready: '.artifact' }, keys: ['.artifact .art-title', '.artifact .art-meta', '.chat-row.step .chat-row-verb'] },
  { name: 'chat-system', hash: `#/chat/${chat.id}`, ready: '.sys-row', system: true, then: { js: `document.querySelector('.sys-rewind > .chat-row-line').click(); if (!document.querySelector('.chat-row.amsg .amsg-text')) throw new Error('the message from another task is no open message card (#441)'); await new Promise((r) => setTimeout(r, 150)); document.querySelector('.sys-play').scrollIntoView({ block: 'start' });`, ready: '.rw-groups' }, keys: ['.sys-row .chat-row-verb', '.sys-row .chat-row-obj', '.sys-foot .chat-row-open', '.rw-groups .rw-what'] },
  // #138: « Rewind to here » on the user's message: the dialog lists files and side effects, undone and kept.
  { name: 'chat-rewind', hash: `#/chat/${chat.id}`, ready: '.sys-row', system: true, then: { js: `document.querySelectorAll('.msg-action[aria-label="Rewind to here"]')[0].click();`, ready: '.rewind-confirm .rw-groups' }, keys: ['.rewind-confirm h2', '.rewind-confirm .rw-head', '.rewind-confirm .rw-what', '.rewind-confirm .rw-act'] },
  { name: 'chat-rewind-row', hash: `#/chat/${chat.id}`, ready: '.sys-rewind', system: true, then: { js: `document.querySelector('.sys-rewind > .chat-row-line').click(); await new Promise((r) => setTimeout(r, 150)); document.querySelector('.sys-rewind').scrollIntoView({ block: 'start' });`, ready: '.sys-rewind .rw-groups' }, keys: ['.sys-rewind .chat-row-verb', '.sys-rewind .rw-head', '.sys-rewind .rw-what', '.sys-rewind .sys-foot .chat-row-open'] },
  { name: 'chat-system-end', hash: `#/chat/${chat.id}`, ready: '.sys-alert .sys-foot', system: true, keys: ['.sys-alert .chat-row-verb', '.sys-foot .chat-row-open'] },
  { name: 'chat-refs', hash: `#/chat/${chat.id}`, ready: '.msg .md p .prose-ref', table: true, then: { js: `const p = [...document.querySelectorAll('.msg .md p')].find((e) => e.textContent.includes('finished the storage part')); if (!p) throw new Error('no #140 paragraph'); p.scrollIntoView({ block: 'center' }); const refs = [...p.querySelectorAll('.prose-ref')]; const bad = []; if (refs.length !== 2) bad.push(refs.length + ' prose refs, want 2'); const lum = (c) => { const [r, g, b] = c.match(/[\\d.]+/g).slice(0, 3).map((v) => { v = v / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }; const bg = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; const a = c.match(/[\\d.]+/g); if (a && (a.length < 4 || +a[3] > 0.5)) return c; } return 'rgb(255,255,255)'; }; const ps = getComputedStyle(p); for (const r of refs) { const s = getComputedStyle(r); if (s.fontSize !== ps.fontSize || s.lineHeight !== ps.lineHeight) bad.push(r.textContent + ': ' + s.fontSize + '/' + s.lineHeight + ' vs text ' + ps.fontSize + '/' + ps.lineHeight); const a = lum(s.color), b = lum(bg(r)); const cr = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); if (cr < 4.5) bad.push(r.textContent + ' contrast ' + cr.toFixed(2)); if (!(r.getAttribute('aria-label') || '').includes(r.textContent)) bad.push(r.textContent + ': no title in the accessible name'); if (!r.title) bad.push(r.textContent + ': no hover title'); } const tw = document.createTreeWalker(p, NodeFilter.SHOW_TEXT); const qs = []; for (let n = tw.nextNode(); n; n = tw.nextNode()) { const rg = document.createRange(); rg.selectNodeContents(n); qs.push(...rg.getClientRects()); } const tops = [...new Set(qs.filter((q) => q.height > 0).map((q) => Math.round(q.top)))].sort((x, y) => x - y); const gaps = tops.slice(1).map((t, i) => t - tops[i]); if (gaps.length && Math.max(...gaps) - Math.min(...gaps) > 1) bad.push('uneven line spacing: ' + gaps.join(',')); const h = p.getBoundingClientRect().height, lines = Math.round(h / parseFloat(ps.lineHeight)); if (Math.abs(h - lines * parseFloat(ps.lineHeight)) > 1) bad.push('paragraph ' + h + 'px is not a whole number of ' + ps.lineHeight + ' lines'); if (bad.length) throw new Error('prose refs (#140): ' + bad.join('; ')); p.dataset.refsOk = '1';`, ready: '.msg .md p[data-refs-ok]' }, keys: ['.msg .md p .prose-ref'] },
  { name: 'chat-table', hash: `#/chat/${chat.id}`, ready: '.msg .md table .prose-ref', table: true, then: { js: `[...document.querySelectorAll('.msg .md table')].at(-1).scrollIntoView({ block: 'center' });`, ready: '.msg .md table' }, keys: ['.msg .md td', '.msg .md th', '.msg .md td .prose-ref'] },
  // #103: paste one image and drop another into the composer (2 thumbnails, send enabled), then the transcript's
  // thumbnails (a pasted screenshot, a read_file picture inside its step) and the full-size view.
  { name: 'chat-images', hash: `#/chat/${chat.id}`, ready: '.msg-image img', images: true, then: { js: `const png = await (await fetch(document.querySelector('.msg-image img').src)).blob(); const file = (n) => new File([png], n, { type: 'image/png' }); const ta = document.querySelector('.composer textarea'); const dt1 = new DataTransfer(); dt1.items.add(file('pasted.png')); ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt1, bubbles: true, cancelable: true })); const dt2 = new DataTransfer(); dt2.items.add(file('dropped.png')); dt2.items.add(new File(['date,chain\\n'], 'dropped-volumes.csv', { type: 'text/csv' })); dt2.items.add(new File(['no extension'], 'README', { type: '' })); const form = ta.closest('form'); form.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt2, bubbles: true, cancelable: true })); form.dispatchEvent(new DragEvent('drop', { dataTransfer: dt2, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 400)); const thumbs = document.querySelectorAll('.composer .attach-thumb'); const bad = []; if (thumbs.length !== 2) bad.push(thumbs.length + ' thumbnails after a paste and a drop, want 2'); const chips = document.querySelectorAll('.composer .file-chip'); if (chips.length !== 2) bad.push(chips.length + ' file chips after dropping a csv and a file with no extension, want 2 (#348)'); if (document.querySelector('.composer .attach-thumb.bad, .composer .attach-thumb.busy, .composer .file-chip.bad, .composer .file-chip.busy')) bad.push('an attachment failed or is still uploading: ' + (document.querySelector('.attach-note')?.textContent ?? '')); const sent = document.querySelectorAll('.msg-files .file-chip.sent'); if (sent.length !== 2) bad.push(sent.length + ' file chips in the sent message, want 2 (#348)'); if ([...document.querySelectorAll('.msg')].some((m) => m.textContent.includes('[file attached:'))) bad.push('the engine\\'s file line shows as text'); if (document.querySelector('.composer .send-btn').disabled) bad.push('send disabled with 2 images and no text'); if (!document.querySelector('.composer .attach-btn')) bad.push('no attach button'); const step = [...document.querySelectorAll('.chat-row.step')].find((r) => r.textContent.includes('board-390')); if (!step) bad.push('no read_file step for the picture'); else { step.querySelector('.chat-row-line').click(); await new Promise((r) => setTimeout(r, 150)); if (!step.querySelector('.msg-image img')) bad.push('the read_file step shows no picture when opened'); } if (bad.length) throw new Error('images (#103), files (#348): ' + bad.join('; ')); document.querySelector('.msg-image').click(); await new Promise((r) => setTimeout(r, 150));`, ready: '.lightbox img' }, keys: ['.lightbox-bar span', '.lightbox-bar a'] },
  { name: 'chat-tools-live', hash: `#/chat/${chat.id}`, ready: '.chat-row.steps.running', tools: true, keys: ['.chat-row.steps.running > .chat-row-line .chat-row-verb', '.chat-row.plan .chat-row-obj', '.chat-row.plan .todo-list li'] },
  // A task opened anywhere shows in the side panel on the right (#222): from the board (kanban, then list), the inbox,
  // and over the chat (the pinned fixture tasks stay in view).
  { name: 'thread-workflows', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel .cm-wfnow', taskWorkflows: true, then: { js: `document.querySelector('.thread-panel .cm-wfnow')?.scrollIntoView({ block: 'center' });`, ready: '.thread-panel .cm-wfnow' }, keys: ['.thread-panel .cm-title', '.cm-wfnow .wf-openrun'] },
  { name: 'task-board', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel', keys: ['.thread-panel .cm-title', '.thread-panel .cm-st', '.thread-panel .cm-h', '.thread-panel .now-l1 b', '.card.open .card-title'] },
  { name: 'task-list', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel', then: { js: `const was = localStorage.getItem('atlas.board.view'); document.querySelector('button[aria-label="List view"]')?.click(); if (was === null) localStorage.removeItem('atlas.board.view'); else localStorage.setItem('atlas.board.view', was); document.querySelector('.list-row.open')?.scrollIntoView({ block: 'center' });`, ready: '.board-list .list-row.open, .board.one' }, keys: ['.thread-panel .cm-title', '.thread-panel .cm-h', '.thread-panel .now-l1 b', '.list-row.open'] },
  { name: 'task-inbox', hash: `#/inbox?card=${modalCard.id}`, ready: '.thread-panel', inbox: true, keys: ['.thread-panel .cm-title', '.thread-panel .cm-h', '.thread-panel .now-l1 b'] },
  { name: 'task-chat', hash: `#/chat/${chat.id}?card=${modalCard.id}`, ready: '.sd-taskview .cm-title', pins: true, pane: true, keys: ['.sd-taskview .cm-title', '.sd-taskview .cm-st', '.sd-taskview .cm-h', '.sd-taskview .now-l1 b'] },
  // A task of this chat opened beside it (#107): the whole task, its description clamped, the conversation and composer in view.
  { name: 'thread', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, pane: true, then: { js: `${OPEN_PIN}`, ready: '.sd-taskview .cm-more' }, keys: ['.sd-taskview .cm-title', '.sd-taskview .cm-st', '.sd-taskview .cm-more', '.sd-taskview .cm-h', '.sd-taskview .now-l1 b'] },
  // A task's own images (#119): the New task dialog (paste + drop before Create), the task panel beside the board (2
  // saved, paste + drop add 2 more), and the task panel beside the chat.
  { name: 'new-task-images', hash: '#/board', ready: '.board', taskImages: true, then: { js: `document.querySelector('button[aria-label="New task"]').click(); for (let i = 0; i < 30 && !document.querySelector('.nc-desc'); i++) await new Promise((r) => setTimeout(r, 100)); if (!document.querySelector('.nc-desc')) throw new Error('the New task dialog did not open'); const png = await (await fetch('/api/cards/x/image?path=%2FUsers%2Fx%2Ff.png')).blob(); const file = (n) => new File([png], n, { type: 'image/png' }); const paste = (el, dt) => { const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); el.dispatchEvent(ev); return ev.defaultPrevented; }; const dtText = new DataTransfer(); dtText.setData('text/plain', 'plain text'); const textTaken = paste(document.querySelector('.nc-desc'), dtText); const dt1 = new DataTransfer(); dt1.items.add(file('pasted.png')); paste(document.querySelector('.nc-desc'), dt1); const dt2 = new DataTransfer(); dt2.items.add(file('dropped.png')); dt2.items.add(new File(['%PDF-1.7'], 'audit-report.pdf', { type: 'application/pdf' })); document.querySelector('.new-card-modal').dispatchEvent(new DragEvent('dragover', { dataTransfer: dt2, bubbles: true, cancelable: true })); document.querySelector('.new-card-modal').dispatchEvent(new DragEvent('drop', { dataTransfer: dt2, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 600)); const bad = []; if (textTaken) bad.push('pasting plain text was taken as an image paste'); const thumbs = document.querySelectorAll('.nc-images .attach-thumb'); if (thumbs.length !== 2) bad.push(thumbs.length + ' thumbnails after a paste and a drop, want 2'); if (document.querySelectorAll('.nc-images .file-chip').length !== 1) bad.push('no file chip for the dropped pdf (#348)'); if (document.querySelector('.nc-images .attach-thumb.bad, .nc-images .attach-thumb.busy, .nc-images .file-chip.bad, .nc-images .file-chip.busy')) bad.push('an image failed or is still uploading: ' + (document.querySelector('.nc-images .attach-note')?.textContent ?? '')); if (!document.querySelector('.nc-images .attach-btn')) bad.push('no attach button'); if (bad.length) throw new Error('task images (#119): ' + bad.join('; '));`, ready: '.nc-images .attach-thumb' }, keys: ['.nc-crumb', '.nc-foot button', '.attach-btn'] },
  { name: 'task-images', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel .task-images .attach-thumb.saved', taskImages: true, then: { js: `const png = await (await fetch(document.querySelector('.task-images img, .msg-image img')?.src ?? '/api/cards/x/image?path=%2FUsers%2Fx%2Ff.png')).blob(); const file = (n) => new File([png], n, { type: 'image/png' }); const paste = (el, dt) => { const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); el.dispatchEvent(ev); return ev.defaultPrevented; }; const dtText = new DataTransfer(); dtText.setData('text/plain', 'plain text'); const textTaken = paste(document.querySelector('.thread-panel .cm-desc'), dtText); const dt1 = new DataTransfer(); dt1.items.add(file('pasted.png')); paste(document.querySelector('.thread-panel .cm-desc'), dt1); const dt2 = new DataTransfer(); dt2.items.add(file('dropped.png')); dt2.items.add(new File(['a,b'], 'dropped.csv', { type: 'text/csv' })); document.querySelector('.thread-panel .cm-desc-area').dispatchEvent(new DragEvent('dragover', { dataTransfer: dt2, bubbles: true, cancelable: true })); document.querySelector('.thread-panel .cm-desc-area').dispatchEvent(new DragEvent('drop', { dataTransfer: dt2, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 600)); const bad = []; if (textTaken) bad.push('pasting plain text was taken as an image paste'); const saved = document.querySelectorAll('.thread-panel .task-images .attach-thumb.saved'); if (saved.length !== 4) bad.push(saved.length + ' saved images after a paste and a drop on 2, want 4'); const savedFiles = document.querySelectorAll('.thread-panel .task-images .file-chip.saved'); if (savedFiles.length !== 3) bad.push(savedFiles.length + ' saved files after dropping a csv on 2, want 3 (#348)'); if (document.querySelector('.thread-panel .task-images .file-chip:not(.saved)')) bad.push('a file is still uploading or failed: ' + (document.querySelector('.thread-panel .attach-note')?.textContent ?? '')); if (document.querySelector('.thread-panel .task-images .attach-thumb:not(.saved)')) bad.push('an image is still uploading or failed: ' + (document.querySelector('.thread-panel .attach-note')?.textContent ?? '')); if (bad.length) throw new Error('task images (#119): ' + bad.join('; ')); { const ti = document.querySelector('.thread-panel .task-images'), body = ti.closest('.cm-body'); body.scrollTop += ti.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 3; }`, ready: '.thread-panel .task-images .attach-thumb.saved' }, keys: ['.cm-title', '.cm-h', '.now-l1 b'] },
  { name: 'thread-images', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, pane: true, taskImages: true, then: { js: `${OPEN_PIN} await new Promise((r) => setTimeout(r, 400)); const n = document.querySelectorAll('.sd-taskview .task-images .attach-thumb.saved').length; if (n !== 2) throw new Error('task images (#119): ' + n + ' images in the thread panel, want 2'); const nf = document.querySelectorAll('.sd-taskview .task-images .file-chip.saved').length; if (nf !== 2) throw new Error('task files (#348): ' + nf + ' files in the thread panel, want 2'); { const ti = document.querySelector('.sd-taskview .task-images'), body = ti.closest('.cm-body'); body.scrollTop += ti.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 3; }`, ready: '.sd-taskview .task-images .attach-thumb.saved img' }, keys: ['.sd-taskview .cm-title', '.sd-taskview .cm-h', '.sd-taskview .now-l1 b'] },
  // A task's own browser tab (#519): the row in the task view while the agent drives, and after Master's Stop (#525).
  { name: 'task-browser', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel .cm-browser', taskBrowser: 'agent', keys: ['.thread-panel .cm-browser .cm-doc-title', '.thread-panel .cm-browser-state'] },
  { name: 'task-browser-stopped', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel .cm-browser', taskBrowser: 'stopped', then: { js: `const s = document.querySelector('.thread-panel .cm-browser-state')?.textContent; if (s !== 'Stopped for this run') throw new Error('task browser (#525): state reads ' + JSON.stringify(s));`, ready: '.thread-panel .cm-browser' }, keys: ['.thread-panel .cm-browser .cm-doc-title', '.thread-panel .cm-browser-state'] },
  { name: 'task-blocked', hash: `#/board?card=${modalCard.id}`, ready: '.thread-panel', blocked: true, keys: ['.thread-panel .cm-title', '.thread-panel .cm-now .ask-kind', '.thread-panel .now-l1 b'] },
  // Files (#303): the file tab beside the chat (tree + editor; the phone shows the editor full width), and the chat's
  // file links (a link, a missing path as plain code).
  { name: 'panel-files', hash: `#/chat/${chat.id}`, ready: '.side-doc .cm-content', files: true, then: { js: `const n = document.querySelectorAll('.wb-flink').length, miss = document.querySelectorAll('.wb-fmiss').length; if (n < 2 || miss < 1) throw new Error('file links (#303): ' + n + ' links, ' + miss + ' missing, want 2 and 1');`, ready: '.side-doc .cm-content' }, keys: ['.sd-tab', '.sd-tab.on .sd-tab-t'] },
  // The editor's search bar (#344): Cmd/Ctrl+F, a query, the next match selected; its fields, buttons and checkbox labels read in both themes.
  { name: 'panel-files-search', hash: `#/chat/${chat.id}`, ready: '.side-doc .cm-content', files: true, then: { js: `const ed = document.querySelector('.side-doc .cm-content'); ed.focus(); for (const mod of [{ metaKey: true }, { ctrlKey: true }]) if (!document.querySelector('.cm-search')) ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', keyCode: 70, bubbles: true, cancelable: true, ...mod })); const f = document.querySelector('.cm-search input[name=search]'); if (!f) throw new Error('search (#344): Mod-f opened no search bar'); f.value = 'panel'; f.dispatchEvent(new KeyboardEvent('keyup', { key: 'l', bubbles: true })); document.querySelector('.cm-search button[name=next]').click(); await new Promise((r) => setTimeout(r, 150)); if (!document.querySelector('.cm-searchMatch-selected')) throw new Error('search (#344): no selected match after « next »');`, ready: '.cm-searchMatch-selected' }, keys: ['.cm-search .cm-button', '.cm-search label', '.cm-search input[name=search]'] },
  // The chat's browser (#306), one screen per state of the mockup.
  { name: 'panel-browser', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-driver .btn', browser: 'agent', keys: ['.sd-tab', '.wb-driver span', '.wb-driver .btn'] },
  { name: 'panel-browser-stopped', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-driver .you', browser: 'stopped', then: { js: `if (document.querySelector('.wb-driver .btn')) throw new Error('browser (#525): a button after Stop');`, ready: '.wb-browser .wb-driver .you' }, keys: ['.wb-driver .you'] },
  { name: 'panel-browser-idle', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-addr-show', browser: 'idle', then: { js: `if (document.querySelector('.wb-driver')) throw new Error('browser (#525): Stop with no run');`, ready: '.wb-browser .wb-addr-show' }, keys: ['.sd-tab'] },
  { name: 'panel-browser-empty', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-recent button', browser: 'empty', keys: ['.wb-empty b', '.wb-recent .t'] },
  { name: 'panel-browser-loading', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-progress', browser: 'loading', keys: ['.sd-tab'] },
  { name: 'panel-browser-link', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-strip.acc', browser: 'link', keys: ['.wb-strip.acc .grow', '.wb-strip.acc .btn'] },
  { name: 'panel-browser-blocked', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-empty', browser: 'blocked', keys: ['.wb-empty b', '.wb-empty .btn'] },
  { name: 'panel-browser-crash', hash: `#/chat/${chat.id}`, ready: '.wb-browser .wb-empty', browser: 'crash', keys: ['.wb-empty b', '.wb-empty .btn'] },
  // The pane as a workbench (#505): the Library as a tab, the task picker, the empty panel, many tabs (« N ▾ », the
  // phone's tab menu with « Open »).
  { name: 'panel-library', hash: `#/chat/${chat.id}`, ready: '.sd-lib .lib-row', pane: true, paneTabs: () => [taskTab(modalCard, false), libraryTab(true)], keys: ['.sd-tab', '.sd-lib .lib-t', '.sd-lib .lib-m', '.sd-fold'] },
  { name: 'panel-task-pick', hash: `#/chat/${chat.id}`, ready: '.sd-lib .lib-row', pane: true, paneTabs: () => [taskTab(modalCard, false), libraryTab(true)], then: { js: `const b = document.querySelector('.side-doc button[aria-label="A task…"]'); if (b) b.click(); else { document.querySelector('.wb-tabsel').click(); await new Promise((r) => setTimeout(r, 150)); [...document.querySelectorAll('.fixed-pop .sd-bigbtn')].find((x) => x.textContent.includes('A task')).click(); }`, ready: '.fixed-pop input[aria-label="Find a task"]' }, keys: ['.fixed-pop .pop-group', '.fixed-pop .pop-t', '.fixed-pop .pop-sub'] },
  { name: 'panel-empty', hash: `#/chat/${chat.id}`, ready: 'button[aria-label="Open the panel"]', pane: true, then: { js: `document.querySelector('button[aria-label="Open the panel"]').click();`, ready: '.sd-empty .sd-bigbtn' }, keys: ['.sd-empty > b', '.sd-bigbtn .t', '.sd-bigbtn .s'] },
  { name: 'panel-many', hash: `#/chat/${chat.id}`, ready: '.side-doc .sd-head', pane: true, paneTabs: manyTabs, then: { js: `const all = document.querySelector('.side-doc .sd-all') ?? document.querySelector('.side-doc .wb-tabsel'); if (!all) throw new Error('ten tabs and no « N ▾ » (#505)'); all.click();`, ready: '.fixed-pop .wb-pick' }, keys: ['.fixed-pop .wb-pick .pop-t'] },
  { name: 'panel', hash: `#/chat/${chat.id}`, ready: '.side-doc', pins: true, panel: true, keys: ['.sd-tab', '.sd-ver-btn', '.side-doc h1', '.side-doc h2', '.chat-pin-title'] },
  // #211: the panel dragged to its widest (Home on the separator), so the chat is at its narrowest: pins and buttons
  // still must not cover messages or the composer. Phones have no separator: the panel stays full screen.
  // « What the agent sees » (#305): the eye names the open tab; a click turns it off for one message; a sent message says what was open.
  { name: 'panel-sees', hash: `#/chat/${chat.id}`, ready: '.composer .pane-eye', panel: true, tools: true, then: { js: `const back = document.querySelector('.side-doc .sd-back'); if (back) { back.click(); await new Promise((r) => setTimeout(r, 200)); } const eye = document.querySelector('.composer .pane-eye'); const bad = []; if (!eye) throw new Error('pane eye (#305): gone after « Back » to the chat (the pane is still open)'); if (eye.classList.contains('off') || eye.getAttribute('aria-pressed') !== 'true') bad.push('the eye starts off'); if (!eye.textContent.trim()) bad.push('the eye names no tab'); const was = document.querySelector('.msg .pane-was'); if (!was || !was.textContent.includes('docPanel.ts was open')) bad.push('no « docPanel.ts was open » under the sent message: ' + was?.textContent); if ([...document.querySelectorAll('.msg .md')].some((m) => m.textContent.includes('Open in my pane'))) bad.push('the agent line shows in the chat'); eye.click(); await new Promise((r) => setTimeout(r, 100)); if (!eye.classList.contains('off') || eye.getAttribute('aria-pressed') !== 'false') bad.push('a click does not turn it off'); if (bad.length) throw new Error('pane eye (#305): ' + bad.join('; ')); was.scrollIntoView({ block: 'center' });`, ready: '.composer .pane-eye.off' }, keys: ['.composer .pane-eye span', '.msg .pane-was span'] },
  { name: 'panel-max', hash: `#/chat/${chat.id}`, ready: '.side-doc', pins: true, panel: true, then: { js: `const h = document.querySelector('.sd-resize'); if (innerWidth <= 760) { if (h) throw new Error('a resize handle on a phone'); document.body.dataset.wideOk = '1'; return; } if (!h) throw new Error('no resize handle'); h.focus(); h.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); await new Promise((r) => setTimeout(r, 200)); const max = +h.getAttribute('aria-valuemax'), w = Math.round(document.querySelector('.side-doc').getBoundingClientRect().width); if (Math.abs(w - max) > 1) throw new Error('panel ' + w + 'px after Home, max ' + max); h.blur(); localStorage.removeItem('atlas.panel.width'); document.body.dataset.wideOk = '1';`, ready: 'body[data-wide-ok]' }, keys: ['.sd-tab', '.chat-pin-title'] },
  // The narrow window's Chats and More tabs (#264, ≤ 900 px: no sidebar, the tab bar): the sidebar's rows, 40 / 44 px,
  // faces, 13 px labels. A wider window has no such tab: #/chats and #/more go home.
  { name: 'tab-chats', hash: '#/chats', ready: '.side-list, .app:not(.narrow) .sidebar', then: { js: `if (!document.querySelector('.app.narrow') && /#\\/(chats|more)/.test(location.hash)) throw new Error('a wide window stayed on ' + location.hash + ' (#264: it goes home)'); document.body.dataset.tabOk = '1';`, ready: 'body[data-tab-ok]' }, keys: ['.nav-item', '.side-group', '.tabbar-btn'] },
  { name: 'tab-more', hash: '#/more', ready: '.side-list, .app:not(.narrow) .sidebar', then: { js: `if (!document.querySelector('.app.narrow') && /#\\/(chats|more)/.test(location.hash)) throw new Error('a wide window stayed on ' + location.hash + ' (#264: it goes home)'); document.body.dataset.tabOk = '1';`, ready: 'body[data-tab-ok]' }, keys: ['.nav-item', '.me-name', '.tabbar-btn'] },
  { name: 'board', hash: '#/board', ready: '.board', keys: ['.board .name', '.card-title', '.nav-item'] },
  { name: 'board-states', hash: '#/board', ready: '.card[data-status=running]', boardStates: true, then: { js: `localStorage.removeItem('atlas.board.folded'); const f = document.querySelector('.column.done.folded .fold'); if (f) f.click(); else if (innerWidth <= 640) [...document.querySelectorAll('.board-chip')].find((c) => c.textContent.includes('Running'))?.click(); await new Promise((r) => setTimeout(r, 150)); const bad = []; if (!document.querySelector('.card[data-status=running] .card-sweep')) bad.push('no sweep on the working card'); if (!document.querySelector('.st-since.live')) bad.push('no live time on the working card'); if (innerWidth > 640 && !document.querySelector('.card[data-status=blocked] .card-foot.needs .card-foot-why')) bad.push('no reason footer on the blocked card'); if (innerWidth > 640 && ![...document.querySelectorAll('.card-foot')].some((f) => f.textContent === 'waits for #9365')) bad.push('no « waits for #9365 » footer'); if (bad.length) throw new Error('card states (#371): ' + bad.join('; ')); document.body.dataset.statesOk = '1';`, ready: 'body[data-states-ok]' }, keys: ['.board .name', '.card-title', '.card-foot', '.st-since'] },
  { name: 'board-states-done', hash: '#/board', ready: '.card[data-status=running]', boardStates: true, then: { js: `localStorage.removeItem('atlas.board.folded'); document.querySelector('.column.done.folded .fold')?.click(); await new Promise((r) => setTimeout(r, 150)); document.querySelector('.column.done')?.scrollIntoView({ inline: 'end', block: 'nearest' }); if (innerWidth > 640 && !document.querySelector('.card[data-status=done]')) throw new Error('card states (#371): no done card'); document.body.dataset.statesOk = '1';`, ready: 'body[data-states-ok]' }, keys: ['.column.done .card-title', '.board .name'] },
  { name: 'inbox', hash: `#/inbox/${INBOX_CARDS[0].id}`, ready: '.ibx-q', inbox: true, keys: ['.ibx-dh .ibx-title', '.ibx-optt', '.ibx-meta b', '.ni-l2', '.nav-item'] },
  // A task note's link from the chat (#143): #/inbox/task:<id> lands on the task's question, or on a finished task's update.
  { name: 'inbox-task-need', hash: `#/inbox/task:${INBOX_CARDS[0].id}`, ready: '.ibx-q', inbox: true, then: { js: `await new Promise((r) => setTimeout(r, 200)); if (!location.hash.endsWith('/${INBOX_CARDS[0].id}')) throw new Error('task link did not land on the question: ' + location.hash); document.body.dataset.landed = '1';`, ready: 'body[data-landed]' }, keys: ['.ibx-dh .ibx-title'] },
  { name: 'inbox-task-done', hash: `#/inbox/task:${INBOX_CARDS[3].id}`, ready: '.ni.on', inbox: true, then: { js: `await new Promise((r) => setTimeout(r, 200)); if (!location.hash.endsWith('/n9004')) throw new Error('task link did not land on the finished update: ' + location.hash); document.body.dataset.landed = '1';`, ready: 'body[data-landed]' }, keys: ['.ibx-dh .ibx-title'] },
  { name: 'inbox-list', hash: '#/inbox', ready: '.ni', inbox: true, keys: ['.ni-l2', '.ni-l3', '.ibx-group', '.tabbtn'] },
  { name: 'inbox-review', hash: `#/inbox/${INBOX_CARDS[1].id}`, ready: '.ibx-q.review', inbox: true, keys: ['.ibx-dh .ibx-title', '.ibx-k', '.ibx-actions button'] },
  { name: 'library', hash: '#/library', ready: '.lib-row', then: { js: `await new Promise((r) => setTimeout(r, 1200));`, ready: '.lib-tile' }, keys: ['.lg', '.lib-t', '.tabbtn', '.lib-tile-t b', '.lib-tile-m'] },
  // Search across folders: a content match shows its snippet; then the empty state.
  { name: 'library-search', hash: '#/library', ready: '.lib-row', then: { js: `const sb = document.querySelector('.lib-search-btn'); if (sb && sb.offsetParent) { sb.click(); await new Promise((r) => setTimeout(r, 100)); } const i = [...document.querySelectorAll('.mem-search input')].find((x) => x.offsetParent); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'the'); i.dispatchEvent(new Event('input', { bubbles: true }));`, ready: '.list-group[aria-label=Results] .lib-row' }, keys: ['.lib-t', '.lib-snip', '.lib-fold'] },
  { name: 'library-search-empty', hash: '#/library', ready: '.lib-row', then: { js: `const sb = document.querySelector('.lib-search-btn'); if (sb && sb.offsetParent) { sb.click(); await new Promise((r) => setTimeout(r, 100)); } const i = [...document.querySelectorAll('.mem-search input')].find((x) => x.offsetParent); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'zzqxnothing'); i.dispatchEvent(new Event('input', { bubbles: true }));`, ready: '.state-empty' }, keys: ['.state-empty b', '.state-empty .btn'] },
  { name: 'settings-memory', hash: '#/settings/memory', ready: '.mem-row', memory: true, keys: ['.mem-tabs .tabbtn', '.mem-t', '.mem-k', '.settings-group-title', '.settings-nav a'] },
  { name: 'settings-memory-edit', hash: '#/settings/memory/agent:atlas', ready: '.mem-row', memory: true, then: { js: `document.querySelector('.mem-t').click(); await new Promise((r) => setTimeout(r, 100)); [...document.querySelectorAll('.mem-acts button')].find((b) => b.textContent.includes('Edit')).click();`, ready: '.mem-edit textarea' }, keys: ['.mem-edit-bar button', '.mem-note', '.mem-tabs .tabbtn'] },
  // An old Library link (posted digests) lands on Settings → Memory, on that memory.
  { name: 'settings-memory-old-link', hash: '#/library/memory/m9302', ready: '.mem-row.focus', memory: true, keys: ['.mem-note', '.mem-t', '.settings-nav a'] },
  { name: 'inbox-cleanup', hash: '#/inbox/n9007', ready: '.mem-digest', inbox: true, keys: ['.ibx-dh .ibx-title', '.md-act', '.md-text', '.mem-digest .btn'] },
  { name: 'inbox-digest', hash: '#/inbox/n-1', ready: '.mem-digest', inbox: true, memory: true, keys: ['.ibx-dh .ibx-title', '.md-act', '.md-text a', '.mem-digest .btn'] },
  ...(doc ? [{ name: 'library-doc', hash: `#/library/${doc.id}`, ready: '.viewer .doc-md', keys: ['.sd-ver-btn', '.crumb h1', '.viewer h2', '.doc-toc a', '.doc-meta span', '.md td'] }] : []),
  // The version picker open over the viewer.
  ...(doc ? [{ name: 'library-doc-versions', hash: `#/library/${doc.id}`, ready: '.viewer .doc-md', then: { js: `document.querySelector('.sd-ver-btn').click();`, ready: '.fixed-pop .pop-row' }, keys: ['.fixed-pop .pop-row', '.pop-note'] }] : []),
  // The sidebar's Search row (#349; the More tab on a phone) opens the same palette on a click; in server mode « Server » sits after the name.
  { name: 'search-click', hash: '#/more', ready: '.nav-item[title^="Search"]', then: { js: `document.querySelector('.nav-item[title^="Search"]').click();`, ready: '.pal-in input' }, keys: ['.nav-item'] },
  { name: 'server-foot', hash: '#/more', ready: '.me-scope', server: true, keys: ['.me-scope'] },
  // ⌘K palette over the chat (query « lib », as in the mockup) and the « ? » cheat sheet over the board.
  { name: 'palette', hash: `#/chat/${chat.id}`, ready: '.chat-pin', pins: true, then: { js: `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true })); await new Promise((r) => setTimeout(r, 300)); const i = document.querySelector('.pal-in input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'lib'); i.dispatchEvent(new Event('input', { bubbles: true }));`, ready: '.pal-op.on' }, keys: ['.pal-t', '.pal-sec', '.pal-ctx'] },
  { name: 'shortcuts', hash: '#/board', ready: '.board', then: { js: `window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }));`, ready: '.keys-sheet' }, keys: ['.keys-head h2', '.keys-row > span:first-child', '.pal-sec'] },
  // Workflows (#171): the list (fixtures on top of the real ones), the canvas in Edit with a step selected, the canvas in
  // Runs with the waiting run; on a phone the canvas screens show the steps as a list.
  // Projects (#217): with a single project nothing changes elsewhere; these screens add a second one (fixture).
  // A project's page (#559): with a repo (Datinel, its clones cloning and failed below) and without one (Houses).
  { name: 'project-page', hash: `#/project/${PJ2}`, ready: '.proj-page .pp-found', projects2: true, keys: ['.set-sec-title', '.set-label', '.pp-found', '.pj-cl', '.pj-err', '.side-proj-name'] },
  { name: 'project-norepo', hash: `#/project/${PJ3}`, ready: '.proj-page .pp-list', projects2: true, keys: ['.set-sec-title', '.set-label', '.pp-list .pp-li-t', '.crumb-sub'] },
  // A new chat without a named agent (#560, mockup #556 §1): in Atlas, in a repo project (Datinel), in a project without
  // a repo (Houses) and free. The note says what it reads; the pill starts on the default model; the sidebar has the
  // project trees, a « + » per project and « Free chats » at the bottom, no @agent rows of their own.
  ...(newAtlas ? [{ name: 'chat-new-atlas', hash: `#/chat/${newAtlas.id}`, ready: '.new-chat-note', then: { js: `if (!/New chat in Atlas/.test(document.querySelector('.new-chat-note b').textContent)) throw new Error('note: ' + document.querySelector('.new-chat-note b').textContent); if (innerWidth > 900) { if (!document.querySelector('.sidebar section[aria-label="Free chats"] .ct-t')) throw new Error('no Free chats tree'); if (!document.querySelector('.sidebar button[aria-label="New chat in Atlas"]')) throw new Error('no « + » on Atlas'); } document.body.dataset.ncOk = '1';`, ready: 'body[data-nc-ok]' }, keys: ['.new-chat-note b', '.new-chat-note p', '.pick-pill', '.side-proj-name', '.ct-t'] }] : []),
  ...(newFree ? [{ name: 'chat-new-free', hash: `#/chat/${newFree.id}`, ready: '.new-chat-note', keys: ['.new-chat-note b', '.new-chat-note p', '.crumb h1', '.pick-pill'] }] : []),
  ...(NEW_CHATS.length ? [
    { name: 'chat-new-datinel', hash: '#/chat/c_uicheck_new_dat', ready: '.new-chat-note', projects2: true, keys: ['.new-chat-note b', '.new-chat-note p', '.crumb-part', '.pick-pill'] },
    { name: 'chat-new-houses', hash: '#/chat/c_uicheck_new_houses', ready: '.new-chat-note', projects2: true, keys: ['.new-chat-note b', '.new-chat-note p', '.crumb-part', '.pick-pill'] },
  ] : []),
  { name: 'project-new', hash: '#/project/new', ready: '.pj-form', projects2: true, keys: ['.pj-form .field', '.pj-check', '.pj-form .actions button'] },
  { name: 'board-2', hash: '#/board', ready: '.board', projects2: true, then: { js: `document.querySelector('.proj-btn').click();`, ready: '.proj-menu .pop-row' }, keys: ['.proj-btn', '.proj-menu .pop-row', '.proj-tag', '.side-group'] },
  { name: 'new-task-2', hash: '#/board', ready: '.board', projects2: true, then: { js: `document.querySelector('button[aria-label="New task"]').click();`, ready: '.new-card-modal select[aria-label=Project]' }, keys: ['.nc-crumb', '.nc-note', '.prop-pill'] },
  { name: 'tab-chats-2', hash: '#/chats', ready: '.side-list, .app:not(.narrow) .sidebar', projects2: true, then: { js: `if (!document.querySelector('.app.narrow') && /#\\/(chats|more)/.test(location.hash)) throw new Error('a wide window stayed on ' + location.hash + ' (#264: it goes home)'); document.body.dataset.tabOk = '1';`, ready: 'body[data-tab-ok]' }, keys: ['.nav-item', '.side-proj-name'] },
  { name: 'inbox-2', hash: '#/inbox', ready: '.ni', inbox: true, projects2: true, keys: ['.ni-l2', '.proj-tag'] },
  { name: 'workflows-2', hash: '#/workflows', ready: '.wf-row', workflows: true, projects2: true, keys: ['.wfl-name', '.proj-btn', '.proj-tag'] },
  // Atlas v2 (#561, mockup §3 and §4): the Inbox's four kinds of item, the workflow list, a blank Review workflow, a schedule.
  { name: 'v2-inbox-ask', hash: `#/inbox/${V2_CHATS[0].id}`, ready: '.ibx-q.ask', v2: true, keys: ['.ibx-dh .ibx-title', '.ibx-optt', '.ni-l2', '.ibx-note'] },
  { name: 'v2-inbox-accept', hash: `#/inbox/${V2_CHATS[1].id}:pr221`, ready: '.ibx-q.review', v2: true, keys: ['.ibx-dh .ibx-title', '.ibx-actions button', '.ibx-chatlink'] },
  { name: 'v2-inbox-command', hash: '#/inbox/cwf_v2health', ready: '.ibx-kv', v2: true, keys: ['.ibx-dh .ibx-title', '.ibx-kv dt', '.ibx-actions button', '.ibx-note'] },
  { name: 'v2-inbox-failed', hash: '#/inbox/fwr_v2cite', ready: '.ibx-q.failed', v2: true, keys: ['.ibx-dh .ibx-title', '.ibx-k', '.ibx-actions .btn'] },
  { name: 'v2-inbox-list', hash: '#/inbox', ready: '.ni', v2: true, keys: ['.ni-l2', '.ni-l3', '.ibx-group'] },
  { name: 'v2-workflows', hash: '#/workflows', ready: '.wf-row', v2: true, keys: ['.wfl-name', '.wfl-sub .trig', '.wfl-ghead'] },
  { name: 'v2-review-blank', hash: '#/workflows/wf_v2blank/step/review', ready: '.wf-side, .wf-phone', v2: true, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'v2-review-merge', hash: '#/workflows/wf_v2blank/step/merge', ready: '.wf-side, .wf-phone', v2: true, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'v2-daily', hash: '#/workflows/wf_v2daily/step/step', ready: '.wf-side, .wf-phone', v2: true, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'workflows', hash: '#/workflows', ready: '.wf-row', workflows: true, keys: ['.wfl-name', '.wfl-sub .trig', '.wfl-last .st', '.wfl-ghead', '.wfl-cols'] },
  { name: 'workflow-edit', hash: '#/workflows/wf_uicheck', ready: '.wf-node, .wf-phone', workflows: true, then: { js: `document.querySelector('.wf-plane .wf-node[data-id="validate"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true })); document.querySelector('.wf-plane .wf-node[data-id="validate"]')?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true })); await new Promise((r) => setTimeout(r, 200)); document.body.dataset.wfSel = '1';`, ready: 'body[data-wf-sel]' }, keys: ['.wf-title', '.wf-kind', '.wf-out', '.wf-side .sd-head b', '.wf-side .field > span'] },
  { name: 'workflow-runs', hash: '#/workflows/wf_uicheck/runs/wr_uicheck2', ready: '.wf-run, .wf-phone', workflows: true, keys: ['.wf-title', '.wf-run .st-chip', '.wf-steps-log .t', '.wf-runs button'] },
  { name: 'workflow-off', hash: '#/workflows/wf_uicheckoff', ready: '.wf-off', workflows: true, keys: ['.wf-off', '.wf-title'] },
  { name: 'workflow-trigger', hash: '#/workflows/wf_uicheckev', ready: '.wf-node, .wf-phone', workflows: true, then: { js: `document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true })); document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true })); await new Promise((r) => setTimeout(r, 200)); document.body.dataset.wfSel = '1';`, ready: 'body[data-wf-sel]' }, keys: ['.wf-title', '.wf-out', '.wf-side .sd-head b'] },
  { name: 'workflow-webhook', hash: '#/workflows/wf_uicheckhook', ready: '.wf-node, .wf-phone', workflows: true, then: { js: `document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true })); document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true })); await new Promise((r) => setTimeout(r, 200)); document.body.dataset.wfSel = '1';`, ready: 'body[data-wf-sel]' }, keys: ['.wf-title', '.wf-side .sd-head b', '.wf-hookerr b'] },
  { name: 'workflow-webhook-call', hash: '#/workflows/wf_uicheckhook', ready: '.wf-node, .wf-phone', workflows: true, then: { js: `document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true })); document.querySelector('.wf-plane .wf-node[data-id="trigger"]')?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true })); await new Promise((r) => setTimeout(r, 200)); for (let i = 0; i < 40 && !document.querySelector('.wf-hookbody'); i++) await new Promise((r) => setTimeout(r, 50)); document.querySelector('.wf-pflt')?.scrollIntoView({ block: 'start' }); document.body.dataset.wfSel = '1';`, ready: 'body[data-wf-sel]' }, keys: ['.wf-title'] },
  { name: 'workflow-fields', hash: '#/workflows/wf_uicheckev', ready: '.wf-node, .wf-phone', workflows: true, then: { js: `const n = document.querySelector('.wf-plane .wf-node[data-id="fix"]'); if (n) { n.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true })); n.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true })); for (let i = 0; i < 40 && !document.querySelector('.wf-ins > button'); i++) await new Promise((r) => setTimeout(r, 50)); document.querySelector('.wf-ins > button')?.click(); for (let i = 0; i < 40 && !document.querySelector('.wf-picker'); i++) await new Promise((r) => setTimeout(r, 50)); } document.body.dataset.wfSel = '1';`, ready: 'body[data-wf-sel]' }, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'workflow-review', hash: '#/workflows/wf_uicheckreview/step/review', ready: '.wf-side, .wf-phone', workflows: true, keys: ['.wf-title', '.wf-side .sd-head b', '.wf-switch-row b'] },
  { name: 'workflows-triage', hash: '#/workflows', ready: '.wf-row', workflows: true, triage: true, keys: ['.wfl-name', '.wfl-def'] },
  { name: 'workflow-triage', hash: '#/workflows/wf_uichecktriage/step/triage', ready: '.wf-side, .wf-phone', workflows: true, triage: true, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'workflow-triage-wait', hash: '#/workflows/wf_uichecktriage/step/answer', ready: '.wf-side, .wf-phone', workflows: true, triage: true, keys: ['.wf-title', '.wf-side .sd-head b'] },
  { name: 'workflow-triage-off', hash: '#/workflows/wf_uichecktriageoff', ready: '.wf-off', workflows: true, triage: true, keys: ['.wf-off', '.wf-title'] },
  { name: 'workflow-review-empty', hash: '#/workflows/wf_uicheckreview0/step/review', ready: '.wf-noagent', workflows: true, keys: ['.wf-noagent b', '.wf-title'] },
  { name: 'workflow-run-pr', hash: '#/workflows/wf_uicheckev/runs/wr_uicheckev', ready: '.wf-run, .wf-phone', workflows: true, keys: ['.wf-title', '.wf-runs button'] },
  { name: 'workflow-loop', hash: '#/workflows/wf_uicheckloop', ready: '.wf-node, .wf-phone', workflows: true, keys: ['.wf-title'] },
  { name: 'workflow-new', hash: '#/workflows', ready: '.wf-row', workflows: true, then: { js: `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'New workflow')?.click(); for (let i = 0; i < 40 && !document.querySelector('.wf-newdlg'); i++) await new Promise((r) => setTimeout(r, 50)); [...document.querySelectorAll('.wf-newdlg [role=radio]')].find((b) => /Task event/.test(b.textContent))?.click();`, ready: '.wf-newdlg' }, keys: ['.wf-newdlg h2'] },
  { name: 'settings-workspaces', hash: '#/settings/workspaces', ready: '.ws-agent', workspaces: SANDBOX_OK, secrets: SECRET_STATUS, keys: ['.settings-nav a', '.set-sec-title', '.set-label', '.ws-agent-name', '.ws-net', '.ws-host', '.ws-msg b', '.ws-ref-row .btn'] },
  { name: 'settings-workspaces-refused', hash: '#/settings/workspaces', ready: '.ws-agent', workspaces: SANDBOX_OK, secrets: SECRET_STATUS, then: { js: `document.querySelector('.ws-ref').scrollIntoView({ block: 'center' });`, ready: '.ws-ref-row' }, keys: ['.ws-ref-row .btn', '.ws-ref-row .mono', '.ws-host'] },
  { name: 'settings-workspaces-pending', hash: '#/settings/workspaces', ready: '.ws-agent', workspaces: SANDBOX_OK, secrets: SECRET_STATUS, then: { js: `document.querySelector('.ws-pmsg').scrollIntoView({ block: 'start' });`, ready: '.ws-pmsg' }, keys: ['.ws-msg b', '.ws-agent-name', '.ws-net'] },
  { name: 'settings-workspaces-unavailable', hash: '#/settings/workspaces', ready: '.ws-top', workspaces: SANDBOX_DOWN, secrets: SECRET_STATUS, keys: ['.ws-top b', '.set-sec-title', '.ws-agent-name'] },
  { name: 'settings-secrets', hash: '#/settings/secrets', ready: '.sec-row', secrets: SECRET_STATUS, keys: ['.settings-group-title', '.sec-grant.all', '.sec-desc', '.sec-row .badge', '.sec-row .model-actions button', '.set-sec-title, .section-head h2'] },
  { name: 'settings-secrets-add', hash: '#/settings/secrets', ready: '.sec-row', secrets: SECRET_STATUS, then: { js: `[...document.querySelectorAll('.model-row.add')].find((b) => b.textContent.includes('Add a secret')).click(); await new Promise((r) => setTimeout(r, 100)); document.querySelector('.segmented [role=radio]:nth-child(2)').click(); await new Promise((r) => setTimeout(r, 100)); document.querySelector('.sec-form').scrollIntoView({ block: 'start' });`, ready: '.sec-pick label' }, keys: ['.sec-form .field', '.segmented button', '.sec-pick label', '.sec-form .actions button'] },
  { name: 'settings-secrets-locked', hash: '#/settings/secrets', ready: '.sec-lock', secrets: SECRET_LOCKED, keys: ['.sec-lock h3', '.sec-lock .sec-paused', '.update-badge-label', '.update-badge-v'] },
  // An agent's page (#372): the switcher strip, the hero, the stepper and the memory meter.
  { name: 'settings-agent-page', hash: '#/settings/agents/atlas', ready: '.ag-hero', keys: ['.ag-tab span', '.ag-hero-name', '.ag-hero-pj', '.ag-runs', '.set-label', '.mem-meter-figs span'] },
  ...SETTINGS.map((p) => ({ name: 'settings-' + p.replace('/', '-'), hash: '#/settings/' + p, ready: '.settings', keys: ['.settings-group-title', '.settings-nav a', '.set-label, .set-sec-title, .section-head h2'] })),
  // The narrow window's list of settings pages (#272): #/settings alone.
  { name: 'settings-index', hash: '#/settings', ready: '.settings', keys: ['.settings-group-title', '.settings-nav a', '.settings-index a', 'h1'] },
].filter((s) => !ONLY?.length || ONLY.some((o) => s.name.startsWith(o)));
if (!doc) console.warn('No document in the workspace: the panel screen is skipped.');

// ── Chrome ──
const CDP_PORT = await freePort();
const profile = mkdtempSync(join(tmpdir(), 'atlas-ui-check-'));
const BROWSER = findBrowser();
const chrome = spawn(BROWSER, browserArgs(BROWSER, { port: CDP_PORT, profile }), { stdio: 'ignore' });
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  chrome.kill();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
};
process.on('exit', cleanup);
let targets = [];
for (let i = 0; i < 50 && !targets.some((t) => t.type === 'page'); i++) {
  await sleep(200);
  targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json(), () => []);
}
if (!targets.some((t) => t.type === 'page')) throw new Error(`The browser (${BROWSER}) showed no page on its debugging port ${CDP_PORT} after 10 s.`);
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
let seq = 0;
const pending = new Map();
const handlers = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) {
    pending.get(d.id)(d);
    pending.delete(d.id);
  } else if (d.method) handlers.get(d.method)?.(d.params);
};
const send = (method, params = {}) =>
  new Promise((r, j) => {
    const i = ++seq;
    pending.set(i, (d) => (d.error ? j(new Error(method + ': ' + d.error.message)) : r(d.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
  return r.result.value;
};

// ── Two projects (#217): the live ones plus a fixture « Datinel » (one member cloning, one failed), and every third
// task in it, so the sidebar groups, the project filter, the tags and the crumb show on screens with `projects2`. ──
const projects2 = async () => {
  const live = await get('/projects?archived=1');
  const agentIds = (await get('/agents')).map((a) => a.id);
  const lead = agentIds[0] ?? null;
  const at = '2026-11-18T09:00:00.000Z';
  const member = (agentId, i) => ({
    agentId, workspace: `/x/workspaces/${agentId}/datinel`, cloneState: i === 1 ? 'cloning' : i === 2 ? 'failed' : 'ready', home: false,
    cloneError: i === 2 ? "Can't reach datinel/datinel: GitHub has no repo by that name, or your GitHub login (gh) can't read it." : null,
    cloneProgress: i === 1 ? 62 : null, mainChat: null, joinedAt: at, branch: i === 0 ? 'main' : null,
  });
  const brief = { instructions: '', defaultModel: null, filesDir: null, secrets: [] };
  const fixture = { id: PJ2, name: 'Datinel', repo: 'datinel/datinel', ciJob: null, changelog: false, lead, colour: 145, status: 'active', createdAt: at, archivedAt: null, members: agentIds.slice(0, 3).map(member), kept: [], isDefault: false, ...brief };
  const houses = {
    ...fixture, id: PJ3, name: 'Houses', repo: null, colour: 335, members: agentIds.slice(0, 1).map((agentId) => ({ ...member(agentId, 0), workspace: `/x/workspaces/${agentId}/houses`, branch: null })),
    ...brief, instructions: 'Four houses: buying the land, then building. Keep every quote and invoice in the files.', filesDir: '/x/projects/houses/files', secrets: ['HOUSES_BANK_API_KEY'],
  };
  // Always there (the project page and the tasks moved into it need it), even when the live data has a second project.
  return [...live.filter((p) => p.id !== PJ2 && p.id !== PJ3), fixture, houses];
};
// Settings → Workspaces (#308): every state of the mockup (#299 v8) on the live projects plus Datinel: a member with its
// own Allowed hosts and refused hosts, one at Off, background commands pending on the project's old default.
const workspacesProjects = async () =>
  (await projects2()).map((p) => {
    const net = { network: p.network ?? 'on', allowedHosts: p.allowedHosts?.length ? p.allowedHosts : ['github.com', '*.npmjs.org'] };
    if (p.id !== PJ2) return { ...p, ...net, members: p.members.map((m, i) => ({ network: null, allowedHosts: null, ...m, ...(i === 1 ? { network: 'hosts', allowedHosts: ['github.com', '*.npmjs.org', 'playwright.azureedge.net'] } : {}) })) };
    return { ...p, network: 'hosts', allowedHosts: ['github.com', '*.npmjs.org', 'api.cloudflare.com'], members: p.members.map((m, i) => ({ ...m, network: i === 0 ? 'on' : i === 2 ? 'off' : null, allowedHosts: null, cloneState: 'ready', cloneError: null, cloneProgress: null })) };
  });
const workspacesRefusals = async (id) => {
  const ps = await workspacesProjects();
  const p = ps.find((x) => x.id === id);
  const m = p?.members[1];
  return m ? [{ agentId: m.agentId, host: 'registry.yarnpkg.com', count: 12, lastAt: '2026-11-20T09:00:00.000Z' }, { agentId: m.agentId, host: 'fonts.googleapis.com', count: 3, lastAt: '2026-11-20T08:00:00.000Z' }] : [];
};
const workspacesPending = async (id) => {
  const ps = await workspacesProjects();
  const p = ps.find((x) => x.id === id);
  const m = p?.members.find((x) => x.network === null);
  return id === PJ2 && m ? [{ agentId: m.agentId, level: 'on', count: 2 }] : [];
};
const inProject2 = (list) => list.map((c, i) => (i % 3 === 1 ? { ...c, projectId: PJ2 } : c));

// ── API interception: fixtures in, writes out ──
let screen = null;
const refusedWrites = [];
// A task or the Library opened in a chat's pane on `pane` screens (#505): the harness keeps the tabs (nothing is
// stored) and sends the panel event the engine would.
let paneTabs = [];
const paneEvent = () => send('Runtime.evaluate', { expression: `window.__uicheckWs?.dispatchEvent(new MessageEvent('message', { data: ${JSON.stringify(JSON.stringify({ type: 'panel.updated', chatId: chat.id, tabs: paneTabs }))} }))` });
const paneOpen = (tab, after) => {
  const key = (t) => (t.kind === 'task' ? 'task:' + t.card.id : t.kind === 'artifact' ? 'artifact:' + t.doc.id : t.kind);
  const at = paneTabs.findIndex((t) => key(t) === key(tab)), on = paneTabs.findIndex((t) => t.active);
  paneTabs = paneTabs.map((t) => ({ ...t, active: false }));
  if (at >= 0) paneTabs[at] = { ...paneTabs[at], active: true };
  else paneTabs.splice(after && on >= 0 ? on + 1 : paneTabs.length, 0, { ...tab, active: true });
};
handlers.set('Fetch.requestPaused', async ({ requestId, request }) => {
  const url = new URL(request.url);
  const json = (body) =>
    send('Fetch.fulfillRequest', {
      requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify(body)).toString('base64'),
    });
  try {
    // The fixture tasks exist only in the list responses: serve what the page asks for one (the task, its thread, runs,
    // usage), so a thread opened on it shows the real UI and no « not found » banner (#225). Images keep their own handler.
    const fx = request.method === 'GET' && /^\/api\/cards\/(c_uicheck[^/]*)(?:\/([a-z-]+))?$/.exec(url.pathname);
    if (fx && fx[2] !== 'image') {
      const card = ALL_FIXTURE_CARDS.find((c) => c.id === fx[1]);
      // Not a fixture (a link target like c_uicheck9131): the engine answers 404, and the page's banner is flagged.
      if (!card) return await send('Fetch.continueRequest', { requestId });
      switch (fx[2]) {
        case undefined: return await json(screen?.taskImages ? withTaskImages(card) : card);
        case 'messages': case 'runs': case 'tool-calls': case 'workflows': case 'children': return await json([]);
        case 'timeline': return await json({ runs: [], rewinds: [], summary: null });
        case 'usage': return await json({ calls: 0, input: 0, output: 0, cached: 0, lastInput: null, lastModelId: null, contextWindow: null, plan: null });
        default: return await send('Fetch.continueRequest', { requestId });
      }
    }
    if (request.method === 'GET' && /^\/api\/chats\/c_uicheck[^/]*\/panel$/.test(url.pathname)) return await json([]);
    if (screen?.workspaces && request.method === 'GET' && url.pathname === '/api/projects') return await json(await workspacesProjects());
    if (screen?.workspaces && request.method === 'GET' && url.pathname === '/api/sandbox') return await json(screen.workspaces);
    if (screen?.workspaces && request.method === 'GET' && url.pathname === '/api/secrets') {
      const ids = (await get('/agents')).map((a) => a.id);
      const l = secretList(SECRET_STATUS);
      return await json({ ...l, secrets: [secretRow('GH_TOKEN', { description: 'GitHub, fine-grained', grant: 'agents', agents: ids.slice(0, 2) }), ...l.secrets] });
    }
    const wsRefusals = screen?.workspaces && request.method === 'GET' && /^\/api\/projects\/([^/]+)\/refusals$/.exec(url.pathname);
    if (wsRefusals) return await json(await workspacesRefusals(decodeURIComponent(wsRefusals[1])));
    const wsPending = screen?.workspaces && request.method === 'GET' && /^\/api\/projects\/([^/]+)\/pending$/.exec(url.pathname);
    if (wsPending) return await json(await workspacesPending(decodeURIComponent(wsPending[1])));
    if (screen?.projects2 && request.method === 'GET' && url.pathname === '/api/projects') return await json(await projects2());
    if (screen?.projects2 && request.method === 'GET' && url.pathname === '/api/chats') return await json([...(await get('/chats')), ...NEW_CHATS]);
    // The project page (#559): the fixture's folder, and the repo check without GitHub.
    if (screen?.projects2 && request.method === 'GET' && url.pathname === `/api/projects/${PJ3}/files`) return await json(PJ3_FILES);
    if (screen?.projects2 && request.method === 'GET' && url.pathname === '/api/projects/repo-check')
      return await json({ repo: url.searchParams.get('repo'), found: true, private: true, defaultBranch: 'main', instructions: ['AGENTS.md'], error: null });
    if (screen?.boardStates && request.method === 'GET' && url.pathname === '/api/cards') return await json([...(await get('/cards')), ...BOARD_STATE_CARDS]);
    if (screen?.projects2 && request.method === 'GET' && url.pathname === '/api/cards')
      return await json(inProject2([...(await get('/cards' + url.search)), ...(screen.inbox ? INBOX_CARDS : [])]));
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.blocked) return await json((await get('/cards')).map(blockedModal));
    if (request.method === 'GET' && url.pathname === '/api/cards' && (screen?.inbox || screen?.memory)) return await json([...(await get('/cards')), ...INBOX_CARDS]);
    // Memory fixtures (#82); other Inbox screens get no digest, so their list stays the mockup's.
    if (request.method === 'GET' && url.pathname === '/api/memories/changes' && (screen?.memory || screen?.inbox)) return await json(screen.memory ? MEMORY_CHANGES : []);
    if (request.method === 'GET' && url.pathname === '/api/memories' && screen?.memory) {
      const p = url.searchParams;
      return await json(MEMORIES.filter((m) => (!p.get('scope') || m.scope === p.get('scope')) && (!p.get('status') || m.status === p.get('status')) && (!p.get('q') || m.text.toLowerCase().includes(p.get('q').toLowerCase()))));
    }
    const memId = request.method === 'GET' && screen?.memory && /^\/api\/memories\/m?(\d+)$/.exec(url.pathname);
    if (memId) return await json(MEMORIES.find((m) => m.id === Number(memId[1])));
    if (request.method === 'GET' && /^\/api\/agents\/[^/]+\/memory-budget$/.test(url.pathname) && screen?.memory) return await json({ used: 1509, limit: 3000 });
    if (screen?.secrets && request.method === 'GET' && url.pathname === '/api/secrets') return await json(secretList(screen.secrets));
    if (screen?.secrets && request.method === 'GET' && url.pathname === '/api/secrets/status') return await json(screen.secrets);
    if (request.method === 'GET' && url.pathname === `/api/cards/${encodeURIComponent(modalCard.id)}/workflows` && screen?.taskWorkflows) return await json(TASK_WORKFLOWS);
    if (screen?.v2 && request.method === 'GET') {
      // #561: only the v2 fixtures (the live engine's own workflows are left out: the list matches the mockup).
      if (url.pathname === '/api/workflows') return await json(WORKFLOWS_V2);
      const one = WORKFLOWS_V2.find((w) => url.pathname === `/api/workflows/${w.id}`);
      if (one) return await json(one);
      if (url.pathname === '/api/workflows/wf_v2daily/runs') return await json(V2_DAILY_RUNS);
      const v2run = [...V2_DAILY_RUNS, ...WORKFLOWS_V2.map((w) => w.lastRun)].find((r) => r && url.pathname === `/api/workflow-runs/${r.id}`);
      if (v2run) return await json(v2run);
      if (/^\/api\/workflows\/wf_v2[^/]+\/runs$/.test(url.pathname)) return await json(WORKFLOWS_V2.find((w) => url.pathname.includes(w.id))?.lastRun ? [WORKFLOWS_V2.find((w) => url.pathname.includes(w.id)).lastRun] : []);
      if (/^\/api\/workflows\/[^/]+\/fields$/.test(url.pathname)) return await json(WF_FIELDS);
      if (url.pathname === '/api/models') {
        const models = await get('/models');
        const sonnet = models.find((m) => m.id === 'sonnet') ?? models[0];
        return await json(models.some((m) => m.id === 'opus') ? models : [...models, { ...sonnet, id: 'opus', name: 'claude-opus-5-5' }]);
      }
      if (url.pathname === '/api/inbox') return await json(INBOX_V2);
      if (url.pathname === '/api/memory-proposals') return await json([]);
      if (url.pathname === '/api/memories/changes') return await json([]);
      const v2c = [...V2_CHATS].find((c) => url.pathname === `/api/cards/${c.id}`);
      if (v2c) return await json(v2c);
    }
    if (screen?.workflows && request.method === 'GET') {
      const W = [WORKFLOW, WORKFLOW_OFF, WORKFLOW_EV, WORKFLOW_LOOP, WORKFLOW_HOOK, WORKFLOW_REVIEW, WORKFLOW_REVIEW_EMPTY, ...(screen.triage ? [WORKFLOW_TRIAGE, WORKFLOW_TRIAGE_OFF] : [])];
      if (url.pathname === '/api/workflows') return await json([...W, ...(await get('/workflows'))]);
      const one = W.find((w) => url.pathname === `/api/workflows/${w.id}`);
      if (one) return await json(one);
      if (url.pathname === '/api/workflows/wf_uicheck/runs') return await json([WF_RUN, WF_RUN1].map(({ steps, ...r }) => r));
      if (url.pathname === '/api/workflows/wf_uicheckoff/runs') return await json([]);
      if (url.pathname === '/api/workflows/wf_uicheckev/runs' || url.pathname === '/api/workflows/wf_uicheckloop/runs') return await json([WF_EV_RUN].map(({ steps, ...r }) => r));
      if (url.pathname === '/api/workflows/wf_uicheckhook/runs' || url.pathname.startsWith('/api/workflows/wf_uicheckreview') || url.pathname.startsWith('/api/workflows/wf_uichecktriage')) return await json([]);
      if (url.pathname === '/api/workflows/wf_uicheckhook/hook') return await json(WF_HOOK);
      if (/^\/api\/workflows\/[^/]+\/fields$/.test(url.pathname)) return await json(WF_FIELDS);
      if (/^\/api\/workflow-runs\/[^/]+\/context$/.test(url.pathname)) return await json({ ...WF_CONTEXT, runId: url.pathname.split('/')[3] });
      const run = [WF_RUN, WF_RUN1, WF_EV_RUN].find((r) => url.pathname === `/api/workflow-runs/${r.id}`);
      if (run) return await json(run);
    }
    if (request.method === 'GET' && url.pathname === '/api/inbox' && screen?.inbox) return await json(INBOX);
    if (request.method === 'GET' && url.pathname === '/api/memory-proposals' && screen?.inbox) return await json(PROPOSALS);
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.system) return await json([...(await get('/cards')), ...TOOL_CARDS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages` && screen?.system) return await json([...(await get(`/cards/${chat.id}/messages`)), ...SYS_MSGS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/timeline` && screen?.system) return await json(SYS_TIMELINE);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/runs` && screen?.system) return await json([SYS_LATEST]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/rewind` && screen?.system)
      return await json({ seq: Number(url.searchParams.get('seq')), hidden: 7, files: SYS_TIMELINE.rewinds[0].files.slice(0, 3), filesError: null, effects: SYS_EFFECTS });
    // Fixture pictures (paths under /Users/x/) on any screen: messages' and tasks' thumbnails.
    if (request.method === 'GET' && /^\/api\/cards\/[^/]+\/image$/.test(url.pathname) && (url.searchParams.get('path') ?? '').startsWith('/Users/x/'))
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: IMG_PNG.toString('base64') });
    if (screen?.taskImages) {
      if (request.method === 'GET' && url.pathname === '/api/cards') return await json([...(await get('/cards')), ...(screen.pins ? FIXTURE_CARDS : [])].map(withTaskImages));
      if (request.method === 'POST' && (url.pathname === '/api/uploads' || /^\/api\/cards\/[^/]+\/uploads$/.test(url.pathname)))
        return await send('Fetch.fulfillRequest', { requestId, responseCode: 201, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(uploadAnswer(url.searchParams.get('name')))).toString('base64') });
      if (request.method === 'DELETE' && /^\/api\/uploads\/[^/]+$/.test(url.pathname)) return await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
      if (request.method === 'POST' && url.pathname === `/api/cards/${modalCard.id}/images`) {
        const ids = (JSON.parse(request.postData ?? '{}').uploads ?? []).join(',');
        if (ids && uploadNames.get(ids)?.endsWith('.png') === false) filesAdded = [...filesAdded, { path: `/Users/x/task-images/2026-11-18-${uploadNames.get(ids)}`, bytes: 2048, media_type: 'application/octet-stream' }];
        else taskAdded = [...taskAdded, TIMG(`2026-11-18-added-${taskAdded.length + 1}.png`)];
        return await json(withTaskImages({ ...modalCard, updatedAt: new Date(Date.now() + 60_000).toISOString() }));
      }
    }
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages` && screen?.images) return await json([...(await get(`/cards/${chat.id}/messages`)), ...IMAGE_MSGS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/image` && screen?.images)
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: IMG_PNG.toString('base64') });
    if (request.method === 'POST' && url.pathname === `/api/cards/${chat.id}/uploads` && screen?.images)
      return await send('Fetch.fulfillRequest', {
        requestId, responseCode: 201, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify(uploadAnswer(url.searchParams.get('name')))).toString('base64'),
      });
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.table) return await json([...(await get('/cards')), ...TOOL_CARDS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages` && screen?.table) return await json([...(await get(`/cards/${chat.id}/messages`)), ...TABLE_MSGS]);
    // The tool rows' artifact cards point at fixture documents: their versions, so the cards don't read « Deleted artifact » (#242).
    const fixtureDoc = /^\/api\/documents\/(doc_uicheck2?)\/versions$/.exec(url.pathname);
    if (request.method === 'GET' && fixtureDoc && screen?.tools) return await json([{ docId: fixtureDoc[1], version: fixtureDoc[1] === 'doc_uicheck' ? 3 : 1, updatedBy: 'atlas', updatedAt: new Date().toISOString() }]);
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.tools) return await json([...(await get('/cards')), ...TOOL_CARDS]);
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.pins) return await json([...(await get('/cards')), ...FIXTURE_CARDS]);
    if (request.method === 'GET' && url.pathname === '/api/cards' && screen?.reports) return await json([...(await get('/cards')), ...REPORT_CARDS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages` && screen?.reports) return await json([...(await get(`/cards/${chat.id}/messages`)), ...REPORTS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages` && screen?.tools) return await json([...(await get(`/cards/${chat.id}/messages`)), ...TOOL_MSGS]);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/tool-calls` && screen?.tools) return await json(TOOL_TIMINGS);
    if (request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/runs` && screen?.tools) return await json([liveRun]);
    // An engine older than the UI under test (--ui before a reinstall) has no tool timings: the rows show none.
    if (request.method === 'GET' && /^\/api\/cards\/[^/]+\/timeline$/.test(url.pathname)) {
      const r = await fetch(BASE + url.pathname + url.search);
      return await json(r.ok ? await r.json() : { runs: [], rewinds: [], summary: null });
    }
    if (request.method === 'GET' && /^\/api\/cards\/[^/]+\/tool-calls$/.test(url.pathname)) {
      const r = await fetch(BASE + url.pathname + url.search);
      return await json(r.ok ? await r.json() : []);
    }
    if (screen?.pane && url.pathname === `/api/chats/${chat.id}/panel` && request.method === 'GET') return await json(paneTabs);
    const pm = screen?.pane && request.method === 'POST' && /^\/api\/chats\/[^/]+\/panel\/(task\/open|task\/focus|task\/close|library\/open|library\/close|open|focus|close|seen)$/.exec(url.pathname);
    if (pm) {
      const body = JSON.parse(request.postData ?? '{}');
      if (pm[1] === 'task/open' || pm[1] === 'task/focus') paneOpen(taskTab([...cards, ...ALL_FIXTURE_CARDS].find((c) => c.id === body.cardId)), body.after);
      else if (pm[1] === 'library/open') paneOpen(libraryTab(), false);
      else if (pm[1] === 'open' || pm[1] === 'focus') { const d = docs.find((x) => x.id === body.docId); if (d) paneOpen(docTab(d), body.after); }
      else if (pm[1] === 'task/close') paneTabs = paneTabs.filter((t) => !(t.kind === 'task' && t.card.id === body.cardId));
      else if (pm[1] === 'library/close') paneTabs = paneTabs.filter((t) => t.kind !== 'library');
      else if (pm[1] === 'close') paneTabs = body.docId ? paneTabs.filter((t) => !(t.kind === 'artifact' && t.doc.id === body.docId)) : [];
      refusedWrites.push(`${screen.name}: ${request.method} ${url.pathname} (kept by the harness, nothing stored)`);
      await json(paneTabs);
      if (pm[1] !== 'seen') setTimeout(() => void paneEvent(), 50);
      return;
    }
    if (url.pathname === `/api/chats/${chat.id}/panel` && request.method === 'GET') return await json(screen?.browser ? browserTabs(screen.browser) : screen?.files ? fileTabs() : screen?.panel ? panelTabs() : []);
    if (screen?.taskBrowser) {
      const t = { ...browserTab(screen.taskBrowser), chatId: modalCard.id, url: 'https://x.com/compose/post', title: 'Post / X' };
      if (url.pathname === '/api/browser' && request.method === 'GET') return await json({ available: true, reason: null });
      if (url.pathname === `/api/browser/tabs/${modalCard.id}` && request.method === 'GET') return await json(t);
      if (url.pathname === '/api/browser/tabs' && request.method === 'GET') return await json([t]);
      if (url.pathname === '/api/browser/view' && request.method === 'PUT') {
        refusedWrites.push(`${screen.name}: ${request.method} ${url.pathname} (answered 204, nothing stored)`);
        return await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
      }
    }
    if (screen?.browser) {
      if (url.pathname === '/api/browser' && request.method === 'GET') return await json({ available: true, reason: null });
      if (url.pathname === '/api/browser/tabs' && request.method === 'GET') return await json([browserTab(screen.browser), ...BROWSER_RECENT]);
      if (url.pathname === `/api/browser/tabs/${chat.id}` && request.method === 'GET') return await json(browserTab(screen.browser));
      if (/^\/api\/chats\/[^/]+\/panel\/(seen|focus)$/.test(url.pathname)) return await json(browserTabs(screen.browser));
      // Where the native view goes and focusing the tab: answered, nothing stored (still listed as refused writes).
      if ((url.pathname === '/api/browser/view' && request.method === 'PUT') || /^\/api\/browser\/tabs\/[^/]+\/focus$/.test(url.pathname)) {
        refusedWrites.push(`${screen?.name}: ${request.method} ${url.pathname} (answered 204, nothing stored)`);
        return await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
      }
    }
    if (screen?.files && /^\/api\/chats\/[^/]+\/panel\/(seen|focus)$/.test(url.pathname)) return await json(fileTabs());
    if (screen?.files && request.method === 'GET' && url.pathname === `/api/cards/${chat.id}/messages`) return await json([...(await get(`/cards/${chat.id}/messages`)), ...FILE_MSGS]);
    if (screen?.files && /^\/api\/chats\/[^/]+\/files\//.test(url.pathname)) {
      const what = url.pathname.split('/').pop(), path = url.searchParams.get('path') ?? '';
      if (what === 'list') { const dir = url.searchParams.get('dir') ?? ''; return await json({ agentId: 'atlas', dir, entries: WS_TREE[dir] ?? [], gitError: null }); }
      if (what === 'read') return await json({ path, kind: 'text', size: FILE_TEXT.length, stamp: 'uicheck', hash: 'uicheck', content: FILE_TEXT, readOnly: null });
      if (what === 'stat') return await json({ path, exists: true, stamp: 'uicheck' });
      if (what === 'find') return await json({ paths: [FILE_PATH], truncated: false });
    }
    // The chat's file-link lookup (#303) is a POST that only reads: answered on every screen (the fixture paths, else
    // « no such file »), so the page raises no « Failed to fetch ».
    if (request.method === 'POST' && /^\/api\/chats\/[^/]+\/files\/links$/.test(url.pathname)) {
      const paths = JSON.parse(request.postData ?? '{"paths":[]}').paths ?? [];
      return await json(Object.fromEntries(paths.map((p) => [p, screen?.files ? (FILE_LINKS[p] ?? null) : null])));
    }
    if (screen?.panel && /^\/api\/chats\/[^/]+\/panel\/(seen|focus)$/.test(url.pathname)) return await json(panelTabs());
    // Opening an update in the Inbox marks it read: answer « done » without storing anything, so the page raises no
    // « Failed to fetch » banner (#225). The write is still listed as refused.
    if (request.method === 'POST' && (screen?.inbox || screen?.v2) && /^\/api\/notifications\/[^/]+\/read$/.test(url.pathname)) {
      refusedWrites.push(`${screen?.name}: ${request.method} ${url.pathname} (answered 204, nothing stored)`);
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
    }
    // The chat's pane reporting what is open (#305): same, a 204 so the page shows no banner.
    if (request.method === 'PUT' && /^\/api\/cards\/[^/]+\/pane$/.test(url.pathname)) {
      refusedWrites.push(`${screen?.name}: ${request.method} ${url.pathname} (answered 204, nothing stored)`);
      return await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [] });
    }
    // Server mode (#349): the footer shows « Server » after the name. A fake « signed in, auth on » answer, nothing stored.
    if (request.method === 'POST' && url.pathname === '/api/auth/check' && screen?.server) return await json({ authenticated: true, enabled: true });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && url.pathname !== '/api/auth/check') {
      refusedWrites.push(`${screen?.name}: ${request.method} ${url.pathname}`);
      return await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    }
    await send('Fetch.continueRequest', { requestId });
  } catch (e) {
    console.error('interception:', e.message);
  }
});
await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
// Uncaught page errors are issues of the screen they happen on.
const pageErrors = [];
handlers.set('Runtime.exceptionThrown', ({ exceptionDetails: d }) => pageErrors.push('page error: ' + (d.exception?.description ?? d.text).split('\n')[0]));
handlers.set('Runtime.consoleAPICalled', ({ type, args }) => type === 'error' && pageErrors.push('console error: ' + args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 160)));
if (process.env.UI_CHECK_DEBUG) {
  handlers.set('Network.loadingFailed', (p) => console.error('net fail', p.errorText, p.requestId));
  handlers.set('Network.webSocketClosed', (p) => console.error('ws closed', p));
  handlers.set('Network.webSocketCreated', (p) => console.error('ws created', p.url));
  handlers.set('Network.webSocketHandshakeResponseReceived', (p) => console.error('ws handshake', p.response.status));
  handlers.set('Runtime.consoleAPICalled', ({ type, args }) => console.error('console', type, args.map((a) => a.value ?? a.description).join(' ').slice(0, 300)));
  await send('Network.enable');
}
await send('Page.enable');
await send('Runtime.enable');
// The page's event stream, kept for screens that play a live event (the merged toast, #265: it fires only on a live
// review → done, never on a load). Read-only: the event is dispatched to the page's own socket, nothing is sent.
await send('Page.addScriptToEvaluateOnNewDocument', { source: `{ const W = window.WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); window.__uicheckWs = this; } }; }` });

// ── In-page checks ──
const VISIBLE_RECT = `
  /** The part of e's box actually on screen: clipped by every ancestor that clips (scrollers, overflow hidden) and the viewport. */
  const visibleRect = (e, r = e.getBoundingClientRect()) => {
    let l = r.left, t = r.top, rr = r.right, b = r.bottom;
    for (let p = e.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const c = p.getBoundingClientRect();
      if (s.overflowX !== 'visible') { l = Math.max(l, c.left); rr = Math.min(rr, c.right); }
      if (s.overflowY !== 'visible') { t = Math.max(t, c.top); b = Math.min(b, c.bottom); }
    }
    l = Math.max(l, 0); t = Math.max(t, 0); rr = Math.min(rr, innerWidth); b = Math.min(b, innerHeight);
    return { left: l, top: t, right: rr, bottom: b, width: Math.max(0, rr - l), height: Math.max(0, b - t) };
  };`;
const CHECK = (devW, devH) => `((minFont, W, H) => {${VISIBLE_RECT}
  const issues = [];
  // On a phone, a layout wider than the screen makes the browser zoom out: everything gets smaller.
  if (innerWidth > W + 1) issues.push('layout is ' + innerWidth + 'px wide on a ' + W + 'px screen (the page zooms out)');
  const shown = (e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && +s.opacity > 0.05; };
  const meet = (a, b) => !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1);
  const short = (e) => (e.value || e.textContent || e.getAttribute('aria-label') || e.className || e.tagName).toString().trim().replace(/\\s+/g, ' ').slice(0, 40);
  const scrolls = (e) => { for (let p = e.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return true; } return false; };
  // 1. Horizontal overflow of the page.
  const sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  if (sw > W + 1) issues.push('page scrolls horizontally: ' + sw + 'px > ' + W + 'px');
  // 2. Text: smaller than the minimum, or off-screen without a scroll container.
  for (const e of document.querySelectorAll('body *')) {
    if (e.closest('svg, canvas, [aria-hidden=true]')) continue;
    const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || ((e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') && (e.value || e.placeholder));
    if (!own || !shown(e)) continue;
    const fs = parseFloat(getComputedStyle(e).fontSize);
    if (fs < minFont) issues.push('text ' + fs + 'px < ' + minFont + 'px: ' + e.tagName.toLowerCase() + '.' + [...e.classList].join('.') + ' "' + short(e) + '"');
    const r = e.getBoundingClientRect();
    if ((r.right > W + 1 || r.left < -1) && !scrolls(e)) issues.push('off-screen text: "' + short(e) + '"');
  }
  // 3. Pins, the toast (#265) and the chat's floating buttons never cover messages or the composer: compare what is really visible.
  const floats = [...document.querySelectorAll('.chat-pin, .chat-menu, .doc-reopen, .toast')].filter(shown);
  for (const p of floats) {
    const pr = visibleRect(p);
    if (pr.width < 1 || pr.height < 1) continue;
    for (const m of document.querySelectorAll('.chat .msg, .chat .sys-note, .chat .run-status, .waiting-line, .composer')) {
      if (!shown(m)) continue;
      // The task panel lies over the chat (#222, overlay): its own conversation is not under the chat's pins.
      if (!!m.closest('.side-doc') !== !!p.closest('.side-doc')) continue;
      const r = visibleRect(m);
      if (r.width < 1 || r.height < 1) continue;
      if (meet(pr, r)) issues.push(short(p.querySelector('.chat-pin-title') || p) + ' covers ' + (m.classList.contains('composer') ? 'the composer' : 'message "' + short(m) + '"'));
    }
  }
  // The toast never covers the sidebar's foot (the user and Settings stay clickable, #265).
  for (const t of [...document.querySelectorAll('.toast')].filter(shown))
    for (const foot of [...document.querySelectorAll('.sidebar-foot')].filter(shown))
      if (meet(t.getBoundingClientRect(), foot.getBoundingClientRect())) issues.push('the toast covers the sidebar foot (user, Settings)');
  // 4. Panel inside the screen; side by side, it never covers the chat or the screen beside it (#222).
  const inside = (r) => r.left >= -1 && r.top >= -1 && r.right <= W + 1 && r.bottom <= H + 1;
  if (document.querySelector('.card-modal, .card-scrim > :not(.new-card-modal)')) issues.push('a task opened in a modal (#222: always the side panel)');
  const sd = document.querySelector('.side-doc');
  if (sd) {
    const r = sd.getBoundingClientRect();
    if (!inside(r)) issues.push('panel off-screen: ' + [r.left, r.top, r.right, r.bottom].map(Math.round));
    const cp = document.querySelector('.chat-view .chat-pane');
    if (sd.classList.contains('side') && cp && shown(cp) && meet(cp.getBoundingClientRect(), r)) issues.push('side panel overlaps the chat');
    for (const scr of document.querySelectorAll('.task-split > :not(.side-doc)')) {
      if (sd.classList.contains('side') && shown(scr) && meet(scr.getBoundingClientRect(), r)) issues.push('side panel overlaps the screen beside it');
    }
    if (r.width < Math.min(320, W)) issues.push('panel too narrow: ' + Math.round(r.width) + 'px');
    // A task beside its chat (#107): the composer and the header stay in view, the brief doesn't push them out.
    if (sd.classList.contains('thread-panel') || sd.querySelector('.sd-taskview')) {
      for (const sel of ['.composer textarea', sd.classList.contains('thread-panel') ? '.cm-head' : '.sd-taskview > .sd-bar']) {
        const el = sd.querySelector(sel), q = el && el.getBoundingClientRect();
        if (!q || q.height < 1 || !inside(q) || q.right > r.right + 1) issues.push('thread panel: ' + sel + ' not in view');
      }
      const body = sd.querySelector('.cm-body'), desc = sd.querySelector('div.cm-desc');
      if (body && desc && desc.getBoundingClientRect().height > body.clientHeight * 0.6) issues.push('thread panel: the description fills the panel');
      if (sd.scrollWidth > sd.clientWidth + 1) issues.push('thread panel scrolls sideways');
    }
  }
  // 5. Markdown table cells with prose stay readable: never narrower than ~10 characters, never broken inside a word.
  for (const td of document.querySelectorAll('.md td, .md th')) {
    // A Library tile's preview is the page scaled down on purpose (#120): not text to read.
    if (!shown(td) || td.closest('[aria-hidden=true]')) continue;
    const text = [...td.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    if (text.length < 20) continue;
    const fs = parseFloat(getComputedStyle(td).fontSize), w = td.getBoundingClientRect().width;
    if (w < fs * 6) issues.push('table column crushed to ' + Math.round(w) + 'px: "' + text.slice(0, 30) + '"');
  }
  // 6. An error banner the page raised on its own (« task c_… not found », a failed fetch): a fixture the harness forgot to
  // serve, or a real bug. No screen expects one.
  for (const b of document.querySelectorAll('.app-error, .login .state-err')) if (shown(b)) issues.push('error banner: "' + short(b) + '"');
  // 7. Two pieces of text in the same header never overlap (#224: the « All tasks » tab drawn over the « Tasks » title at
  // 390 px). Text boxes of the visible text nodes, clipped like the page clips them; an overlap of more than 2 px both ways.
  for (const hd of document.querySelectorAll('header, .screen-head, .section-head, .cm-head')) {
    if (!shown(hd) || hd.closest('[aria-hidden=true]')) continue;
    const boxes = [];
    const walk = document.createTreeWalker(hd, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode()); ) {
      const e = n.parentElement;
      if (!n.textContent.trim() || !e || e.closest('svg, [aria-hidden=true], script, style') || !shown(e)) continue;
      const rg = document.createRange(); rg.selectNodeContents(n);
      // One box per line of the text node (a wrapped paragraph's bounding box would cover its neighbours).
      for (const q of rg.getClientRects()) {
        const v = visibleRect(e, q);
        // An ellipsized title clips itself: its text node is wider than what is drawn.
        const es = getComputedStyle(e), eb = e.getBoundingClientRect();
        if (es.overflowX !== 'visible') { v.left = Math.max(v.left, eb.left); v.right = Math.min(v.right, eb.right); v.width = Math.max(0, v.right - v.left); }
        if (es.overflowY !== 'visible') { v.top = Math.max(v.top, eb.top); v.bottom = Math.min(v.bottom, eb.bottom); v.height = Math.max(0, v.bottom - v.top); }
        if (v.width > 2 && v.height > 2) boxes.push({ text: n.textContent.trim().slice(0, 30), r: v });
      }
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i].r, b = boxes[j].r;
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2)
        if (boxes[i].text !== boxes[j].text) issues.push('header text overlaps: "' + boxes[i].text + '" and "' + boxes[j].text + '"');
    }
  }
  const pl = document.querySelector('.pal');
  if (pl) { const r = pl.getBoundingClientRect(); if (!inside(r)) issues.push('palette off-screen: ' + [r.left, r.top, r.right, r.bottom].map(Math.round)); }
  return [...new Set(issues)];
})(${MIN_FONT}, ${devW}, ${devH})`;

/** Visible key labels of the screen with their on-screen box (css px), for OCR. Text hidden under something else is skipped. */
const KEYS = (selectors) => `((sels) => {${VISIBLE_RECT}
  const out = [], W = innerWidth, H = innerHeight;
  for (const sel of sels) {
    let n = 0;
    for (const e of document.querySelectorAll(sel)) {
      if (n >= 4) break;
      const input = e.tagName === 'INPUT' || e.tagName === 'TEXTAREA';
      // A label around a select shows the chosen option, not the first one (innerText lists every option).
      const pick = !input && e.querySelector(':scope > select');
      const text = (input ? e.value : pick ? pick.selectedOptions[0]?.text ?? '' : e.innerText || '').split('\\n')[0].trim();
      if (!text) continue;
      let r, lines = 1, first;
      if (input) r = first = e.getBoundingClientRect();
      // The chosen option is read inside the select, not in the label above it: the select's box must be whole (#369:
      // a field cut by the window's bottom edge passed on its label line and OCR read « Lead » for « @atlas »).
      else if (pick) r = first = pick.getBoundingClientRect();
      else { const rg = document.createRange(); rg.selectNodeContents(e); r = rg.getBoundingClientRect(); const qs = [...rg.getClientRects()]; lines = new Set(qs.map((q) => Math.round(q.top))).size; first = qs.find((q) => q.height > 0) || r; }
      const v = visibleRect(e, r);
      if (v.width < 24 || v.height < 6) continue;
      const s = getComputedStyle(e); if (s.visibility === 'hidden' || +s.opacity < 0.5) continue;
      // Skip text partly under something else (overlay panel, modal): OCR would read the other thing.
      const cy = v.top + v.height / 2, mine = (x) => { const t = document.elementFromPoint(x, cy); return t && (e.contains(t) || t.contains(e)); };
      if (![v.left + 3, v.left + v.width / 2, v.right - 3].every(mine)) continue;
      // Wrapped text cut by a scroller's edge (a board column peeking in): the crop holds the starts of several lines,
      // nothing to compare against.
      if (lines > 1 && v.width < r.width - 1) continue;
      // A line cut by a scroller's top or bottom edge (the next message peeking in): half a line can't be read.
      if (lines === 1 && v.height < r.height * 0.8) continue;
      // Same for the first line of a label whose inline parts sit at slightly different tops (counted as several
      // lines): OCR reads the first line, so it must be (almost) whole (#102: a report row cut at 54% by the scroller).
      if (Math.min(v.top + v.height, first.bottom) - Math.max(v.top, first.top) < first.height * 0.8) continue;
      // Clipped (ellipsis, scrolled row): only the visible start of the text can be read.
      out.push({ sel, text, shown: v.width / r.width, x: v.left, y: v.top, w: v.width, h: v.height }); n++;
    }
  }
  return out;
})(${JSON.stringify(selectors)})`;

// ── OCR ──
const OCR_SRC = join(HERE, 'ocr.swift');
const OCR_BIN = join(tmpdir(), 'atlas-ui-check-ocr');
if (!existsSync(OCR_BIN) || statSync(OCR_BIN).mtimeMs < statSync(OCR_SRC).mtimeMs) execFileSync('swiftc', ['-O', '-o', OCR_BIN, OCR_SRC], { stdio: 'inherit' });

// ── Run ──
mkdirSync(OUT, { recursive: true });
const report = {};
const shots = [];
for (const w of WIDTHS) {
  const h = HEIGHT[w] ?? 800;
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: w < 500 });
  await send('Emulation.setTouchEmulationEnabled', { enabled: w < 500, maxTouchPoints: 5 }); // phone: pointer: coarse
  for (let s of SCREENS) {
    screen = s;
    paneTabs = s.paneTabs ? s.paneTabs() : [];
    taskAdded = [];
    filesAdded = [];
    await send('Page.navigate', { url: 'about:blank' });
    await sleep(100);
    pageErrors.length = 0;
    await send('Page.navigate', { url: PAGE_BASE + '/' + (THEME ? '?theme=' + THEME : '') + s.hash });
    const key = `${w} ${s.name}`;
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      await sleep(150);
      ready = await evaluate(`!!document.querySelector(${JSON.stringify(s.ready)})`).catch(() => false);
    }
    await sleep(700); // fonts, transitions, late fetches
    if (ready && s.then) {
      // A step after load (open the palette…): run it, then wait for what it shows.
      await evaluate(`(async () => { ${s.then.js} })()`).catch((e) => {
        throw new Error(`${key}: the step after load failed: ${e.message}`);
      });
      ready = false;
      for (let i = 0; i < 40 && !ready; i++) {
        await sleep(100);
        ready = await evaluate(`!!document.querySelector(${JSON.stringify(s.then.ready)})`).catch(() => false);
      }
      await sleep(300);
      if (!ready) s = { ...s, ready: s.then.ready };
    }
    const issues = ready ? await evaluate(CHECK(w, h)) : [`never showed ${s.ready}; page says: ` + (await evaluate('(async () => document.body.innerText.slice(0, 120) + " | " + self.origin + " " + location.href + " | " + (await fetch("/api/chats").then(r => r.status + " " + r.headers.get("content-type"), e => String(e))))()')).replace(/\s+/g, ' ')];
    if (SPEC && ready) issues.push(...(await evaluate(SPEC_AUDIT(w, FONT_SCALE, FONT_EXCEPTIONS, MIN_CONTRAST))));
    issues.push(...pageErrors.splice(0));
    const keys = ready ? await evaluate(KEYS(s.keys)) : [];
    if (process.env.UI_CHECK_EVAL) console.log(key, JSON.stringify(await evaluate(process.env.UI_CHECK_EVAL)));
    const file = join(OUT, `${w}-${s.name}.png`);
    writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    report[key] = { issues, keys };
    shots.push({ key, file });
    process.stdout.write('.');
  }
}
console.log();
screen = null;
ws.close();

// OCR every screenshot in one process, then match each key label with the text read in its box.
// Apple Vision writes its cache under ~/Library/Caches of the user's real home, which the agent sandbox denies (#314): it
// dies with « Fatal error … nilError ». CFFIXED_USER_HOME = $HOME points that cache at the shell's own home (the workspace in
// the sandbox, the real home elsewhere, so nothing changes there). A Vision failure stops the run, in or out of the sandbox.
const runOcr = (files) => execFileSync(OCR_BIN, files, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CFFIXED_USER_HOME: process.env.HOME } });
const ocr = new Map(
  runOcr(shots.map((s) => s.file))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .map((o) => [o.file, o]),
);
// Vision on a whole page sometimes drops a line it reads at once on its own (« Available to add » level with a nav item
// of the next column, #308). A label whose text it did not read gets another read of the label's box alone, with a
// margin of 24 px. Vision also drops a line from one crop and reads it from the next (#328: in one sandbox the page and
// the 24 px crop gave nothing for a description, 0 / 8 / 60 px gave the whole line, same PNG), so a label still unread
// is read again with other margins. « Unread » is a label whose text is not in what Vision read in its box (`labelRead`),
// not a box with no line in it (#343: at 1100 px Vision dropped the text of a row and read only its chevron or its
// time, so the box was not empty and the label was never retried). Text that is truly unreadable stays unread after
// every margin and still fails. 16 px (#549): a workflow's long name at 1440 px came back empty from the page and from
// the 24, 8, 0 and 60 px crops of the same PNG, and whole from 12, 16, 20 and 40 px.
const sharp = (await import('sharp')).default;
const MARGINS = [24, 8, 0, 60, 16];
let cropN = 0;
for (const margin of MARGINS) {
  const missed = [];
  for (const { key, file } of shots) {
    const { lines, w, h } = ocr.get(file);
    const scale = w / Number(key.split(' ')[0]);
    for (const k of report[key].keys) {
      const box = boxOf(k, scale);
      if (labelRead(k, lines, scale).ok) continue;
      const left = Math.max(0, Math.floor(box.l - margin)), top = Math.max(0, Math.floor(box.t - margin));
      const width = Math.min(w, Math.ceil(box.r + margin)) - left, height = Math.min(h, Math.ceil(box.b + margin)) - top;
      if (width < 8 || height < 8) continue;
      const crop = join(OUT, `ocr-crop-${cropN++}.png`);
      await sharp(file).extract({ left, top, width, height }).toFile(crop);
      missed.push({ key, box, crop, left, top });
    }
  }
  if (!missed.length) break;
  const recrop = new Map(runOcr(missed.map((m) => m.crop)).trim().split('\n').map((l) => JSON.parse(l)).map((o) => [o.file, o.lines]));
  for (const m of missed) {
    const { lines } = ocr.get(shots.find((s) => s.key === m.key).file);
    // Only what the crop read inside the label's own box: the rest of a wide margin is its neighbours, read already.
    for (const o of recrop.get(m.crop) ?? []) {
      const l = { ...o, x: o.x + m.left, y: o.y + m.top };
      if (inBox(l, m.box)) lines.push(l);
    }
    rmSync(m.crop, { force: true });
  }
}
for (const { key, file } of shots) {
  const { lines, w } = ocr.get(file);
  const scale = w / Number(key.split(' ')[0]);
  for (const k of report[key].keys) {
    const { skip, read, conf, ok } = labelRead(k, lines, scale);
    if (skip) continue; // icons, single glyphs
    k.ocr = { read, conf: +conf.toFixed(2) };
    if (!ok) report[key].issues.push(`OCR can't read "${k.text.slice(0, 40)}" (${k.sel}): read "${read.slice(0, 40)}" conf ${conf.toFixed(2)}`);
  }
}

writeFileSync(join(OUT, 'report.json'), JSON.stringify({ base: BASE, chat: chat.id, modalCard: modalCard.id, doc: doc?.id, report, refusedWrites }, null, 1));
let total = 0;
for (const [key, r] of Object.entries(report)) {
  total += r.issues.length;
  if (r.issues.length) console.log(`✗ ${key}\n  - ` + r.issues.join('\n  - '));
}
if (refusedWrites.length) console.log('Writes refused (read-only harness):\n  ' + [...new Set(refusedWrites)].join('\n  '));
const labels = Object.values(report).reduce((n, r) => n + r.keys.filter((k) => k.ocr).length, 0);
console.log(`${Object.keys(report).length} screens × checks, ${labels} labels OCR'd: ${total ? total + ' issue(s)' : 'no issues'}. Screenshots: ${OUT}`);
cleanup();
process.exit(total ? 1 : 0);
