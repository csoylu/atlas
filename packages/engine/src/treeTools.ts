import { z } from 'zod';
import { currentToolName } from '@atlas/shared';
import type { Children } from './children.ts';
import { MAX_DEPTH } from './children.ts';
import type { ToolSpec } from './providers/types.ts';
import { specsOf } from './toolSpec.ts';

/** The chat tree's tools (#542, #544): agent_run in any direct chat above the depth limit; message_parent, ask_user, pr_link in a child. */
export interface TreeToolContext {
  children: Children;
  agentId: string;
  /** The chat the run is on. */
  cardId: string;
  /** The call: what it writes carries it (Children.answered). */
  toolUseId: string;
}

interface TreeTool<S extends z.ZodType> {
  description: string;
  input: S;
  run(input: z.infer<S>, ctx: TreeToolContext): string;
}
const tool = <S extends z.ZodType>(t: TreeTool<S>) => t;

export const TREE_TOOLS = {
  agent_run: tool({
    description:
      'Start a sub-agent: a child chat of this one, in its own workspace (a git worktree of the project from origin/main ' +
      'on its own branch, or its own folder), that works on `prompt` on its own and in parallel. Returns its chat id at ' +
      'once and never waits: end your turn; its result (or a question, by message_parent) arrives here as a note and ' +
      'wakes you. With `chat` (one of your sub-agents): send it `prompt` as a new message (an answer, a correction, more ' +
      `work) and wake it. Give a self-contained prompt: it sees nothing of this chat. Depth ${MAX_DEPTH} at most below ` +
      "the user's chat; a few sub-agents run per project at once, more wait in order.",
    input: z.object({
      prompt: z.string().trim().min(1),
      model: z.string().trim().min(1).optional().describe("model id; default: this chat's"),
      chat: z.string().trim().min(1).optional().describe('continue this sub-agent chat (an id agent_run returned)'),
    }),
    run: ({ prompt, model, chat }, ctx) => {
      if (chat !== undefined) {
        if (model) throw new Error('model is only for a new sub-agent: a running chat keeps its model');
        return ctx.children.send(ctx.cardId, ctx.agentId, chat, prompt, ctx.toolUseId);
      }
      return ctx.children.spawn(ctx.cardId, ctx.agentId, prompt, model, ctx.toolUseId).output;
    },
  }),
  message_parent: tool({
    description:
      'In a sub-agent chat only: leave a note in the chat that started you (a question, a report mid-way) and wake it. ' +
      'Its answer comes back here as a new message. Your final result needs no tool: end your turn with it.',
    input: z.object({ text: z.string().trim().min(1) }),
    run: ({ text }, ctx) => ctx.children.messageParent(ctx.cardId, text, ctx.toolUseId),
  }),
  ask_user: tool({
    description:
      'In a sub-agent chat only: ask the user a question that needs their decision. It shows on your card in the parent ' +
      'chat and in their Inbox, with your options as buttons (the one you recommend first) and, if given, the artifact ' +
      'to look at (its doc_… id). Then end your turn: their answer (an option, or their own words) comes back here as a ' +
      'new message and wakes you. Questions your parent chat can answer go by message_parent instead.',
    input: z.object({
      question: z.string().trim().min(1).describe('the situation and the question, in a few plain sentences'),
      options: z.array(z.string().trim().min(1).max(80)).min(2).max(4).describe('2 to 4 short answers, recommended first'),
      artifact: z.string().trim().regex(/^doc_[\w-]+$/).optional().describe('the doc_… id of an artifact to look at (a mockup, a report)'),
    }),
    run: ({ question, options, artifact }, ctx) => ctx.children.ask(ctx.cardId, question, options, artifact ?? null, ctx.toolUseId),
  }),
  pr_link: tool({
    description:
      "In a sub-agent chat or a chat of your own: link your pull request(s) to this chat (after you pushed and opened them in the project's " +
      'repo). Atlas reads their CI and QA (qa/validated) from GitHub and shows them as the proof on your result card; the ' +
      'user accepts (merges) from there once QA passed. Link again after a new push. `tests`: one line on the tests you ran.',
    input: z.object({
      prs: z.array(z.string().trim().min(1)).min(1).describe('GitHub pull request urls'),
      tests: z.string().trim().min(1).max(200).optional().describe('e.g. « 22 passed · browserTools.test.ts »'),
    }),
    run: ({ prs, tests }, ctx) => ctx.children.linkPrs(ctx.cardId, prs, tests ?? null),
  }),
} satisfies Record<string, TreeTool<z.ZodType>>;

/**
 * The tree tools a chat offers: agent_run above the depth limit; message_parent, ask_user and pr_link in a child, and
 * pr_link in a root chat without a named agent (`own`, #560: its PR goes through the project's Review workflow). Tasks:
 * none (phase 1).
 */
export function treeToolSpecs(o: { direct: boolean; depth: number; child: boolean; own?: boolean; run?: boolean }): ToolSpec[] {
  if (!o.direct) return [];
  const all = specsOf(TREE_TOOLS);
  // A workflow's run chat (#561): ask_user (Master is not reading it live); no parent to write to, no branch of its own.
  return all.filter((t) => (t.name === 'agent_run' ? o.depth < MAX_DEPTH : o.child || (t.name === 'pr_link' && !!o.own) || (t.name === 'ask_user' && !!o.run)));
}

export const isTreeTool = (name: string) => currentToolName(name) in TREE_TOOLS;

export function runTreeTool(name: string, input: unknown, ctx: TreeToolContext): { output: string; isError: boolean } {
  const t = (TREE_TOOLS as Record<string, TreeTool<z.ZodType>>)[currentToolName(name)]!;
  const parsed = t.input.safeParse(input);
  if (!parsed.success) return { output: `invalid input for ${name}: ${parsed.error.message}`, isError: true };
  try {
    return { output: t.run(parsed.data, ctx), isError: false };
  } catch (e) {
    return { output: e instanceof Error ? e.message : String(e), isError: true };
  }
}
