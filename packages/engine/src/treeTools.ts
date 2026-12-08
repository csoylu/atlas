import { z } from 'zod';
import { currentToolName } from '@atlas/shared';
import type { Children } from './children.ts';
import { MAX_DEPTH } from './children.ts';
import type { ToolSpec } from './providers/types.ts';
import { specsOf } from './toolSpec.ts';

/** The chat tree's tools (#542): agent_run in any direct chat above the depth limit, message_parent in a child. */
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
} satisfies Record<string, TreeTool<z.ZodType>>;

/** The tree tools a chat offers: agent_run above the depth limit, message_parent in a child. Tasks: none (phase 1). */
export function treeToolSpecs(o: { direct: boolean; depth: number; child: boolean }): ToolSpec[] {
  if (!o.direct) return [];
  const all = specsOf(TREE_TOOLS);
  return all.filter((t) => (t.name === 'agent_run' ? o.depth < MAX_DEPTH : o.child));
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
