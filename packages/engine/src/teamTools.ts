import { z } from 'zod';
import { CHAT_AGENT, currentToolName, FREE_PROJECT, MEMORY_BUDGET, MEMORY_BUDGET_GLOBAL, MEMORY_TEXT_MAX, MemoryKind, TODO_LIMIT, TodoItem, type Memory } from '@atlas/shared';
import { renderTodos, searchSummary } from './context.ts';
import { imageLine } from './images.ts';
import type { Kanban } from './kanban.ts';
import { describeTrigger, oneStep, type Workflows } from './workflows.ts';
import { GLOBAL, inView, kindTag, memoryRef, parseMemoryRef, SHARED, type Memories, type Source, type View } from './memory.ts';
import type { ToolSpec } from './providers/types.ts';
import { specsOf } from './toolSpec.ts';

export interface TeamToolContext {
  kanban: Kanban;
  memories: Memories;
  workflows: Workflows;
  cardId: string;
  /** The message the tool call is in: where a new memory was learned. */
  source?: Source | null;
}

/** Who memory changes are by: every chat (Atlas v2: no named agents). */
const BY = CHAT_AGENT;
const memoryId = z.union([z.string(), z.number().int()]).describe('e.g. m12');
const scopeName = (m: Memory) => (m.scope === GLOBAL ? 'global' : 'project');
const memoryLine = (m: Memory) =>
  `- [${memoryRef(m.id)} · ${kindTag(m.kind)} · ${scopeName(m)}${m.status !== 'active' ? ` · ${m.status}` : ''} · ${m.confirmedAt.slice(0, 10)}] ${m.text}`;
/** The run's view (#215): its chat's project. */
const viewOf = (ctx: TeamToolContext): View => ({ projectId: ctx.kanban.get(ctx.cardId).projectId });
/** A memory this run may change: a global one or its project's. Another project's is « not found ». */
function ownMemory(ctx: TeamToolContext, ref: string | number): Memory {
  const id = parseMemoryRef(ref);
  const m = ctx.memories.get(id);
  if (!inView(m, viewOf(ctx))) throw new Error(`memory ${memoryRef(id)} not found`);
  return m;
}
/** project / global → the stored scope. A free chat (decision 5a) has only the global memory. */
const scopeOf = (s: 'project' | 'global', ctx: TeamToolContext) => {
  if (s === 'global') return GLOBAL;
  if (viewOf(ctx).projectId === FREE_PROJECT) throw new Error('a free chat has only the global memory: use scope global');
  return SHARED;
};
const budgetNote = (ctx: TeamToolContext) =>
  ` · always-on ${ctx.memories.used(viewOf(ctx))}/${MEMORY_BUDGET} chars (global ${ctx.memories.usedGlobal()}/${MEMORY_BUDGET_GLOBAL})`;
const ScopeArg = z
  .enum(['project', 'global'])
  .describe("project: this project's chats; global: every project (the user's own rules and preferences only)");

interface TeamTool<S extends z.ZodType> {
  description: string;
  input: S;
  run(input: z.infer<S>, ctx: TeamToolContext): string;
}
const tool = <S extends z.ZodType>(t: TeamTool<S>) => t;

export const TEAM_TOOLS = {
  todo_write: tool({
    description:
      'Your todo list for multi-step work here (survives compaction). Send the FULL list each call (it replaces the last); ' +
      'one in_progress at a time; mark completed as you go. Skip it for one-step work.',
    input: z.object({ todos: z.array(TodoItem).max(TODO_LIMIT) }),
    run: ({ todos }, { kanban, cardId }) => {
      kanban.setTodos(cardId, todos);
      if (!todos.length) return 'todo list cleared';
      const done = todos.filter((t) => t.status === 'completed').length;
      return `todo list saved (${done}/${todos.length} done):\n${renderTodos(todos)}`;
    },
  }),
  memory_add: tool({
    description:
      `Save one durable memory (one idea; no progress or logs). rule (how to work), preference (the user's): always in ` +
      `your instructions (${MEMORY_BUDGET} chars for global + project, global ≤ ${MEMORY_BUDGET_GLOBAL}); fact, project (notes for ` +
      "the work at hand): recalled when relevant. project: repo, setup, conventions; global: the user's own ways, never " +
      'repo facts. Similar ones exist: nothing saved, they are listed; retry with update: <id> or new: true.',
    input: z.object({
      kind: MemoryKind,
      scope: ScopeArg.default('project'),
      text: z.string().trim().min(1).max(MEMORY_TEXT_MAX),
      update: memoryId.optional().describe('a similar memory to replace'),
      new: z.boolean().optional().describe('save despite similar ones'),
    }),
    run: (i, ctx) => {
      const view = viewOf(ctx);
      if (i.update !== undefined) {
        const m = ctx.memories.update(ownMemory(ctx, i.update).id, { text: i.text, kind: i.kind }, BY);
        return `updated ${memoryRef(m.id)} (${kindTag(m.kind)}, ${scopeName(m)})${budgetNote(ctx)}`;
      }
      const scope = scopeOf(i.scope, ctx);
      if (!i.new) {
        const similar = ctx.memories.similar(view, i.text);
        if (similar.length)
          throw new Error(
            ['Nothing saved: similar memories exist.', ...similar.map(memoryLine), 'Call memory_add again with update: <id> to replace one, or new: true if yours is different.'].join('\n'),
          );
      }
      const m = ctx.memories.add(
        { kind: i.kind, scope, ...(scope === GLOBAL ? {} : { projectId: view.projectId }), text: i.text, cardId: null },
        BY,
        ctx.source,
      );
      return `saved ${memoryRef(m.id)} (${kindTag(m.kind)}, ${scopeName(m)})${budgetNote(ctx)}`;
    },
  }),
  memory_update: tool({
    description:
      'Rewrite a memory you can see (project, global); the same text confirms it; scope moves it.',
    input: z.object({ id: memoryId, text: z.string().trim().min(1).max(MEMORY_TEXT_MAX), kind: MemoryKind.optional(), scope: z.enum(['project', 'global']).optional() }),
    run: ({ id, text, kind, scope }, ctx) => {
      const before = ownMemory(ctx, id);
      const to = scope ? scopeOf(scope, ctx) : before.scope;
      const move = to !== before.scope ? { scope: to, ...(to !== GLOBAL ? { projectId: viewOf(ctx).projectId } : {}) } : {};
      const m = ctx.memories.update(before.id, { text, ...(kind ? { kind } : {}), ...move, ...(before.status !== 'active' ? { status: 'active' as const } : {}) }, BY);
      const same = m.text === before.text && m.kind === before.kind && m.scope === before.scope && before.status === 'active';
      return `${same ? 'confirmed' : 'updated'} ${memoryRef(m.id)}${m.scope !== before.scope ? ` (now ${scopeName(m)})` : ''}${budgetNote(ctx)}`;
    },
  }),
  memory_forget: tool({
    description: 'Forget (archive) a wrong or outdated memory; the user can restore it.',
    input: z.object({ id: memoryId }),
    run: ({ id }, ctx) => {
      const m = ctx.memories.forget(ownMemory(ctx, id).id, BY);
      return `forgot ${memoryRef(m.id)}${budgetNote(ctx)}`;
    },
  }),
  memory_search: tool({
    description: "Search this project's and the global memories by keywords, stale ones and those not in your instructions too.",
    input: z.object({ query: z.string().trim().min(1) }),
    run: ({ query }, ctx) => {
      const found = ctx.memories.search(viewOf(ctx), query);
      return found.length ? found.map(memoryLine).join('\n') : `no memory matches "${query}"`;
    },
  }),
  history_search: tool({
    description:
      "Your conversation's full transcript, summarized or dropped parts included. query: messages containing it (any case); " +
      'seq: one message in full (seq from results or "#n").',
    input: z.object({ query: z.string().min(2).optional(), seq: z.number().int().positive().optional() }).refine((i) => i.query || i.seq, 'give a query or a seq'),
    run: ({ query, seq }, { kanban, cardId }) => {
      // Messages the user rewound (hidden from the chat) can still be found, marked as such.
      const messages = kanban.messages(cardId, { rewound: true });
      // Earlier searches would match themselves: leave them out.
      const own = new Set(messages.flatMap((m) => m.content.flatMap((b) => (b.type === 'tool_use' && b.name === 'history_search' ? [b.id] : []))));
      const tag = (m: { rewound?: boolean }) => (m.rewound ? ' [rewound by the user: not part of the conversation]' : '');
      const textOf = (m: (typeof messages)[number]) =>
        m.content
          .flatMap((b) => {
            if (b.type === 'text') return [b.text];
            if (b.type === 'tool_use') return own.has(b.id) ? [] : [`→ ${b.name} ${JSON.stringify(b.input)}`];
            if (b.type === 'tool_result') return own.has(b.tool_use_id) ? [] : [`← ${b.content}`, ...(b.images ?? []).map(imageLine)];
            if (b.type === 'image') return [imageLine(b)];
            if (b.type === 'server_tool_use') return [`→ ${b.name} ${JSON.stringify(b.input)}`];
            if (b.type === 'web_search_tool_result') return [`← ${searchSummary(b.content)}`];
            return [];
          })
          .join('\n');
      if (seq) {
        const m = messages.find((x) => x.seq === seq);
        if (!m) throw new Error(`no message #${seq} (this transcript has ${messages.length})`);
        const t = textOf(m);
        return `#${m.seq} ${m.author}${tag(m)} (${m.at}):\n${t.length > 20_000 ? t.slice(0, 20_000) + `\n… (${t.length - 20_000} more chars)` : t}`;
      }
      const q = query!.toLowerCase();
      const lines = messages.flatMap((m) => {
        const t = textOf(m);
        const i = t.toLowerCase().indexOf(q);
        return i < 0 ? [] : [`#${m.seq} ${m.author}${tag(m)}: …${t.slice(Math.max(0, i - 150), i + q.length + 150).replace(/\s+/g, ' ')}…`];
      });
      if (!lines.length) return `no message contains "${query}"`;
      return (lines.length > 15 ? lines.slice(-15) : lines).join('\n') + (lines.length > 15 ? `\n(${lines.length - 15} older matches not shown)` : '');
    },
  }),
  // Schedules are one-step workflows (#170): a time trigger and one chat step, in this chat's project (a free chat's:
  // global). The step runs on the model given, else this chat's.
  schedule_list: tool({
    description: "List this project's and the global schedules: when, model, last run.",
    input: z.object({}),
    run: (_i, ctx) => {
      const all = ctx.workflows.list({ project: scheduleProject(ctx) ?? undefined }).filter((w) => w.projectId === scheduleProject(ctx) || w.projectId === null);
      if (!all.length) return '(no schedules)';
      return all
        .map((w) => {
          const one = oneStep(w);
          const trigger = w.nodes.find((n) => n.kind === 'trigger')!;
          const last = w.lastRun;
          return [
            `${w.id} "${w.name}": ${trigger.kind === 'trigger' ? describeTrigger(trigger.config) : ''}`,
            one ? `model ${one.step.config.modelId ?? 'not set'}` : '',
            w.enabled ? (w.nextRunAt ? `next ${w.nextRunAt}` : 'no next run') : 'off',
            one ? (one.step.config.newTaskEachRun ? 'a new chat each run' : 'one chat that keeps its history') : `workflow of ${w.nodes.length - 1} steps (edit it in Workflows, not with these tools)`,
            last && last.state === 'failed' ? `LAST RUN FAILED: ${last.reason}` : '',
            w.lastError ? `LAST RUN FAILED: ${w.lastError}` : '',
          ]
            .filter(Boolean)
            .join(' · ');
        })
        .join('\n');
    },
  }),
  schedule_create: tool({
    description:
      'Schedule a prompt: cron to repeat (5 fields, "0 9 * * 1-5" = weekdays 09:00, in timezone, default the ' +
      "engine's) or at once (ISO time with offset). It runs in a chat of this project, on model (default this chat's). " +
      'new_chat_each_time: false = one chat that keeps its history across runs, true = a fresh one. Tell the user what you scheduled.',
    input: z.object({
      prompt: z.string().min(1),
      title: z.string().max(200).optional(),
      cron: z.string().optional(),
      at: z.string().optional(),
      timezone: z.string().optional(),
      model: z.string().optional().describe("a model id; default this chat's"),
      new_chat_each_time: z.boolean().default(false),
    }),
    run: (i, ctx) => {
      if (!!i.cron === !!i.at) throw new Error('give exactly one of cron or at');
      const modelId = i.model ?? ctx.kanban.modelOf(ctx.kanban.get(ctx.cardId));
      if (!modelId) throw new Error('this chat has no model to give the schedule: pass model');
      const w = ctx.workflows.createOneStep(
        { modelId, title: i.title, prompt: i.prompt, kind: i.cron ? 'cron' : 'at', cron: i.cron ?? null, at: i.at ?? null, timezone: i.timezone, createCard: i.new_chat_each_time, projectId: scheduleProject(ctx) },
        BY,
      );
      const one = oneStep(w)!;
      return `scheduled ${w.id} "${w.name}" on ${modelId}: ${describeTrigger(one.trigger.config)}, first run ${w.nextRunAt}`;
    },
  }),
  schedule_delete: tool({
    description: 'Delete a schedule (its chats stay).',
    input: z.object({ id: z.string() }),
    run: ({ id }, ctx) => {
      const w = ctx.workflows.get(id);
      if (w.projectId !== null && w.projectId !== scheduleProject(ctx)) throw new Error(`no schedule ${id} in this project`);
      if (!oneStep(w)) throw new Error(`${id} is a workflow of several steps: Master deletes it in Workflows`);
      ctx.workflows.remove(id, BY);
      return `schedule ${id} deleted`;
    },
  }),
} satisfies Record<string, TeamTool<z.ZodType>>;

/** Where this chat's schedules live: its project, or global for a free chat. */
function scheduleProject(ctx: TeamToolContext): string | null {
  const p = viewOf(ctx).projectId;
  return p === FREE_PROJECT ? null : p;
}

export function teamToolSpecs(): ToolSpec[] {
  return specsOf(TEAM_TOOLS);
}

export const isTeamTool = (name: string) => currentToolName(name) in TEAM_TOOLS;

export function runTeamTool(name: string, input: unknown, ctx: TeamToolContext): { output: string; isError: boolean } {
  const t = (TEAM_TOOLS as Record<string, TeamTool<z.ZodType>>)[currentToolName(name)]!;
  const parsed = t.input.safeParse(input);
  if (!parsed.success) return { output: `invalid input for ${name}: ${parsed.error.message}`, isError: true };
  try {
    return { output: t.run(parsed.data, ctx), isError: false };
  } catch (e) {
    return { output: e instanceof Error ? e.message : String(e), isError: true };
  }
}
