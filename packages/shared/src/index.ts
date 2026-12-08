import { z } from 'zod';
import { type Doc, type Folder, type PanelTab } from './documents.ts';

export * from './documents.ts';
export * from './comments.ts';
export * from './quotes.ts';
export * from './paneHelper.ts';
import { COMMENTS_MAX, PostComment } from './comments.ts';
import { PostQuote, QUOTES_MAX } from './quotes.ts';
export * from './cardRefs.ts';
export * from './projects.ts';
export * from './pane.ts';
export * from './browser.ts';
export * from './terminal.ts';
export * from './files.ts';
export * from './plainText.ts';
export * from './exchanges.ts';
import { TaskFile } from './files.ts';
import type { BrowserSelection, BrowserTab } from './browser.ts';
import { PaneSees } from './pane.ts';
import type { Project } from './projects.ts';

/** Kanban statuses, in board order (design §7, §16). 'closed' = cancelled: nothing (more) is done; unlike 'done' it
 * doesn't satisfy a child's parents. */
export const CARD_STATUSES = ['triage', 'todo', 'ready', 'running', 'blocked', 'review', 'done', 'closed', 'archived'] as const;
export const CardStatus = z.enum(CARD_STATUSES);
export type CardStatus = z.infer<typeof CardStatus>;

/** Why a card is blocked (design §7). */
export const BLOCK_KINDS = ['needs_input', 'dependency', 'capability', 'transient'] as const;
export const BlockKind = z.enum(BLOCK_KINDS);
export type BlockKind = z.infer<typeof BlockKind>;

export const Block = z.object({
  kind: BlockKind,
  reason: z.string(),
  /** Suggested answers, recommended first. */
  options: z.array(z.string()),
  /** Transient blocks: when the dispatcher retries. */
  until: z.string().nullable(),
  /**
   * « Needs secret X » (#207, #297): the secret this blocked task waits for (name and the agent's description, never a
   * value). The chat, the task and the Inbox show a box to type its value (POST /api/cards/:id/secret).
   */
  secret: z.object({ name: z.string(), description: z.string() }).nullable().optional(),
});
export type Block = z.infer<typeof Block>;

/* ── Images (#103) ─────────────────────────────────────────────────────────── */

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const ImageMediaType = z.enum(IMAGE_TYPES);
export type ImageMediaType = z.infer<typeof ImageMediaType>;
/** An image file over this size is refused (upload, read_file, web_fetch). */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Images per user message (of its ATTACH_MAX attachments). */
export const IMAGE_MAX_PER_MESSAGE = 5;
/** Images attached to a task (its description, #119), of its ATTACH_MAX attachments. */
export const IMAGE_MAX_PER_TASK = 5;
/** Any file attached to a message or a task (#348) over this size is refused. */
export const FILE_MAX_BYTES = 100 * 1024 * 1024;
/** Attachments (pictures and other files) per message, and per task (#348). */
export const ATTACH_MAX = 10;
/** An id from POST /api/uploads (a staged file). */
export const UploadId = z.string().regex(/^up_[a-z0-9-]+$/);
/** Only the newest this-many images of a conversation go to the model as pictures; older ones become a text line. */
export const IMAGE_KEEP = 6;

/**
 * A picture in the transcript. The bytes stay in a file (absolute `path`, in an agent workspace or its outputs);
 * the transcript keeps only this reference, so SQLite stays small. `data` (base64 of the possibly downscaled picture,
 * with `media_type` describing it) is filled only in the view handed to a provider, never stored.
 */
export const ImageBlock = z.object({
  type: z.literal('image'),
  path: z.string(),
  media_type: ImageMediaType,
  width: z.number().int(),
  height: z.number().int(),
  bytes: z.number().int(),
  sha256: z.string(),
  data: z.string().optional(),
});
export type ImageBlock = z.infer<typeof ImageBlock>;

/**
 * A pull request linked to a task (#189): the task sits In review while it is open, goes Done when it merges and back to
 * Ready when CI, a conflict or QA fails. Read from GitHub by the engine (`gh api`); `error` = the last read failed.
 */
export const CardPr = z.object({
  /** owner/name, from the PR's url. */
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  branch: z.string().nullable(),
  base: z.string().nullable(),
  headSha: z.string().nullable(),
  state: z.enum(['open', 'merged', 'closed']),
  mergeSha: z.string().nullable(),
  /** GitHub's mergeable: false = conflicts with its base; null = not computed yet. */
  mergeable: z.boolean().nullable(),
  /** The head's check runs together: null = none (yet). */
  ci: z.enum(['pending', 'success', 'failure']).nullable(),
  /** When ci is failure: the red check, named and linked (#238; a repo's own rules are its CI checks). */
  ciFailed: z.object({ name: z.string(), url: z.string().nullable() }).nullable(),
  /** The `qa/validated` status on the head (scripts/pr/validate.mjs). */
  qa: z.enum(['pending', 'success', 'failure']).nullable(),
  qaDescription: z.string().nullable(),
  /** Last successful read from GitHub. */
  checkedAt: z.string().nullable(),
  /** Why the last read failed, and since when reads fail (null = the last read worked). */
  error: z.string().nullable(),
  errorSince: z.string().nullable(),
  /** The head sha the reviewer was started on (once per head). */
  reviewedSha: z.string().nullable(),
  /** Lines added and removed, files changed (GitHub's count, #544): null until read. */
  additions: z.number().int().nullable().default(null),
  deletions: z.number().int().nullable().default(null),
  files: z.number().int().nullable().default(null),
  /** A sub-agent chat's own word on its tests (pr_link `tests`, #544: « 22 passed · browserTools.test.ts »), else null. */
  tests: z.string().nullable().default(null),
});
export type CardPr = z.infer<typeof CardPr>;

/**
 * What unsticks a stuck task (#237): retry_review starts the reviewer again, restart a new work run, ready moves a
 * todo whose parents are done to Ready, open just opens it (Master decides).
 */
export const STALL_ACTIONS = ['retry_review', 'restart', 'ready', 'open'] as const;
export const CardStall = z.object({
  /** The rule that matched: the state it is stuck in. */
  rule: z.enum(['review', 'running', 'ready', 'todo']),
  /** Plain words, without the duration: « CI is green, no review is running ». */
  reason: z.string(),
  /** When the stuck stretch began (the card shows the time in state from statusSince). */
  since: z.string(),
  action: z.enum(STALL_ACTIONS),
});
export type CardStall = z.infer<typeof CardStall>;

/** « 35 min », « 2 h », « 1 d »: a time in state, rounded down. */
export function sinceLabel(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

/** The words for a status in « In review for 2 h » (stalls, #237). */
export const STALL_STATE: Record<CardStall['rule'], string> = { review: 'In review', running: 'Working', ready: 'Ready', todo: 'Todo' };
/** The card's stuck mark and Inbox text: « In review for 2 h: CI is green, no review is running ». */
export const stallText = (s: CardStall, statusSince: string | null, now = Date.now()): string =>
  `${STALL_STATE[s.rule]} for ${sinceLabel(statusSince ?? s.since, now)}: ${s.reason}`;

export const Card = z.object({
  id: z.string(),
  /** Board cards: sequential number shown as #N (never reused). Direct chats: null. */
  number: z.number().int().nullable().default(null),
  title: z.string(),
  body: z.string(),
  status: CardStatus,
  assignee: z.string().nullable(),
  priority: z.number().int(),
  /** 'main': the kanban board. 'direct': the user's direct chat with the assignee (one per agent, never on the board). */
  board: z.enum(['main', 'direct']).default('main'),
  parents: z.array(z.string()),
  /** Why it is blocked: only on a 'blocked' card, and a blocked card always needs the user (#131). */
  block: Block.nullable(),
  /**
   * A temporary failure (rate limit, 5xx, plan paused until a reset, or task_block transient): the card waits in 'todo'
   * and the dispatcher moves it to 'ready' at `at`. Not the user's problem, so not a block (#131).
   */
  retry: z.object({ at: z.string(), reason: z.string() }).nullable().default(null),
  /** Plain-words reason a card isn't moving (« why not running »), computed from the tables. */
  waiting: z.string().nullable(),
  conversationId: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Model and effort chosen for this card/chat (null = the agent's model, the model's default effort). */
  modelId: z.string().nullable().default(null),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().default(null),
  /** Direct chats: a better title is being generated by the model (at the user's 3rd message). */
  naming: z.boolean().default(false),
  /** Direct chats: its agent is running a turn right now (a direct chat's status stays 'done'; this is the live signal). */
  working: z.boolean().default(false),
  /**
   * Direct chats (#338): the agent's final reply (the message its run ended with) came while Master wasn't looking: bold
   * name and a dot in the sidebar, counted on the Chats tab, the Dock and the title.
   */
  unread: z.boolean().default(false),
  /** Direct chats (#338): the last message Master has seen (0: none). The « New » line goes above the first one after it. */
  readSeq: z.number().int().default(0),
  /** The direct chat this card was created from (card_create in a chat): told when it finishes, closes, stops or needs the user. */
  originCard: z.string().nullable().default(null),
  /** A sub-agent chat (#542): the chat that started it with agent_run. null = a chat Master opened, or a task. */
  parentChat: z.string().nullable().default(null),
  /**
   * A chat opened by a workflow run (#560, decision 1a: a review chat, #549): kept out of the sidebar, shown in the
   * workflow's Runs and in the Inbox when it needs Master.
   */
  runChat: z.boolean().default(false),
  /** Pictures attached to the task itself (#119): files in <data>/task-images/, shown to its assignee at each run. */
  images: z.array(ImageBlock).default([]),
  /** Other files attached to the task (#348), in <data>/task-images/ beside its pictures; the assignee gets a copy. */
  files: z.array(TaskFile).default([]),
  /** The agent that checks this task's pull requests while it is In review (#189); null = none yet. */
  reviewer: z.string().nullable().default(null),
  /** Its pull requests (#189), oldest link first. */
  prs: z.array(CardPr).default([]),
  /** The project it belongs to (#213): set at creation, never changes. */
  projectId: z.string().default('atlas'),
  /** Since when it is in its current status (#237): « In review · 2 h ». */
  statusSince: z.string().nullable().default(null),
  /** Stuck in its state with nothing moving it (#237): why, since when, and what the Inbox offers. Null = moving. */
  stall: CardStall.nullable().default(null),
  /**
   * In review in a project whose Review workflow is off or deleted (#263): nothing reviews it. The task offers « Turn
   * it on » and « Validate by hand ». null otherwise.
   */
  reviewOff: z.object({ projectId: z.string(), projectName: z.string(), workflowId: z.string().nullable() }).nullable().default(null),
  /**
   * In Triage in a project whose Triage workflow is off or deleted, with no Triage run on it (#423): nothing triages
   * it. The task says so, with « Turn it on ». null otherwise.
   */
  triageOff: z.object({ projectId: z.string(), projectName: z.string(), workflowId: z.string().nullable() }).nullable().default(null),
});
export type Card = z.infer<typeof Card>;

export const CreateCard = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(20_000).default(''),
  status: CardStatus.default('triage'),
  assignee: z.string().nullable().default(null),
  priority: z.number().int().default(0),
  parents: z.array(z.string()).default([]),
  /** Staged images (POST /api/uploads) to attach to the new task (#119): the API moves them, the row lists them. */
  uploads: z.array(UploadId).max(ATTACH_MAX).default([]),
  /** Its project (#213), fixed for good; omitted = the default project (the oldest active one). */
  projectId: z.string().min(1).optional(),
});
export type CreateCard = z.input<typeof CreateCard>;
/** POST /api/cards/:id/images: staged files (pictures or others, #348) added to an existing task. */
export const AddCardImages = z.object({ uploads: z.array(UploadId).min(1).max(ATTACH_MAX) });

/** How hard the model thinks: Claude output_config.effort, OpenAI reasoning.effort; Ollama gets low/medium/high. */
export const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type Effort = z.infer<typeof Effort>;

export const UpdateCard = z
  .object({
    /** This card's or chat's model instead of its agent's; null = the agent's model. */
    modelId: z.string().nullable(),
    /** null = the model's default effort. */
    effort: Effort.nullable(),
    title: z.string().trim().min(1).max(200),
    body: z.string().max(20_000),
    status: CardStatus,
    assignee: z.string().nullable(),
    priority: z.number().int(),
    parents: z.array(z.string()),
  })
  .partial();
export type UpdateCard = z.infer<typeof UpdateCard>;

/** Content blocks, Anthropic-shaped so the transcript can be replayed to a model as-is. */
export const ContentBlock = z.discriminatedUnion('type', [
  ImageBlock,
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() }),
  z.object({ type: z.literal('redacted_thinking'), data: z.string() }),
  z.object({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({
    type: z.literal('tool_result'),
    tool_use_id: z.string(),
    content: z.string(),
    is_error: z.boolean().optional(),
    /** Pictures the tool returned (read_file / web_fetch of an image). */
    images: z.array(ImageBlock).optional(),
  }),
  // A tool the provider runs itself (Anthropic's web search). Replayed to the API as-is; never run by Atlas.
  z.object({ type: z.literal('server_tool_use'), id: z.string(), name: z.string(), input: z.unknown() }),
  // Its result: Anthropic's content (search results with encrypted_content, or an error object), kept verbatim.
  // origin: the account that ran it (#173): its encrypted_content only replays through that account; Atlas's own
  // field, never sent. Missing on results stored before #173 (they replay as text).
  z.object({ type: z.literal('web_search_tool_result'), tool_use_id: z.string(), content: z.unknown(), origin: z.string().optional() }),
]);
export type ContentBlock = z.infer<typeof ContentBlock>;

export const Message = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number().int(),
  role: z.enum(['user', 'assistant']),
  author: z.string(),
  content: z.array(ContentBlock),
  at: z.string(),
  /** Hidden by a rewind (only in the agent's history_search; never in the chat or the model's view). */
  rewound: z.boolean().optional(),
  /** Master's message: the pane tab open when it was sent, the eye on (#305); the agent was told when it changed. */
  pane: PaneSees.optional(),
});
export type Message = z.infer<typeof Message>;

/* ── Rewind (« Rewind to here », Undo; Stop/Esc only stops, #374) ────────── */

/** A file a rewind puts back: its content restored, recreated (deleted since), or deleted (created since). */
export interface FileChange {
  path: string;
  change: 'restored' | 'recreated' | 'deleted';
}
/**
 * Something the rewound part did outside the chat and its files (card #138), and what the rewind does with it: `undone`
 * (a task nobody started closed, a message nobody read withdrawn, a new memory archived, a new schedule turned off; Undo
 * brings it back) or `kept` (already done or read: it can't be taken back), with why.
 */
export interface SideEffect {
  kind: 'task' | 'task_change' | 'message' | 'memory' | 'memory_change' | 'schedule' | 'schedule_delete' | 'artifact' | 'canvas' | 'push';
  /** How it is named: « #131 Mockup: artifacts library », « @zurich », « m104 Library tiles… ». */
  label: string;
  /** The card a task or message is about (a link), else null. */
  cardId: string | null;
  outcome: 'undone' | 'kept';
  /** What happened to it: closed, withdrawn, archived, turned off; « stays » when kept. */
  action: string;
  /** Why it is kept (« @munih already worked on it », « already read »), or null. */
  why: string | null;
}
/** What rewinding to a user message would do (the confirm dialog). */
export interface RewindPreview {
  seq: number;
  /** Messages hidden from the chat (that one and every one after it). */
  hidden: number;
  files: FileChange[];
  /** Why files can't be restored (no snapshot before this message, git missing…); messages are still hidden. */
  filesError: string | null;
  /** What the rewound part did elsewhere: undone or kept (#138). */
  effects: SideEffect[];
}
/** A rewind done: `text` goes back in the composer; Undo with its id. */
export interface RewindResult extends RewindPreview {
  id: string;
  text: string;
}
export const RewindRequest = z.object({ seq: z.number().int().positive() });
/** A composer slash command (#99): /clear, or /compact with an optional focus for the summary. */
export const SlashCommand = z.object({ command: z.enum(['clear', 'compact']), arg: z.string().trim().max(2000).optional() });
export type SlashCommand = z.infer<typeof SlashCommand>;
/** What /compact did: `messages` folded into the summary (tool results not counted). */
export interface CompactResult {
  uptoSeq: number;
  messages: number;
  summaryChars: number;
}

/** One item of an agent's todo list (todo_write: the full list each call, stored per conversation). */
export const TodoItem = z.object({
  content: z.string().trim().min(1).max(500),
  status: z.enum(['pending', 'in_progress', 'completed']),
});
export type TodoItem = z.infer<typeof TodoItem>;
export const TODO_LIMIT = 50;

/**
 * A user message. `uploads`: ids from POST /api/cards/:id/uploads; `comments`: places on the pane's open tab with
 * Master's words (#304); `quotes`: passages of this chat's messages with Master's notes (#367). A message may be images,
 * comments or quotes only (then `text` is empty).
 */
export const PostMessage = z
  .object({
    text: z.string().trim().max(100_000).default(''),
    uploads: z.array(UploadId).max(ATTACH_MAX).default([]),
    /**
     * What is open in the chat's right pane (#305), the eye on; null = closed, or left out of this message. Absent (a
     * voice message, #305): what the chat's pane last reported (PUT /api/cards/:id/pane).
     */
    pane: PaneSees.nullable().optional(),
    comments: z.array(PostComment).max(COMMENTS_MAX).default([]),
    quotes: z.array(PostQuote).max(QUOTES_MAX).default([]),
  })
  .refine((m) => m.text.length > 0 || m.uploads.length > 0 || m.comments.length > 0 || m.quotes.length > 0, { message: 'a message needs text, a file, a comment or a quote' });
/**
 * A file waiting to be sent (POST /api/cards/:id/uploads): the composer shows it, the message names its id. `kind`
 * image: a picture the model sees (png, jpeg, gif, webp up to IMAGE_MAX_BYTES, read from its bytes, with its size);
 * file: anything else (#348), placed in the workspace and named to the agent, never sent to the model.
 */
export type Upload =
  | { id: string; name: string; kind: 'image'; media_type: ImageMediaType; width: number; height: number; bytes: number }
  | { id: string; name: string; kind: 'file'; media_type: string; bytes: number };

export const RUN_STATUSES = ['running', 'done', 'failed', 'stopped', 'interrupted'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** 'triage': runs of the dispatcher's triage before #423 (history only: a Triage workflow's step runs as 'work'). */
export const RUN_KINDS = ['chat', 'work', 'triage'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export interface Run {
  id: string;
  cardId: string;
  agentId: string;
  kind: RunKind;
  status: RunStatus;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Why the loop guard or the safety ceiling stopped it (#239); absent when they didn't. */
  limit?: string;
}

/** The prompts that start an agent without a user message (author 'system'): the chat shows them as rows (#66). */
export const WORK_KICK = 'This card is ready and assigned to you. Do it.';
/** The kick of the dispatcher's triage before #423: old transcripts still show it. */
export const TRIAGE_KICK = 'New card in triage. Triage it.';
export const RESUME_KICK = 'The engine restarted during your work. Continue where you left off.';

/** A run that ended without finishing (failed, stopped, interrupted): a row in the chat. `next`: when the card's next run started. */
export interface EndedRun extends Run {
  next: string | null;
}
/** A rewind still in effect (messages hidden), shown where they were. */
export interface RewindEvent {
  id: string;
  /** The first hidden message: the row sits after the messages before it. */
  fromSeq: number;
  at: string;
  /** Messages hidden (tool results not counted). */
  hidden: number;
  /** null while the files are still being put back. */
  files: FileChange[] | null;
  filesError: string | null;
  /** What the rewound part did elsewhere: undone or kept (#138). */
  effects: SideEffect[];
  /** Undo would work now (the latest rewind, nothing written since; a running agent still refuses it). */
  undoable: boolean;
}
/** What a chat shows between its messages besides them (#66): ended runs, rewinds, where the context summary ends. */
export interface Timeline {
  runs: EndedRun[];
  rewinds: RewindEvent[];
  /** The model sees `text` instead of every message with seq ≤ uptoSeq. `byUser`: made by /compact (else automatic). */
  summary: { uptoSeq: number; text: string; byUser?: boolean } | null;
  /** /clear points in effect, oldest first. Absent from engines before #99. */
  clears?: ClearEvent[];
  /** Messages between agents this chat sent or received (#441), oldest first. Absent from engines before #441. */
  exchanges?: Exchange[];
}

/** Where a message between agents was written from or went to: a task (« #12 ») or a direct chat (« main chat »). */
export interface ExchangePlace {
  cardId: string;
  /** « #12 » or « main chat ». */
  label: string;
  /** The task's title; null for a chat. */
  title: string | null;
}
/**
 * A message between agents (#441), from its agent_messages row: agent_message (`kind` 'agent', its answer goes back to the
 * sender) or task_message ('task', one-way). The chat links the message, the sender's call and the answer by it.
 * States: 'waiting', 'answered', 'failed' (`error`), 'gone' (the receiver's chat was deleted) for 'agent';
 * 'unread', 'read' (the receiver's first reply that had it in view) for 'task'.
 */
export interface Exchange {
  id: number;
  kind: 'agent' | 'task';
  from: string;
  to: string;
  /** null: that chat was deleted. */
  fromPlace: ExchangePlace | null;
  toPlace: ExchangePlace | null;
  at: string;
  /** The sender's tool call (its line in the sender's chat); null when it can't be found (older rows). */
  toolUseId: string | null;
  /** The message's seq in the receiver's chat. */
  seq: number;
  state: 'waiting' | 'answered' | 'failed' | 'gone' | 'unread' | 'read';
  error: string | null;
  /** When it was answered, failed or read. */
  doneAt: string | null;
  /** The receiver's reply that went back as the answer (its seq in the receiver's chat). */
  answerSeq: number | null;
  /** The answer's note in the sender's chat (its seq there). */
  replySeq: number | null;
}

/**
 * A sub-agent chat's state (#542): 'working' (a run is on it), 'waiting' (owes a turn that hasn't started: queued behind
 * the project's limit, its workspace being made; `reason` says why), 'done' (its last turn ended with its result),
 * 'failed' (its last run failed, or its workspace could not be made), 'stopped' (stopped, by Master or with its parent).
 */
/** `waiting`: queued or making its workspace (not Master's turn); `asking`: it asked Master (ask_user) and waits for the answer. */
export type ChildChatState = 'working' | 'waiting' | 'asking' | 'done' | 'failed' | 'stopped';
/** A sub-agent chat's question to Master (#544, ask_user): open until Master's next message in the chat answers it. */
export interface ChildAsk {
  id: number;
  question: string;
  /** Recommended first. */
  options: string[];
  /** The artifact to look at, if any (null when it was deleted since). */
  artifact: { docId: string; title: string; kind: string; version: number } | null;
  at: string;
  /** What Master answered (the option tapped, or their words); null while open. */
  answer: string | null;
  answeredAt: string | null;
}

/**
 * Why Accept can't merge a sub-agent chat's PR yet (#544), or null when it can: open, read from GitHub, no conflict, CI
 * green and qa/validated passed on its head. The engine checks GitHub again before merging.
 */
export function acceptRefusal(pr: CardPr): string | null {
  if (pr.state === 'merged') return `PR #${pr.number} is merged`;
  if (pr.state === 'closed') return `PR #${pr.number} was closed without merging`;
  if (pr.error) return `Atlas can't read PR #${pr.number} from GitHub: ${pr.error}`;
  if (!pr.checkedAt || !pr.headSha) return `Atlas has not read PR #${pr.number} from GitHub yet`;
  if (pr.mergeable === false) return `PR #${pr.number} conflicts with ${pr.base ?? 'its base'}: the chat rebases it first`;
  if (pr.ci !== 'success') return pr.ci === 'failure' ? `CI failed on PR #${pr.number}${pr.ciFailed ? ` (${pr.ciFailed.name})` : ''}` : `CI has not passed on PR #${pr.number} yet`;
  if (pr.qa !== 'success') return pr.qa === 'failure' ? `QA failed PR #${pr.number}${pr.qaDescription ? `: ${pr.qaDescription}` : ''}` : `QA has not validated PR #${pr.number} yet`;
  return null;
}
/** A chat's child (GET /api/cards/:id/children), oldest first. */
export interface ChildChat {
  chatId: string;
  title: string;
  agentId: string;
  /** The model it runs with (null = the agent's). */
  modelId: string | null;
  /** 1: a child of a chat Master opened; 2: a grandchild (the limit). */
  depth: number;
  state: ChildChatState;
  /** Why it is waiting or failed; null otherwise. */
  reason: string | null;
  /** While working: the tool call running now, or the last one (« shell: npm test »); null before any. */
  step: string | null;
  /** Its own folder (a git worktree on `branch`, or a plain folder); null until made. */
  workspace: string | null;
  branch: string | null;
  createdAt: string;
  /** Its own children, if any. */
  children: number;
  /** Its latest question to Master (#544): open (state `asking`), or answered since. null: it never asked. */
  ask: ChildAsk | null;
  /** The pull requests it linked (pr_link, #544), read from GitHub like a task's: the proof on its result card. */
  prs: CardPr[];
  /** A review chat (#549): the number of the PR it reviews for its Review workflow; null for a sub-agent. */
  reviews?: number | null;
}
/** A /clear in effect (#99): the agent forgets every message with seq ≤ uptoSeq; the chat folds them behind the row. */
export interface ClearEvent {
  id: string;
  uptoSeq: number;
  at: string;
  /** Messages before it (tool results not counted). */
  hidden: number;
  /** Undo would work now: the latest clear, nothing written since. */
  undoable: boolean;
}

/** When one tool call of a run ran (the tool_calls table): the chat shows its duration, or a live timer. */
export interface ToolCallTiming {
  /** The tool_use block's id in the assistant message. */
  toolUseId: string;
  name: string;
  status: 'running' | 'done' | 'error';
  startedAt: string;
  endedAt: string | null;
  /** What a file tool did (tool_calls.detail), for the chat's detail views; never sent to the model. */
  detail?: ToolCallDetail;
  /** The last lines of a running foreground shell command: live events only, never stored. */
  tail?: string;
  /** Secret values replaced by [secret NAME] in this call's output (#206): the chat's « 1 secret hidden ». */
  secretsHidden?: number;
}

/**
 * edit: the 1-based line (in the edited file) where each replacement starts.
 * write: created a new file, or rewrote one; `before` = its previous text (null when too big to keep).
 */
export type ToolCallDetail = { kind: 'edit'; lines: number[] } | { kind: 'write'; created: boolean; before: string | null };

export interface Agent {
  id: string;
  rolePrompt: string;
  modelId: string;
  /** Default effort (#380), sent when the chat or task has effort on Auto; null = the model's default. */
  effort: Effort | null;
  workdir: string | null;
  enabled: boolean;
  /** Work runs this agent may have at once. */
  maxRuns: number;
  /**
   * Its main chat (v3) in the default project: the direct chat the sidebar and voice open; null until first opened.
   * One per project (#214): `Project.members[].mainChat`.
   */
  mainChat: string | null;
}
/** Starts a user message that came by voice (speech-to-text): the agent answers it in short spoken sentences. */
export const VOICE_MARK = '🎙 ';
export const UpdateAgent = z
  .object({
    rolePrompt: z.string().max(50_000),
    modelId: z.string(),
    effort: Effort.nullable(),
    workdir: z.string().nullable(),
    enabled: z.boolean(),
    maxRuns: z.number().int().min(1).max(10),
  })
  .partial();
export type UpdateAgent = z.infer<typeof UpdateAgent>;
export const CreateAgent = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/, 'lowercase letters, digits, - or _'),
  rolePrompt: z.string().max(50_000).default(''),
  modelId: z.string(),
  effort: Effort.nullable().default(null),
  workdir: z.string().nullable().default(null),
  maxRuns: z.number().int().min(1).max(10).default(1),
});
export type CreateAgent = z.input<typeof CreateAgent>;

export interface Settings {
  /** The human's name, as agents address them (asked on first launch; null until then). */
  userName: string | null;
  /** The human in their own words (age, job, background): agents adapt to it. Asked on first launch. */
  userAbout: string | null;
  /**
   * The model of the background memory review (after a task ends, every REVIEW_EVERY messages of a chat): null = automatic
   * (a Sonnet model if there is one, else the agent's own), 'off' = no review.
   */
  memoryReviewModel: string | null;
  /**
   * The app's default model (#560): what a chat runs on when it picked none and its project has no default model. null =
   * none set (such a chat's run stops with a clear error).
   */
  defaultModel: string | null;
  /** #338, Settings → Appearance: a desktop notification when an agent replies in a chat not on screen (default on). */
  notifyReplies: boolean;
  /** #338: unread chats + the Inbox count on the Dock icon and in the window title, « (3) Atlas » (default on). */
  countBadge: boolean;
}
/** Max length of Settings.userAbout. */
export const USER_ABOUT_MAX = 200;
/**
 * Atlas v2 (#560): the id a chat without a named agent runs as (its runs, messages, workspace). Not a row of agents and
 * never listed as one: each such chat is its own agent, its model picked in the chat and its first message its job.
 */
export const CHAT_AGENT = 'chat';
/** The hidden project of free chats (#560, decision 5a): no repo, no secrets, only the global memory. Never listed. */
export const FREE_PROJECT = 'free';
/** POST /api/chats: a new chat without a named agent, in a project (its id) or free (null). */
export const NewChat = z.object({ project: z.string().min(1).nullable().default(null) }).strict();
/** Author id of the human's messages (and actor of their changes). */
export const USER = 'user';
/** Settings → About & data. */
export interface About {
  version: string;
  /** Where the database, workspaces and logs live on the engine's machine. */
  dataDir: string;
  /** Server mode (login required) rather than the desktop app. */
  server: boolean;
  /** Voice mode is available (the desktop app on a Mac): shows Settings → Voice. */
  voice: boolean;
  /** The PATH agent commands get (#136); null while the login shell is still being read. */
  shellPath: ShellPathInfo | null;
  /** Who shows system notifications (#350) and why they can't be shown, if they failed. */
  notifier: NotifierStatus;
}
/**
 * System notifications (#350). 'osascript': the desktop app on a Mac posts them from its main process with osascript
 * (the app is unsigned, so Electron's own notifications never show; banners come under « Script Editor »). 'electron':
 * the desktop app elsewhere, Electron's Notification from the main process. 'page': no desktop app (server mode, dev),
 * the page's web Notification. `error`: the last attempt failed and why; null once one shows again.
 */
export interface NotifierStatus {
  by: 'osascript' | 'electron' | 'page';
  error: string | null;
}
/** The system notification's title for a new Inbox item (desktop main process and page alike). */
export function systemTitle(n: Pick<Notification, 'kind' | 'title'>): string {
  const lead: Record<string, string> = {
    'card.blocked': 'Needs you',
    'card.review': 'Ready for review',
    'card.done': 'Done',
    'run.failed': 'Failed',
    'schedule.ran': 'Schedule ran',
  };
  return lead[n.kind] ? `${lead[n.kind]} · ${n.title}` : n.title;
}
/** Where agent shells get their PATH from (#136). */
export interface ShellPathInfo {
  path: string;
  /** 'login': the user's login shell; 'engine': the engine's own environment (server mode, Windows, or a failure). */
  source: 'login' | 'engine';
  /** The login shell asked, if any. */
  shell: string | null;
  /** Why the login shell's PATH could not be read (then source is 'engine'). */
  error: string | null;
}
/**
 * The agent command sandbox (#298, GET /api/sandbox). `enabled`: always true in the app (#316); false only in test harnesses.
 * `ok` false with `enabled`: the startup probe failed and every agent command stops with « Sandbox unavailable: reason ».
 */
export interface SandboxStatus {
  enabled: boolean;
  kind: 'seatbelt' | 'bwrap' | null;
  ok: boolean;
  reason: string | null;
}
/** A published release newer than the running app (GET /api/update). */
export interface AppRelease {
  version: string;
  /** The release notes: its changelog entry (markdown). */
  notes: string;
  publishedAt: string;
}
export type UpdatePhase = 'idle' | 'downloading' | 'verifying' | 'installing' | 'failed';
/** App updates from GitHub releases (#123, docs/updater.md): Settings → About, the sidebar badge and its dialog. */
export interface UpdateStatus {
  current: string;
  /** Null when this app can install an update by itself (the packaged Mac app); else why not (dev, server, Windows). */
  cannotInstall: string | null;
  checking: boolean;
  checkedAt: string | null;
  /** The last check failed (no network, GitHub refused): shown as is. */
  checkError: string | null;
  /** Releases newer than the running version, newest first; empty = up to date. */
  releases: AppRelease[];
  phase: UpdatePhase;
  /** The version being (or last tried to be) installed. */
  target: string | null;
  received: number;
  total: number | null;
  /** Why the last install failed (phase 'failed'). */
  error: string | null;
  lastUpdate: { from: string; to: string; at: string } | null;
  /** Agents with a run going now: they are interrupted by the restart and resume after it. */
  working: { agent: string; card: number | null; title: string }[];
}
export const UpdateSettings = z
  .object({
    userName: z.string().trim().min(1, 'Enter your name').max(40),
    userAbout: z.string().trim().min(1, 'Say a few words about yourself').max(USER_ABOUT_MAX),
    memoryReviewModel: z.string().min(1).nullable(),
    defaultModel: z.string().min(1).nullable(),
    notifyReplies: z.boolean(),
    countBadge: z.boolean(),
  })
  .partial()
  .strict();

export interface Model {
  id: string;
  /** 'chatgpt': OpenAI models on the user's ChatGPT plan (Sign in with ChatGPT, design §5); name is the model slug. */
  /** 'anthropic': the Anthropic API with a key (design §5). */
  /** 'claude_plan': Claude models billed to the signed-in Claude subscription via OAuth. */
  provider: 'anthropic' | 'openai_compat' | 'chatgpt' | 'claude_plan';
  name: string;
  baseUrl: string | null;
  /** Name of the env var holding the key; never the key itself (CLAUDE.md rule 5). */
  credentialEnv: string | null;
  /** Whether that env var is set in the engine (the value never leaves the engine). */
  credentialPresent: boolean;
  maxTokens: number;
  /** Context window in tokens; the view sent to the model is compacted past 70 % of it (design §8). */
  contextWindow: number;
  /** Last successful test call, and the error of the last failed call or test (cleared by a success). */
  verifiedAt: string | null;
  lastError: string | null;
}

/**
 * Memory v2 (design §8), per project since #215. Three levels: `global` (the user's own rules and preferences, who the
 * user is: every project, projectId null), `shared` (every member of one project) and `agent:<id>` (that agent in one
 * project). A run sees global + its project's shared + its own in that project, nothing of another project. Rules,
 * preferences and pinned rows are always in the system prompt (MEMORY_BUDGET chars per run, of which global takes at
 * most MEMORY_BUDGET_GLOBAL, enforced on write); facts and task notes (kind `project`) come back by recall.
 */
export const MEMORY_TEXT_MAX = 500;
/** Always-on chars a run sees: global + its project + its own there. */
export const MEMORY_BUDGET = 3000;
/**
 * The global part of MEMORY_BUDGET: every project keeps at least MEMORY_BUDGET - MEMORY_BUDGET_GLOBAL for itself. 2000:
 * the user's general rules on 18 Nov 2026 (the 8 shared always-on rows atlas moves to global) take 1936.
 */
export const MEMORY_BUDGET_GLOBAL = 2000;
export const MEMORY_RECALL = 8;
/** The background memory review reads a chat again after this many new messages (v3). */
export const MEMORY_REVIEW_EVERY = 20;
/** `project` = task notes (about one task, stale when it ends): the stored value predates projects (#215). */
export const MemoryKind = z.enum(['rule', 'preference', 'fact', 'project']);
export type MemoryKind = z.infer<typeof MemoryKind>;
export const MemoryStatus = z.enum(['active', 'stale', 'archived']);
export type MemoryStatus = z.infer<typeof MemoryStatus>;
export const MemoryScope = z.string().regex(/^(global|shared|agent:[a-z][a-z0-9_-]*)$/, 'global, shared or agent:<id>');
export const GLOBAL_SCOPE = 'global';
export interface Memory {
  id: number;
  kind: MemoryKind;
  scope: string;
  /** The project of a `shared` or `agent:<id>` memory; null for `global`. */
  projectId: string | null;
  text: string;
  /** Where it was learned: a message of a conversation (null when the user wrote it or it came from the v1 migration). */
  sourceConversationId: string | null;
  sourceSeq: number | null;
  /** That conversation's card (to open it), when it still exists. */
  sourceCardId: string | null;
  /** Task notes: the card they belong to; they go `stale` when that card is done or closed. */
  cardId: string | null;
  status: MemoryStatus;
  pinned: boolean;
  createdAt: string;
  confirmedAt: string;
  updatedAt: string;
  updatedBy: string;
}
/** `projectId`: a project memory's project (omitted = the default project); none for a global one. */
export const CreateMemory = z
  .object({
    kind: MemoryKind,
    scope: MemoryScope,
    text: z.string().trim().min(1).max(MEMORY_TEXT_MAX),
    pinned: z.boolean().default(false),
    cardId: z.string().nullable().default(null),
    projectId: z.string().min(1).nullable().optional(),
  })
  .strict();
export type CreateMemory = z.input<typeof CreateMemory>;
/**
 * Edit, pin, archive (status archived), restore (status active) or move: scope `global` drops the project; `shared` or
 * `agent:<id>` from global takes `projectId` (omitted = the default project); `projectId` alone moves it to that project.
 */
export const UpdateMemory = z
  .object({ text: z.string().trim().min(1).max(MEMORY_TEXT_MAX), kind: MemoryKind, scope: MemoryScope, projectId: z.string().min(1), pinned: z.boolean(), status: MemoryStatus })
  .partial()
  .strict();
export type UpdateMemory = z.infer<typeof UpdateMemory>;
/** `project`: one project's memories (global ones are scope `global`). */
export const MemoryQuery = z
  .object({ scope: MemoryScope, project: z.string().min(1), kind: MemoryKind, status: MemoryStatus, q: z.string().trim().min(1) })
  .partial();
export type MemoryQuery = z.infer<typeof MemoryQuery>;
/** An agent's always-on memory in one project: the run's total and its global part, against their budgets. */
export interface MemoryBudget {
  used: number;
  limit: number;
  global: number;
  globalLimit: number;
  projectId: string;
}
/** One change to a memory, for the daily digest and its undo. `before`: the row before the change (null for an add). */
export interface MemoryChange {
  id: number;
  memoryId: number;
  at: string;
  by: string;
  action: 'add' | 'update' | 'confirm' | 'forget' | 'restore' | 'pin' | 'unpin' | 'stale' | 'undo';
  before: { text: string; kind: MemoryKind; scope: string | null; projectId: string | null; status: MemoryStatus; pinned: boolean } | null;
  /** Undone by a later change (its id). */
  undoneBy: number | null;
}

/**
 * Weekly memory cleanup (#83): an agent proposes, the user approves or rejects each line in the Inbox. merge: the first
 * memory gets `text` (and kind/scope if given), the others are archived. update: one memory gets text/kind/scope.
 * archive: every memory listed is archived.
 */
export const ProposalAction = z.enum(['merge', 'update', 'archive']);
export type ProposalAction = z.infer<typeof ProposalAction>;
export type ProposalStatus = 'pending' | 'approved' | 'rejected';
export interface MemoryProposal {
  id: number;
  /** The cleanup card that made it. */
  cardId: string;
  action: ProposalAction;
  memoryIds: number[];
  text: string | null;
  kind: MemoryKind | null;
  scope: string | null;
  reason: string;
  status: ProposalStatus;
  createdBy: string;
  createdAt: string;
  decidedAt: string | null;
  /** The memories it is about, as they are now. */
  memories: Memory[];
}

export const ModelProvider = z.enum(['anthropic', 'openai_compat', 'chatgpt', 'claude_plan']);
export const CreateModel = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/, 'lowercase letters, digits, - or _'),
  provider: ModelProvider,
  name: z.string().min(1),
  baseUrl: z.string().url().nullable().default(null),
  credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).nullable().default(null),
  maxTokens: z.number().int().positive().default(16000),
  /** Omitted: 200k for Anthropic, 32k for local servers (a model test then detects the real value). */
  contextWindow: z.number().int().min(2048).optional(),
});
export type CreateModel = z.input<typeof CreateModel>;
export const DEFAULT_CONTEXT_WINDOW = { anthropic: 200_000, openai_compat: 32_768, chatgpt: 200_000, claude_plan: 200_000 } as const;
/** Edits: only the fields sent change (no defaults, unlike CreateModel). */
export const UpdateModel = z
  .object({
    provider: ModelProvider,
    name: z.string().min(1),
    baseUrl: z.string().url().nullable(),
    credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).nullable(),
    maxTokens: z.number().int().positive(),
    contextWindow: z.number().int().min(2048),
  })
  .partial();
export type UpdateModel = z.input<typeof UpdateModel>;

export interface ModelTest {
  ok: boolean;
  error: string | null;
  ms: number;
  /** Context window the server reported (Ollama, llama.cpp), now stored on the model; null if it reports none. */
  detectedContextWindow: number | null;
}

export const SCHEDULE_KINDS = ['cron', 'at'] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

/** True for an IANA time zone the runtime knows (Europe/Paris, UTC…). Same check in the UI and the engine. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false; // RangeError is the answer to the question, not a failure
  }
}

/* ── Workflows (#170, design §9): a trigger wired to agent steps, approvals and conditions. They replaced schedules. ── */

export const WORKFLOW_NODE_KINDS = ['trigger', 'agent', 'approval', 'condition', 'action', 'wait'] as const;
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];
/**
 * The named exits each kind of node can have: one edge per exit at most. An action's exits depend on what it does
 * (`workflowExits` gives a node's own): done; merged / refused (validate + merge).
 */
export const WORKFLOW_EXITS = {
  trigger: ['start'],
  agent: ['done', 'failed', 'not done', 'approved', 'changes asked'],
  approval: ['approved', 'rejected'],
  condition: ['yes', 'no'],
  action: ['done', 'merged', 'refused', 'exit 0', 'other exit'],
  wait: ['event', 'timed out'],
} as const satisfies Record<WorkflowNodeKind, readonly string[]>;
/** Exits that end a run as Failed when nothing is wired to them; every other unwired exit ends it Done. */
export const WORKFLOW_FAILING_EXITS = ['failed', 'rejected', 'refused', 'timed out', 'not done', 'changes asked', 'other exit'] as const;
/**
 * The exit « Follow the negative exit » takes when a step couldn't run (#261): the outcome that sends the work back.
 * None: the step has no negative outcome (Retry now or Stop run).
 */
export function negativeExit(n: { kind: WorkflowNodeKind; config: unknown }): string | null {
  if (n.kind === 'agent') {
    const c = n.config as { inThread?: boolean; verdict?: boolean };
    return c.inThread ? (c.verdict ? 'changes asked' : 'not done') : 'failed';
  }
  if (n.kind === 'approval') return 'rejected';
  if (n.kind === 'condition') return 'no';
  if (n.kind === 'wait') return 'timed out';
  if (n.kind === 'action') {
    const d = (n.config as { do?: string }).do;
    return d === 'mergePr' ? 'refused' : d === 'command' ? 'other exit' : null;
  }
  return null;
}

/** At set times (a cron in a time zone, or once at an instant: what schedules had) or only by hand (Run now). */
export const TimeTrigger = z.object({
  kind: z.literal('time'),
  repeat: z.enum(SCHEDULE_KINDS),
  /** 5-field cron (or 6 with seconds), evaluated in `timezone`. */
  cron: z.string().trim().min(1).nullable().default(null),
  /** Once, at this instant (ISO 8601 with offset). */
  at: z.iso.datetime({ offset: true }).nullable().default(null),
  timezone: z.string().refine(isTimeZone, 'unknown time zone (use an IANA name like Europe/Paris)'),
});
/** Task events a workflow can start on (#258), written with the change that caused them. */
export const TASK_EVENTS = ['created', 'status_changed', 'assignee_changed', 'review_requested', 'blocked', 'done'] as const;
export type TaskEvent = (typeof TASK_EVENTS)[number];
/** Pull request events (#258), seen when Atlas reads a linked PR from GitHub (opened = linked to a task). */
export const PR_EVENTS = ['opened', 'pushed', 'ci_finished', 'conflict', 'validated', 'merged', 'closed'] as const;
export type PrEvent = (typeof PR_EVENTS)[number];
/** Runs on the same task or PR per hour before the workflow turns itself off (the loop guard, #258). */
export const LOOP_GUARD_DEFAULT = 5;
const eventTriggerBase = {
  /** Only when the task (after the event) is in one of these statuses; status_changed: the new status. Empty = any. */
  status: z.array(CardStatus).max(CARD_STATUSES.length).default([]),
  /** Only when the task is assigned to one of these agents. Empty = anyone, or nobody. */
  assignee: z.array(z.string().min(1)).max(50).default([]),
  /** The loop guard: runs on the same task or PR in one hour; one more turns the workflow off. */
  maxRunsPerHour: z.number().int().min(1).max(100).default(LOOP_GUARD_DEFAULT),
};
/** On a task event. A workflow with a project only sees its project's tasks; a global one sees every project's. */
export const TaskTrigger = z.object({
  kind: z.literal('task'),
  event: z.enum(TASK_EVENTS),
  /** status_changed only: the status it left. Empty = any. */
  from: z.array(CardStatus).max(CARD_STATUSES.length).default([]),
  ...eventTriggerBase,
});
/** On a pull request event of a task's linked PR. status / assignee filter the PR's task. */
export const PrTrigger = z.object({
  kind: z.literal('pr'),
  event: z.enum(PR_EVENTS),
  /** owner/name; empty = any repo. */
  repo: z.string().trim().max(200).default(''),
  /** The PR's base branch; empty = any. */
  base: z.string().trim().max(200).default(''),
  /** ci_finished and validated only: the result. Empty = either. */
  result: z.enum(['', 'success', 'failure']).default(''),
  ...eventTriggerBase,
});
/** Exact tests on a field (#261), nothing judged by a model. gt / lt compare numbers (a value that isn't one: false). */
export const FIELD_TEST_OPS = ['is', 'isNot', 'contains', 'notContains', 'isEmpty', 'isNotEmpty', 'gt', 'lt'] as const;
export type FieldTestOp = (typeof FIELD_TEST_OPS)[number];
export const FieldTest = z.object({
  /** A run field: task.status, pr.ci, payload.after, event.result, steps.<node>.exit… (GET /api/workflows/:id/fields). */
  field: z.string().trim().min(1).max(200),
  op: z.enum(FIELD_TEST_OPS),
  /** Compared as text, case-sensitive (is, isNot, contains) or as a number (gt, lt); unused by isEmpty / isNotEmpty. */
  value: z.string().max(1_000).default(''),
});
export type FieldTest = z.infer<typeof FieldTest>;
/** The largest webhook body Atlas reads (#260): a bigger one is refused with 413 and nothing of it is kept. */
export const WEBHOOK_MAX_BYTES = 64 * 1024;
/**
 * On a call of its secret URL (#260): POST /hook/<token> with a JSON object; the body is the run's payload.* fields.
 * filters: exact tests on payload fields, all must pass (else the call is « skipped by a filter »). The token is not
 * in the config (GET /api/workflows/:id/hook, Master only).
 */
export const WebhookTrigger = z.object({
  kind: z.literal('webhook'),
  filters: z
    .array(FieldTest.refine((t) => /^payload(\.[^.\s]+)+$/.test(t.field), 'a webhook filter tests a payload field, like payload.ref'))
    .max(20)
    .default([]),
  /** The loop guard: runs in one hour; one more turns the workflow off. */
  maxRunsPerHour: z.number().int().min(1).max(100).default(LOOP_GUARD_DEFAULT),
});
export const TriggerConfig = z.discriminatedUnion('kind', [TimeTrigger, z.object({ kind: z.literal('manual') }), TaskTrigger, PrTrigger, WebhookTrigger]);
export type TriggerConfig = z.infer<typeof TriggerConfig>;
/**
 * An agent gets the prompt as a task: a new task each run, or one task reopened each run that keeps the history; or
 * (#273) in the thread of the run's task (exits done / not done; with « Verdict on the PR », #334: approved / changes
 * asked from its agent's pr_validate verdict).
 */
export const AgentStepConfig = z.object({
  title: z.string().trim().max(200).default(''),
  /** null: not chosen yet (a run reaching it couldn't run and says so). */
  agentId: z.string().min(1).nullable().default(null),
  /** Fields: {{task.title}}, {{pr.url}}, {{steps.<id>.summary}}… (GET /api/workflows/:id/fields); an unknown one fails the step. */
  prompt: z.string().max(20_000).default(''),
  newTaskEachRun: z.boolean().default(false),
  /** Works in the thread of the run's task (#273): its history and PRs stay, the assignee stays; no task of its own. */
  inThread: z.boolean().optional(),
  /**
   * inThread only (#334): « Verdict on the PR ». While the step runs its agent is the task's reviewer (pr_validate is
   * offered to it) and the exits are approved / changes asked. Generic: any agent, any workflow.
   */
  verdict: z.boolean().optional(),
  /**
   * A model step (#561, Atlas v2): present (even null) = the step runs a chat without a named agent on this model, in the
   * workflow's project; null = not picked yet (the workflow can't be turned on, a run reaching it couldn't run).
   * Absent = an older step that names an agent (`agentId`), kept until task 4. Its chat: newTaskEachRun → a new chat
   * each run; else one chat that keeps its history; inThread → the run's own chat: when it is a chat, newTaskEachRun
   * → « In a new chat under the one that asked » (a PR's review: « Review · PR N »), else « In the asking chat ».
   */
  modelId: z.string().min(1).nullable().optional(),
  /** A model step's effort; null or absent = the model's default. */
  effort: Effort.nullable().optional(),
});
/** A model step (#561): it picks a model (modelId present), not an agent. */
export const isModelStep = (c: { modelId?: string | null }): boolean => c.modelId !== undefined;
/** How a model step's chat lives (#561): the three choices of its panel, stored as newTaskEachRun / inThread. */
export type StepChatMode = 'new' | 'keep' | 'thread';
export const chatModeOf = (c: { newTaskEachRun?: boolean; inThread?: boolean }): StepChatMode => (c.inThread ? 'thread' : c.newTaskEachRun ? 'new' : 'keep');
/** A task blocked on Master in the Inbox, with Approve / Reject. */
export const ApprovalConfig = z.object({ title: z.string().trim().max(200).default(''), question: z.string().max(5_000).default('') });
/**
 * Nothing judged by a model. ranFewer: « step `node` ran fewer than N times » (a loop guard); summaryContains: the
 * previous summary; fields (#261): tests on the run's fields, all or any of them true → yes.
 */
export const ConditionConfig = z.discriminatedUnion('test', [
  z.object({ test: z.literal('ranFewer'), title: z.string().trim().max(200).default(''), node: z.string().min(1), times: z.number().int().min(1).max(100) }),
  z.object({ test: z.literal('summaryContains'), title: z.string().trim().max(200).default(''), text: z.string().min(1).max(500) }),
  z.object({ test: z.literal('fields'), title: z.string().trim().max(200).default(''), match: z.enum(['all', 'any']).default('all'), tests: z.array(FieldTest).min(1).max(20) }),
]);
export type ConditionConfig = z.infer<typeof ConditionConfig>;
/** Statuses an action may set (running is the dispatcher's, review comes with a PR, blocked needs a question). */
export const ACTION_STATUSES = ['triage', 'todo', 'ready', 'done', 'closed'] as const;
/**
 * Action (#261): Atlas does it, no model. setStatus / setAssignee (with an optional note in the task's thread) and
 * notify: exit done; mergePr: validate + merge the run's PR with the project's gate (pr_validate's), exits merged /
 * refused. Texts take {{field}}. « Run a command » comes in #273.
 */
export const ActionConfig = z.discriminatedUnion('do', [
  z.object({ do: z.literal('setStatus'), title: z.string().trim().max(200).default(''), status: z.enum(ACTION_STATUSES), note: z.string().max(5_000).default('') }),
  z.object({ do: z.literal('setAssignee'), title: z.string().trim().max(200).default(''), assignee: z.string().min(1).nullable(), note: z.string().max(5_000).default('') }),
  /**
   * `when` (#549): « by itself » merges right after the review's ok; « accept » waits for Master's Accept (Inbox → Needs
   * you, the PR with its proof), then merges at the head Master saw; « Send back… » takes « refused » with Master's words.
   */
  /** null (#561): not picked yet (a new project's Review): the workflow can't be turned on, a run reaching it couldn't run. */
  z.object({ do: z.literal('mergePr'), title: z.string().trim().max(200).default(''), when: z.enum(['self', 'accept']).nullable().default('self') }),
  z.object({ do: z.literal('notify'), title: z.string().trim().max(200).default(''), text: z.string().trim().min(1).max(5_000) }),
  /**
   * Run a command (#273, design §10b): `bash -c command` in a clean checkout of the project repo's default branch, with
   * only the listed secrets and every run field as an env var (PAYLOAD_*, TASK_*, PR_*, STEPS_*…), never in the text.
   * Needs Master's approval of exactly this command, secrets and limit. Exits exit 0 / other exit.
   */
  z.object({
    do: z.literal('command'),
    title: z.string().trim().max(200).default(''),
    command: z.string().trim().min(1).max(10_000),
    secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'a secret name (A-Z, 0-9, _)')).max(20).default([]),
    limitMin: z.number().int().min(1).max(120),
  }),
]);
export type ActionConfig = z.infer<typeof ActionConfig>;
/**
 * What a Wait step waits for (#261), read from the stored task and its PR (what Atlas last read from GitHub):
 * ciFinished (CI success or failure on the head), ciGreen, conflict, merged (the PR), unblocked (the task leaves
 * Blocked), status (the task is in `status`), reply (#423: you wrote in the run's task since the step started).
 * Already true when the step starts: it goes on at once.
 */
export const WAIT_FOR = ['ciFinished', 'ciGreen', 'conflict', 'merged', 'unblocked', 'status', 'reply'] as const;
export type WaitFor = (typeof WAIT_FOR)[number];
export const WaitConfig = z
  .object({
    title: z.string().trim().max(200).default(''),
    for: z.enum(WAIT_FOR),
    /** for: status only. */
    status: CardStatus.nullable().default(null),
    /** The time limit, in minutes (at most 30 days): then the « timed out » exit. */
    limitMin: z.number().int().min(1).max(43_200),
  })
  .refine((c) => c.for !== 'status' || c.status, { message: 'waiting for a status: say which one', path: ['status'] });
export type WaitConfig = z.infer<typeof WaitConfig>;
const nodeBase = { id: z.string().trim().min(1).max(40), x: z.number().finite(), y: z.number().finite() };
export const WorkflowNode = z.discriminatedUnion('kind', [
  z.object({ ...nodeBase, kind: z.literal('trigger'), config: TriggerConfig }),
  z.object({ ...nodeBase, kind: z.literal('agent'), config: AgentStepConfig }),
  z.object({ ...nodeBase, kind: z.literal('approval'), config: ApprovalConfig }),
  z.object({ ...nodeBase, kind: z.literal('condition'), config: ConditionConfig }),
  z.object({ ...nodeBase, kind: z.literal('action'), config: ActionConfig }),
  z.object({ ...nodeBase, kind: z.literal('wait'), config: WaitConfig }),
]);
export type WorkflowNode = z.infer<typeof WorkflowNode>;
export type WorkflowNodeInput = z.input<typeof WorkflowNode>;
/** The exits of this node (an action's depend on what it does). */
export function workflowExits(n: WorkflowNode | { kind: WorkflowNodeKind; config: unknown }): readonly string[] {
  if (n.kind === 'action') {
    const d = (n.config as { do?: string }).do;
    return d === 'mergePr' ? ['merged', 'refused'] : d === 'command' ? ['exit 0', 'other exit'] : ['done'];
  }
  if (n.kind === 'agent') {
    const c = n.config as { inThread?: boolean; verdict?: boolean };
    return c.inThread ? (c.verdict ? ['approved', 'changes asked'] : ['done', 'not done']) : ['done', 'failed'];
  }
  return WORKFLOW_EXITS[n.kind];
}
export const WorkflowEdge = z.object({ from: z.string().min(1), exit: z.string().min(1), to: z.string().min(1) });
export type WorkflowEdge = z.infer<typeof WorkflowEdge>;
export const WorkflowGraph = z.object({ nodes: z.array(WorkflowNode).max(100), edges: z.array(WorkflowEdge).max(300) });
export type WorkflowGraph = z.infer<typeof WorkflowGraph>;

export const WORKFLOW_RUN_STATES = ['running', 'waiting', 'done', 'failed', 'stopped', 'skipped'] as const;
/** waiting: the current step waits for Master (an approval, or an agent's task blocked on you or in review). */
export type WorkflowRunState = (typeof WORKFLOW_RUN_STATES)[number];
export type WorkflowStepState = 'running' | 'waiting' | 'done' | 'failed' | 'stopped';

export interface WorkflowRunStep {
  id: number;
  nodeId: string;
  kind: WorkflowNodeKind;
  /** 1 the first time this node runs in the run, 2 the second (a loop)… */
  round: number;
  state: WorkflowStepState;
  /** The exit taken, once finished. */
  exit: string | null;
  cardId: string | null;
  summary: string | null;
  startedAt: string;
  endedAt: string | null;
  /** A Wait step: when it times out. */
  deadlineAt: string | null;
  /**
   * The step couldn't run (#261): no answer (gh logged out, agent missing…), not an outcome. The run waits on it;
   * Atlas retries every minute and tells Master after 15 min. In the run: Retry now, or Follow `negativeExit`.
   */
  /** autoRetry false (#273): a command cut off by a stop, or a review without verdict: only Retry now or Follow move it on. */
  couldntRun: { reason: string; since: string; nextTryAt: string; tries: number; notified: boolean; negativeExit: string | null; autoRetry: boolean } | null;
  /**
   * What a waiting step waits for (#549): 'accept', a merge waiting for Master's Accept; 'you', any other step only
   * Master moves on (an approval, a task blocked on Master); else what Atlas waits for in words, a Wait step's title
   * (« CI finished on the PR »). null while not waiting.
   */
  waitsFor?: string | null;
}
export interface WorkflowRun {
  id: string;
  workflowId: string;
  /** Run 1, 2, 3… within its workflow. */
  number: number;
  state: WorkflowRunState;
  trigger: WorkflowRunTrigger;
  /** What the run is about (#258): the task or PR of its event, or the one chosen for a manual run. */
  subject: WorkflowRunSubject | null;
  /** The event that started it (task and pr runs), e.g. status_changed. */
  event: string | null;
  /** Why it ended (failed, stopped, skipped) or how (the exit that ended it). */
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  /** In GET /api/workflow-runs/:id, the workflow.run event and a workflow's lastRun. */
  steps?: WorkflowRunStep[];
  /** A waiting run's open step: what it waits for (#549, WorkflowRunStep.waitsFor); in the runs list too. */
  waitsFor?: string | null;
  /**
   * The chat the run worked in (#561, decision 1a): its latest model step's chat (a run chat, a review chat), else the
   * chat it is about. Run rows link to it, not to #N. null: none (a task, or no chat yet).
   */
  chat?: { id: string; title: string } | null;
}

export type WorkflowRunTrigger = 'time' | 'manual' | 'task' | 'pr' | 'webhook';
export interface WorkflowRunSubject {
  /** The task (a PR's: the task it is linked to). */
  cardId: string;
  /** A PR run: its url. */
  prUrl: string | null;
}
/** GET /api/workflow-runs/:id/context: what the run knows, as the fields a step can use ({{task.title}}…). */
export interface WorkflowRunContext {
  runId: string;
  /** Field → value, as stored when the run started, plus the exit, summary and task of the steps that ended. */
  fields: Record<string, string>;
}
/** POST /api/workflows/:id/try-condition (#261): a condition's tests on a past run's fields, before saving. */
export const TryCondition = z.object({ run: z.string().min(1), config: ConditionConfig });
export type TryCondition = z.input<typeof TryCondition>;
export interface ConditionTryResult {
  runId: string;
  runNumber: number;
  exit: 'yes' | 'no';
  /** Each test with the value it read (null: the run has no such field). */
  tests: { field: string; op: FieldTestOp; value: string; actual: string | null; pass: boolean }[];
  summary: string;
}
/** GET /api/workflows/:id/fields?node=…: the fields a step can use, with the value from the last run when known. */
export interface WorkflowField {
  field: string;
  label: string;
  /** Not every run has it (a manual run without a task, a step that may not have run yet). */
  optional: boolean;
  /** From the latest run that knew it, or null. */
  example: string | null;
}
/** GET /api/cards/:id/workflows: a workflow acting on a task now (its subject, or one of its steps' task). */
export interface TaskWorkflow {
  workflowId: string;
  workflowName: string;
  runId: string;
  runNumber: number;
  state: WorkflowRunState;
  /** The step it is at, or null. */
  /** couldntRun: why the step couldn't run (#262), null when it runs: the task points to the run, where Retry now lives. */
  step: { nodeId: string; title: string; state: WorkflowStepState; cardId: string | null; couldntRun: string | null; waitsFor?: string | null } | null;
}
/** POST /api/workflows/:id/run: a manual run, optionally on a task (#12 or id) or a linked PR (its url). */
export const RunWorkflow = z.object({ task: z.string().trim().min(1).optional(), pr: z.string().trim().min(1).optional() }).refine((x) => !(x.task && x.pr), 'give a task or a PR, not both');
export type RunWorkflow = z.input<typeof RunWorkflow>;

export interface Workflow extends WorkflowGraph {
  id: string;
  name: string;
  /** Off: the trigger doesn't fire; Run now still works. */
  enabled: boolean;
  /**
   * 'schedules': migrated from a schedule (#170); 'review': its project's default Review workflow (#263); 'triage':
   * its project's default Triage workflow (#423).
   */
  origin: 'schedules' | 'review' | 'triage' | null;
  /** Bumped by every graph save: a save from an older revision is refused. */
  revision: number;
  nextRunAt: string | null;
  lastFiredAt: string | null;
  /** Why the trigger last failed to start a run, or why the loop guard turned it off (#258); cleared by the next start. */
  lastError: string | null;
  /**
   * #561 (decision 3a): why it can't be turned on yet: a model step with no model, a merge step with no « how »
   * (« Off until you pick the model of « Review the PR » and how « Merge the PR » merges. »). null = set up.
   */
  setup: string | null;
  /** The latest run that ran (a skipped one only when none did), with its steps, for lists. */
  lastRun: WorkflowRun | null;
  /** The states of the last 10 runs that ran (skipped ones left out), oldest first: the list's run strip (#234). */
  recentRuns: WorkflowRunState[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Its project (#213); null = global. */
  projectId: string | null;
  /** Its « Run a command » steps (#273), each with what Master approves: exactly this command, secrets and limit. */
  commandSteps: WorkflowCommandStep[];
  /** A command step is not approved since its last edit by an agent: no run starts until Master approves. */
  needsApproval: boolean;
}

/** A command step as the approval banner shows it (#273). checkout: always the repo's default branch. */
export interface WorkflowCommandStep {
  nodeId: string;
  title: string;
  command: string;
  /** owner/name, cloned clean and checked out on its default branch for each run. */
  checkout: { repo: string | null; ref: 'default branch' };
  secrets: string[];
  limitMin: number;
  approved: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
}
/** POST /api/workflows/:id/approve: approves every command step of that revision (a stale one: 409). */
export const ApproveWorkflow = z.object({ revision: z.number().int().min(1) });
export type ApproveWorkflow = z.input<typeof ApproveWorkflow>;
/** A call of a webhook trigger's URL (#260), as the trigger panel shows it. */
export interface WebhookCall {
  at: string;
  /** ran: a run started (or was skipped: a run was still going); skipped: a filter did not pass; refused: not run. */
  result: 'ran' | 'skipped' | 'refused';
  /** What happened, in a sentence: « run 3 started », « payload.ref is refs/heads/x », « the workflow is off »… */
  reason: string;
  runId: string | null;
  /** The JSON body (cut), null when it was refused unread (too large, not JSON). */
  body: string | null;
}
/**
 * GET /api/workflows/:id/hook (#260): the webhook trigger's secret URL and its last call. Master only: never in a
 * workflow list, an event, an agent tool or a log.
 */
export interface WebhookInfo {
  /** /hook/<token>; null when the secret store is locked (server mode: unlock it in Settings → Secrets). */
  path: string | null;
  /** Server mode (a login): the URL is this page's origin + path. Desktop: the engine's local address. */
  server: boolean;
  /** Desktop: http://127.0.0.1:<port> now; null in server mode. */
  localUrl: string | null;
  /** Desktop: the port of the URL you last saw or copied when it is not today's (callers of the old URL get no answer). */
  movedFrom: number | null;
  port: number | null;
  createdAt: string;
  lastCall: WebhookCall | null;
}

/** POST /api/workflows/preview: the next firings of a draft time trigger (time zone: the engine's if not given). */
export const TriggerPreview = z.object({
  repeat: z.enum(SCHEDULE_KINDS),
  cron: z.string().trim().min(1).nullable().default(null),
  at: z.iso.datetime({ offset: true }).nullable().default(null),
  timezone: z.string().optional(),
});
export type TriggerPreview = z.input<typeof TriggerPreview>;

export const CreateWorkflow = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  nodes: WorkflowGraph.shape.nodes,
  edges: WorkflowGraph.shape.edges,
  /** Its project (#213); null = global (its tasks go to the default project); omitted = the default project. */
  projectId: z.string().min(1).nullable().optional(),
});
export type CreateWorkflow = z.input<typeof CreateWorkflow>;
/** PUT /api/workflows/:id/graph: `revision` is the one the editor loaded. */
export const SaveWorkflowGraph = WorkflowGraph.extend({ revision: z.number().int() });
export type SaveWorkflowGraph = z.input<typeof SaveWorkflowGraph>;
export const UpdateWorkflow = z.object({ name: z.string().trim().min(1).max(200), enabled: z.boolean() }).partial();
export type UpdateWorkflow = z.input<typeof UpdateWorkflow>;

/** WebSocket events, engine → UI. */
/**
 * What a window tells the engine over its WebSocket (#338): the chat it has on screen while focused (null: none, or
 * Atlas in the background). That chat is read, and a reply in it never turns it unread.
 */
export const ClientEvent = z.object({ type: z.literal('viewing'), chatId: z.string().nullable() });
export type ClientEvent = z.infer<typeof ClientEvent>;

export type ServerEvent =
  | { type: 'card.updated'; card: Card }
  | { type: 'card.deleted'; id: string }
  | { type: 'message.appended'; message: Message }
  /** Messages were hidden by a rewind or brought back by its undo: reload the conversation. */
  | { type: 'conversation.rewound'; cardId: string; conversationId: string }
  /** A message between agents was sent, answered or read (#441): these chats reload their exchanges. */
  | { type: 'exchange.updated'; cardIds: string[] }
  | { type: 'run.updated'; run: Run }
  /**
   * The chat tree (#542): a child chat started (`spawned`), a child's message_parent note landed in its parent (`message`),
   * a child's turn ended and its result (or failure) landed in its parent (`finished`). GET /api/cards/:parent/children for the states.
   */
  | { type: 'chat.tree'; kind: 'spawned' | 'message' | 'finished' | 'asked'; parentId: string; chatId: string; state: ChildChatState }
  | { type: 'run.delta'; runId: string; conversationId: string; text: string }
  /** Thinking text as the model streams it (#80): shown live above the reply, not spoken. */
  | { type: 'run.thinking'; runId: string; conversationId: string; text: string }
  /** A tool call started or ended. */
  | { type: 'toolcall.updated'; cardId: string; call: ToolCallTiming }
  | { type: 'document.updated'; doc: Doc }
  /** An artifact was deleted for good (#242): its versions and panel tabs are gone (open panels get panel.updated). */
  | { type: 'document.deleted'; id: string }
  /** Library folders were created, renamed or deleted (a delete also sends its artifacts as document.updated). */
  | { type: 'folders.updated'; folders: Folder[] }
  | { type: 'memory.updated'; memory: Memory }
  | { type: 'memory.proposal'; proposal: MemoryProposal }
  | { type: 'panel.updated'; chatId: string; tabs: PanelTab[] }
  | { type: 'workflow.updated'; workflow: Workflow }
  | { type: 'workflow.deleted'; id: string }
  /** A run started, moved to another step or ended (with its steps). */
  | { type: 'workflow.run'; run: WorkflowRun }
  | { type: 'local.updated'; status: LocalStatus }
  | { type: 'local.pull'; pull: LocalPull }
  | { type: 'chatgpt.updated'; status: ChatGptStatus }
  | { type: 'claude.updated'; status: ClaudePlanStatus }
  | { type: 'usage.recorded'; conversationId: string | null; cardId: string | null }
  | { type: 'notification.created'; notification: Notification }
  /** Notifications were read or archived: reload the Inbox. */
  | { type: 'inbox.changed' }
  /**
   * An agent's final reply made a chat unread (#338): the UI's desktop notification (title « agent · project », the
   * first lines as its body). Not sent when a window had the chat on screen and focused (then it is read at once).
   */
  | { type: 'chat.replied'; chatId: string; agentId: string; projectId: string; seq: number; text: string }
  /** Settings changed (the Appearance switches): every window and the Dock follow. */
  | { type: 'settings.updated'; settings: Settings }
  | { type: 'voice.updated'; status: VoiceStatus }
  | { type: 'update.updated'; status: UpdateStatus }
  /** A secret was added, edited, rotated, deleted or used: reload Settings → Secrets (names and metadata only). */
  | { type: 'secrets.updated' }
  /** The server's secrets.enc was unlocked, locked or got a new password (#208): the sidebar badge and Settings → Secrets. */
  | { type: 'secrets.status'; status: SecretStoreStatus }
  /** A project was created, edited, archived or restored, or a member joined or left (#213). */
  | { type: 'project.updated'; project: Project }
  /** A chat's browser tab changed (#298 S6): address, title, loading, error, the agent's run and its Stop (#525). */
  | { type: 'browser.updated'; tab: BrowserTab }
  /** A chat's browser tab was closed. */
  | { type: 'browser.closed'; chatId: string }
  /** #368: the page's text selection changed (null: gone), or Master quoted it (Q on the page, or the pill). */
  | { type: 'browser.selection'; chatId: string; sel: BrowserSelection | null; quote?: 'key' | 'pill' };

/* ── Voice mode (desktop only): « Hi Atlas », all local (docs/voice-research.md) ─────────────────────── */

/** Supertonic 3 voices, the default first (Master's pick, card #42; same ids as @atlas/voice VOICES). */
export const VOICE_NAMES = ['voice-9', 'voice-0', 'voice-1', 'voice-2', 'voice-3', 'voice-4', 'voice-5', 'voice-6', 'voice-7', 'voice-8'] as const;
export type VoiceName = (typeof VOICE_NAMES)[number];
/** macOS microphone permission, as Electron reports it. */
export type MicAccess = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
export interface VoiceModelStatus {
  id: string;
  label: string;
  bytes: number;
  installed: boolean;
}
export interface VoiceStatus {
  enabled: boolean;
  voice: VoiceName;
  /** Wake word sensitivity, 0 (low) … 1 (high). */
  sensitivity: number;
  models: VoiceModelStatus[];
  /** A model download under way: bytes over every missing model. */
  download: { received: number; total: number; model: string } | null;
  mic: MicAccess;
  /** The last download or load failure, in words; cleared by a retry. */
  error: string | null;
  /**
   * « Pause listening » (menu bar, card #54): microphone closed and orb hidden while voice mode stays on. `until`: when
   * it resumes by itself (ISO), or null = until Master resumes it. null = not paused.
   */
  paused: { until: string | null } | null;
  /** Enabled, not paused, every model installed and the microphone allowed. */
  ready: boolean;
  /**
   * « Hi Atlas » wake word (card #57). Off: nothing listens at rest, the microphone stays closed until the push-to-talk
   * shortcut (or « Start talking » in the menu bar) opens it for one conversation.
   */
  wakeWord: boolean;
  /**
   * Push-to-talk (card #57): a global shortcut (Electron accelerator, e.g. « Alt+Space ») that does what « Hi Atlas »
   * does; pressed again while Atlas speaks it interrupts, while it listens it ends the conversation. Or, on a Mac,
   * PTT_HOLD_OPTION (card #75): hold ⌥ alone to talk, release to send. `error`: the desktop app could not register it
   * (another app holds it, or macOS has not allowed Input Monitoring: `permission`, Settings shows a button for it).
   */
  ptt: { enabled: boolean; shortcut: string; error: string | null; permission: boolean };
}

/* Push-to-talk shortcuts: Electron accelerators, at least one modifier (a bare key would be taken from every app). */
export const DEFAULT_PTT_SHORTCUT = 'Alt+Space';
/** Push-to-talk as a walkie-talkie on a Mac (card #75): hold ⌥ alone (left or right) to talk, release to send. */
export const PTT_HOLD_OPTION = 'Option';
/** The default push-to-talk: hold ⌥ on a Mac, ⌥Space elsewhere. */
export const defaultPttShortcut = (platform: string): string => (platform === 'darwin' ? PTT_HOLD_OPTION : DEFAULT_PTT_SHORTCUT);
/** macOS: System Settings → Privacy & Security → Input Monitoring (hold ⌥ needs it). */
export const INPUT_MONITORING_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent';
const PTT_MODIFIERS = ['Command', 'Control', 'Alt', 'Shift'] as const;
const PTT_KEY = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Tab|Enter|Backspace|Delete|Home|End|PageUp|PageDown|Up|Down|Left|Right|[-=[\];',./\\`])$/;
/** Why `acc` can't be a push-to-talk shortcut, or null when it can (« Alt+Space », « Command+Shift+K », « Option »). */
export function pttShortcutProblem(acc: string): string | null {
  if (acc === PTT_HOLD_OPTION) return null;
  const parts = acc.split('+');
  const key = parts.pop() ?? '';
  if (!parts.length) return 'the shortcut needs at least one modifier (⌘, ⌃, ⌥ or ⇧)';
  if (new Set(parts).size !== parts.length || parts.some((m) => !(PTT_MODIFIERS as readonly string[]).includes(m))) return `unknown modifier in « ${acc} »`;
  if (!PTT_KEY.test(key)) return `unsupported key « ${key} »`;
  return null;
}
/** « Alt+Space » → « ⌥ Space » (macOS symbols, modifiers in Apple's order). */
export function pttShortcutLabel(acc: string): string {
  if (acc === PTT_HOLD_OPTION) return '⌥ Option (hold)';
  const parts = acc.split('+');
  const key = parts.pop() ?? '';
  const sym: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' };
  const mods = Object.keys(sym).filter((m) => parts.includes(m)).map((m) => sym[m]).join('');
  const keys: Record<string, string> = { Up: '↑', Down: '↓', Left: '←', Right: '→', Enter: '↩', Backspace: '⌫', Delete: '⌦', Tab: '⇥' };
  return `${mods} ${keys[key] ?? key}`.trim();
}
/** How Master starts talking with it: « hold ⌥ Option » / « press ⌥ Space ». */
export const pttAction = (acc: string): string => (acc === PTT_HOLD_OPTION ? 'hold ⌥ Option' : `press ${pttShortcutLabel(acc)}`);

export const UpdateVoice = z
  .object({
    enabled: z.boolean(),
    voice: z.enum(VOICE_NAMES),
    sensitivity: z.number().min(0).max(1),
    wakeWord: z.boolean(),
    ptt: z.boolean(),
    pttShortcut: z.string().superRefine((s, ctx) => {
      const problem = pttShortcutProblem(s);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    }),
    /** null: resume. `until` null: until resumed; an ISO time in the future: until then. */
    pause: z
      .object({ until: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'until must be an ISO date').nullable() })
      .strict()
      .nullable(),
  })
  .partial()
  .strict();
export type UpdateVoice = z.infer<typeof UpdateVoice>;

/* ── Plan subscriptions (design §5: several Claude / ChatGPT sign-ins, failover in list order) ─────────── */

/** One usage window of a plan: how much is used (percent) and when it resets. */
export interface PlanWindow {
  usedPct: number;
  resetsAt: string | null;
}
/** A subscription's usage, from the headers of its latest response. */
export interface PlanQuota {
  fiveHour: PlanWindow | null;
  week: PlanWindow | null;
  /** The provider's overall status word when it sends one (Claude: allowed, allowed_warning, rejected). */
  status: string | null;
  at: string;
}
export type PlanProvider = 'claude_plan' | 'chatgpt';
/** One signed-in (or to-be-signed-in) subscription, as the UI may see it (never a token). */
export interface PlanAccount {
  id: string;
  provider: PlanProvider;
  label: string;
  position: number;
  signedIn: boolean;
  email: string | null;
  /** ChatGPT: plan use was allowed at sign-in. Claude: same as signedIn. */
  planUsage: boolean;
  /** Usage limit: no requests to this account. pausedUntil null while paused = until Resume. */
  paused: boolean;
  pausedUntil: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  quota: PlanQuota | null;
}
export const CreatePlanAccount = z.object({ provider: z.enum(['claude_plan', 'chatgpt']), label: z.string().trim().min(1).max(40) }).strict();
export type CreatePlanAccount = z.infer<typeof CreatePlanAccount>;
export const UpdatePlanAccount = z.object({ label: z.string().trim().min(1).max(40), resume: z.literal(true) }).partial().strict();
export type UpdatePlanAccount = z.infer<typeof UpdatePlanAccount>;

/**
 * Kinds of notification the engine writes. card.blocked / card.review rows are for the system notification and history;
 * the Inbox shows those cards from their live state (InboxNeed). plan.* rows are « system ».
 */
export const NOTIFICATION_KINDS = ['card.blocked', 'card.review', 'card.done', 'run.failed', 'schedule.ran', 'memory.cleanup', 'plan.switched', 'plan.exhausted', 'github.unreadable', 'review.stalled', 'card.stalled', 'workflow.stopped', 'workflow.couldnt_run', 'workflow.notify', 'workflow.approval', 'review.off', 'workflow.no_agent', 'triage.off', 'workflow.failed'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** Something the user is told about (also shown as a system notification by the app). */
export interface Notification {
  id: number;
  at: string;
  kind: string;
  title: string;
  body: string;
  cardId: string | null;
  readAt: string | null;
  /** Archived from the Inbox (E): it leaves the list. */
  archivedAt: string | null;
  /** Its task's project (#213); null = not about a task. */
  projectId: string | null;
  /** One button into the app (#334), e.g. « Open the Review workflow »; null = none. */
  link: NotificationLink | null;
}
/** A button of an Inbox item: its label and the in-app hash it opens (#/workflows/<id>/step/<node>). */
export interface NotificationLink {
  label: string;
  hash: string;
}

/** A board card waiting on the user (blocked or in review): derived from the card's live state, so it leaves the Inbox by itself. */
export interface InboxNeed {
  card: Card;
  /** When it started waiting on the user. */
  since: string;
  /** Blocked because its last run failed (shown with the error and Retry). */
  failed: boolean;
  /** The latest card.blocked / card.review row for this card (opening the item marks it read), if any. */
  notificationId: number | null;
  unread: boolean;
  /** The handoff of card_request_review (review only), else null. */
  summary: string | null;
  /** A sub-agent chat's open question (#544): `card` is the chat, the options answer it in one tap. */
  ask?: ChildAsk | null;
  /**
   * A reviewed PR waiting for Master's Accept (#549): its Review workflow merges « after Master's Accept ». `card` is the
   * task or the sub-agent chat; Accept merges `pr` at its head, « Send back… » returns it to the builder with Master's words.
   */
  accept?: AcceptWait | null;
}
/** A merge step waiting for Master's Accept (#549), with its proof. */
export interface AcceptWait {
  pr: CardPr;
  workflowId: string;
  runId: string;
  runNumber: number;
  /** The reviewer's verdict (its step's summary), if any. */
  review: string | null;
  /** #561: the chat the review ran in (« Review · PR N »), if it had its own. */
  reviewChat?: { id: string; title: string } | null;
  /** The builder's own words: a task's handoff, a chat's last result. */
  summary: string | null;
}

/**
 * A workflow item in « Needs you » (#561), with no task card: an approval step waiting (Approve / Reject), a command
 * step waiting for Master's approval (exactly its command, secrets and network), or a run that failed (its reason,
 * a link to its chat or run; Dismiss).
 */
export interface WorkflowNeed {
  /** a<step id>, c<workflow id>, f<run id>: the item's key in the Inbox. */
  key: string;
  kind: 'approval' | 'command' | 'failed';
  workflowId: string;
  workflowName: string;
  projectId: string | null;
  /** approval, failed: the run. */
  runId: string | null;
  runNumber: number | null;
  since: string;
  /** The row's first line: the step's title, « Approve a command step », « <workflow> failed ». */
  title: string;
  /** approval: the question; failed: the reason; command: who changed it. */
  text: string;
  /** The run's chat, if it worked in one (failed, approval). */
  chat: { id: string; title: string } | null;
  /** command: the steps waiting, and the revision Approve approves. */
  commands?: WorkflowCommandStep[];
  revision?: number;
  /** command: the internet level its commands run with (the project's, #298). */
  network?: string;
  /** The Inbox row (unread mark, the desktop notification), if any. */
  notificationId: number | null;
  unread: boolean;
}
/** POST /api/workflow-runs/:id/answer (#561): Master's answer to the run's waiting approval step, from the Inbox. */
export const AnswerApproval = z.object({ answer: z.enum(['approve', 'reject']) }).strict();
export type AnswerApproval = z.infer<typeof AnswerApproval>;

/** The Inbox (design §16): « Needs you » on top, then « Updates » (not archived, newest first). */
export interface Inbox {
  needsYou: InboxNeed[];
  /** #561: workflow approvals, command approvals and failed runs, with no task card. */
  workflowNeeds: WorkflowNeed[];
  updates: Notification[];
  /** The sidebar badge: needs you + unread updates. */
  badge: number;
}

/* ── Token usage (engine usage.ts: every model call, from what the provider reports) ──────────────────── */
export interface UsageCount {
  calls: number;
  /** Prompt tokens, cached part included. */
  input: number;
  output: number;
}
/** One chat's usage, and how full its context was at the latest answer. */
export interface ChatUsage extends UsageCount {
  /** Prompt tokens read from the provider's cache. */
  cached: number;
  /** Prompt tokens written to it (Anthropic; billed above the input price), part of input too. */
  cacheWrite: number;
  /** Prompt size of the latest answer; null before the first one. */
  lastInput: number | null;
  lastModelId: string | null;
  /** Context window of the model that answered last (null if it was deleted). */
  contextWindow: number | null;
  /** The plan subscription that served the latest answer, with its quota (null: not a plan model). */
  plan: { provider: PlanProvider; label: string; quota: PlanQuota | null } | null;
}
export interface UsageSummary {
  days: number;
  /** Oldest first, one entry per local day; tokens (in + out) per source. */
  perDay: { day: string; anthropic: number; chatgpt: number; claude_plan: number; openai_compat: number }[];
  /** Most used first. week = the last 7 days, month = the whole range. */
  models: { modelId: string; provider: Model['provider']; today: UsageCount; week: UsageCount; month: UsageCount }[];
  total: UsageCount & { cached: number; cacheWrite: number };
}

/* ── ChatGPT plan (design §5: OpenAI's Sign in with ChatGPT for open-source, locally hosted apps) ─────────── */

/** Where to review usage and set Atlas's limit (OpenAI asks apps to link it next to usage and on limit errors). */
export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';
/** The ChatGPT account signed in on this machine, as the UI may see it (never a token). */
export interface ChatGptStatus {
  /** Sign-in can work here: the desktop app (tokens in the keychain). A server engine has nowhere safe to keep them yet. */
  available: boolean;
  /** Why not, when unavailable. */
  unavailableReason: string | null;
  signedIn: boolean;
  /** A sign-in is open in the browser, waiting for the callback. */
  pending: boolean;
  email: string | null;
  /** The user allowed Atlas to use the plan (scope chatgpt.tokens.use.direct granted). Signed in without it = no requests. */
  planUsage: boolean;
  /** The one-time « You're using your ChatGPT plan » notice still has to be shown. */
  showWelcome: boolean;
  /** Every signed-in account reached its usage limit (the first one's pause time); null while one can still answer. */
  pausedAt: string | null;
  lastError: string | null;
  /** The subscriptions, in failover order. Top-level fields describe the provider as a whole. */
  accounts: PlanAccount[];
  /** Which account a sign-in in progress is for. */
  pendingAccountId: string | null;
}
export const UpdateChatGpt = z.object({ welcomed: z.literal(true), resume: z.literal(true) }).partial().strict();
export type UpdateChatGpt = z.infer<typeof UpdateChatGpt>;
/** A model the signed-in account can use (GET /v1/models, visibility « list »), in OpenAI's order. */
export interface ChatGptModel {
  slug: string;
  displayName: string;
}
/* ── Claude subscription OAuth ───────────────────────────────────────────────────── */

/**
 * Optional advanced OAuth overrides. Normal subscription sign-in uses built-in defaults.
 */
export const CLAUDE_PLAN_SETTINGS = [
  { name: 'ATLAS_CLAUDE_CLIENT_ID', label: 'Client ID', secret: false, required: true },
  { name: 'ATLAS_CLAUDE_CLIENT_SECRET', label: 'Client secret (only if Anthropic issued one)', secret: true, required: false },
  { name: 'ATLAS_CLAUDE_AUTHORIZE_URL', label: 'Authorization URL', secret: false, required: true },
  { name: 'ATLAS_CLAUDE_TOKEN_URL', label: 'Token URL', secret: false, required: true },
  { name: 'ATLAS_CLAUDE_REVOKE_URL', label: 'Revocation URL (optional)', secret: false, required: false },
  { name: 'ATLAS_CLAUDE_SCOPES', label: 'Scopes (space-separated)', secret: false, required: true },
  { name: 'ATLAS_CLAUDE_REDIRECT_PORT', label: 'Callback port (if the redirect URI is registered with a fixed port)', secret: false, required: false },
  { name: 'ATLAS_CLAUDE_API_BASE', label: 'API base URL (default https://api.anthropic.com)', secret: false, required: false },
  { name: 'ATLAS_CLAUDE_HEADERS', label: 'Extra request headers (JSON object)', secret: false, required: false },
] as const;
export type ClaudePlanSetting = (typeof CLAUDE_PLAN_SETTINGS)[number]['name'];

/** The Claude account signed in on this machine, as the UI may see it (never a token or the client secret). */
export interface ClaudePlanStatus {
  available: boolean;
  unavailableReason: string | null;
  /** Every required setting is filled and valid. */
  configured: boolean;
  /** What's missing or refused in the settings (the user reads it in Settings → Subscriptions). */
  configProblems: string[];
  /** Non-secret setting values; secrets only say whether they're set. */
  settings: Record<ClaudePlanSetting, string | null>;
  /** Exact redirect URI to register with Anthropic (null = any loopback port, RFC 8252). */
  redirectUri: string | null;
  signedIn: boolean;
  pending: boolean;
  email: string | null;
  showWelcome: boolean;
  /** Every signed-in account reached its limit: the earliest reset (null while one can still answer). */
  pausedUntil: string | null;
  lastError: string | null;
  /** The subscriptions, in failover order. */
  accounts: PlanAccount[];
  /** Which account a sign-in in progress is for. */
  pendingAccountId: string | null;
}
export const UpdateClaudePlan = z.object({ welcomed: z.literal(true), resume: z.literal(true) }).partial().strict();
export type UpdateClaudePlan = z.infer<typeof UpdateClaudePlan>;
export interface ClaudePlanModel {
  id: string;
  displayName: string;
}

/* ── Local models (design §5: the engine manages an Ollama server on its own machine) ─────────────────────── */

/** The local model server as the engine sees it. */
export interface LocalStatus {
  runtime: 'ollama';
  /** Where the engine reaches it (also the base URL of local models, + /v1). */
  url: string;
  /** Path of the ollama binary, or null when it isn't installed. */
  binary: string | null;
  version: string | null;
  running: boolean;
  /** started: the engine started it and watches it; external: something else runs it (an app, brew services). */
  owner: 'atlas' | 'external' | null;
  /** The engine starts the server when it starts, and whenever a local model is needed. */
  autostart: boolean;
  /** Context window the server gives each loaded model (OLLAMA_CONTEXT_LENGTH). Applies when Atlas starts it. */
  contextLength: number;
  /** One-click install is possible (Homebrew on macOS). */
  canInstall: boolean;
  installing: boolean;
  /** One-click update is possible: the binary is Homebrew's (#326). Otherwise the UI links to ollama.com/download. */
  canUpdate: boolean;
  updating: boolean;
  /** A newer version Homebrew knows about (checked when the page opens, no polling), or null. */
  latest: string | null;
  /** Last problem (crash, failed start, failed install), cleared by the next success. */
  error: string | null;
  /** This machine's memory, to say whether a model fits. */
  totalMemory: number;
}

export interface LocalModel {
  /** Ollama tag, e.g. qwen3:8b. */
  name: string;
  size: number;
  family: string | null;
  parameterSize: string | null;
  quantization: string | null;
  modifiedAt: string;
  capabilities: string[];
  /** In memory right now. */
  loaded: { memory: number; contextLength: number | null; until: string | null } | null;
  /** Atlas model ids that point at it. */
  usedBy: string[];
}

export interface LocalPull {
  name: string;
  status: string;
  completed: number;
  total: number;
  done: boolean;
  error: string | null;
  /** The model needs a newer Ollama (HTTP 412): updating retries the download (#326). */
  needsUpdate: boolean;
}

export const UpdateLocal = z
  .object({
    autostart: z.boolean(),
    contextLength: z.number().int().min(2048).max(1_048_576),
  })
  .partial()
  .strict();
export type UpdateLocal = z.infer<typeof UpdateLocal>;

/** Ollama library names (qwen3:8b, or namespace/model:tag). Hugging Face repos are not used (10 Nov 2026). */
export const PullName = z
  .string()
  .trim()
  .refine((n) => !/^(hf\.co|huggingface\.co)\//i.test(n), 'Hugging Face models are not used: pick one from ollama.com/library')
  .refine((n) => /^[\w.-]+(\/[\w.-]+)?(:[\w.-]+)?$/.test(n), 'not a model name');

/* ── Anthropic accounts (several API keys in priority order; design §5) ──────────────────────────────── */
export interface RateLimit {
  limit: number;
  remaining: number;
  /** ISO time the bucket is full again. */
  reset: string | null;
}
export interface AccountLimits {
  requests: RateLimit | null;
  input: RateLimit | null;
  output: RateLimit | null;
  tokens: RateLimit | null;
  /** When these were read (the last call). */
  at: string;
}
export interface Account {
  id: string;
  provider: 'anthropic';
  label: string;
  /** Name of the env var / keychain entry with the key (never the key). */
  secret: string;
  keyPresent: boolean;
  priority: number;
  enabled: boolean;
  cooldownUntil: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  limits: AccountLimits | null;
  today: { calls: number; input: number; output: number };
}
export const CreateAccount = z.object({
  label: z.string().trim().min(1).max(60),
  /** Desktop: the key itself, saved in the keychain. */
  key: z.string().trim().min(10).optional(),
  /** Server: the env var that holds the key. */
  secret: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/).optional(),
  priority: z.number().int().min(0).max(99).optional(),
});
export type CreateAccount = z.infer<typeof CreateAccount>;
export const UpdateAccount = z
  .object({ label: z.string().trim().min(1).max(60), priority: z.number().int().min(0).max(99), enabled: z.boolean(), key: z.string().trim().min(10) })
  .partial()
  .strict();
export type UpdateAccount = z.infer<typeof UpdateAccount>;

/**
 * Secrets (#206): API keys, tokens and URLs agents use in shell commands as $NAME, and the model keys Atlas itself uses.
 * The value lives only in the secret store (OS keychain); this is the metadata (table `secrets`). No route returns a value.
 */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export type SecretKind = 'model_key' | 'agent';
/** Who gets an agent secret: nobody (default), the listed agents, or every agent. Model keys are always 'none'. */
export type SecretGrant = 'none' | 'agents' | 'all';
export interface SecretInfo {
  name: string;
  description: string;
  kind: SecretKind;
  grant: SecretGrant;
  /** The agents of grant 'agents' (empty otherwise). */
  agents: string[];
  /** Null = global (every project); else the project that owns it: only its runs get it, only its members can be granted it. */
  project: string | null;
  /** #559: the projects it is granted to: every run in one of them gets it, whatever agent runs it. */
  projects: string[];
  /** False when the row exists but the store holds no value (a crash between the two writes, or an agent's request). */
  hasValue: boolean;
  /** 'user' or an agent id. */
  createdBy: string;
  createdCard: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  lastUsedAt: string | null;
  lastUsedBy: string | null;
  /** « Needs secret X » (#207): the blocked task that waits for this value (or grant); it restarts by itself then. */
  waitingCard: string | null;
}
/**
 * Where secret values are kept (#208): 'keychain' (desktop, always open), 'file' (server: secrets.enc, locked until its
 * password is given), 'env' (no store: keys come from the engine's environment, nothing can be written).
 */
export interface SecretStoreStatus {
  kind: 'keychain' | 'file' | 'env';
  /** secrets.enc exists (a password was set). False: the first password creates it. Always true for the keychain. */
  exists: boolean;
  /** Values can't be read or written: commands that use a secret, models whose key is in the store and new secrets stop. */
  locked: boolean;
  /** When it was last unlocked or locked (null for the keychain and env). */
  since: string | null;
  /** Who unlocked it: ATLAS_SECRETS_PASSWORD at start, or typed in Settings. Null when locked. */
  source: 'env' | 'ui' | null;
  /** ATLAS_SECRETS_PASSWORD was set but did not unlock the file: why. */
  error: string | null;
}
export interface SecretList {
  /** Where values are kept ('macOS Keychain'), or null: this engine has no store (keys come from its environment). */
  store: string | null;
  status: SecretStoreStatus;
  /** Names with a stored value (plan sign-ins excluded), for the API keys and Model list pages. */
  names: string[];
  secrets: SecretInfo[];
}
export const CreateSecret = z
  .object({
    name: z.string().regex(SECRET_NAME_RE, 'letters A-Z, digits and _, starting with a letter'),
    description: z.string().trim().max(500).default(''),
    value: z.string().trim().min(1),
    grant: z.enum(['none', 'agents', 'all']).default('none'),
    agents: z.array(z.string()).default([]),
    /** Null = global; a project id (or name): only that project's runs get it (#215). */
    project: z.string().min(1).nullable().default(null),
  })
  .strict();
export type CreateSecret = z.infer<typeof CreateSecret>;
/**
 * POST /api/cards/:id/secret (#297): the value of the secret a blocked task waits for, typed in its box. Stored like
 * Settings → Secrets, granted to the task's agent, the task restarts. Answer: 204, never the value.
 */
export const SaveCardSecret = z.object({ value: z.string() }).strict();
export type SaveCardSecret = z.infer<typeof SaveCardSecret>;
/** POST /api/secrets/unlock (server): the secrets password, kept in memory only. */
export const UnlockSecrets = z.object({ password: z.string().min(1).max(1024) }).strict();
export type UnlockSecrets = z.infer<typeof UnlockSecrets>;
/** POST /api/secrets/password (server): no `current` the first time (it creates secrets.enc), else the current one. */
export const SecretsPassword = z.object({ current: z.string().min(1).max(1024).optional(), next: z.string().min(8).max(1024) }).strict();
export type SecretsPassword = z.infer<typeof SecretsPassword>;
/** Names are fixed after creation; the value changes through PUT /api/secrets/:name only. */
export const UpdateSecret = z
  .object({ description: z.string().trim().max(500), grant: z.enum(['none', 'agents', 'all']), agents: z.array(z.string()), project: z.string().min(1).nullable() })
  .partial()
  .strict();
export type UpdateSecret = z.infer<typeof UpdateSecret>;

/** Pre-v3 transcripts call the task tools card_* (card_create…): the same tool under its current task_* name. */
export const currentToolName = (name: string): string => (name.startsWith('card_') ? `task_${name.slice(5)}` : name);
