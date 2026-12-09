import { z } from 'zod';
import type { ToolSpec } from './providers/types.ts';
import type { Db } from './store/db.ts';
import type { Kanban } from './kanban.ts';
import { projectRow } from './projects.ts';
import { ghBinary, ghClient, validate, type Gh } from '../../../scripts/pr/validate.mjs';
import { specsOf } from './toolSpec.ts';

/**
 * pr_validate (#216): the PR validation gate, shipped with the engine so a review chat can run it from any project's
 * workspace. It runs scripts/pr/validate.mjs's validate() in-process with the gate of the chat's project (repo and
 * required CI check: its project page). Only a review chat (« Review · PR N », #549) gets the tool, on the one PR it
 * reviews. The gate is the same for every repo: base =
 * the default branch, ok needs the reviewed head sha, no conflict, the required check green; merge pins the merge to
 * the sha. A repo's own rules (Atlas's changelog entry) are checks its CI runs on the PR (#238), never code here: an
 * installed engine never lags behind a rule changed on main.
 */
export interface PrToolContext {
  db: Db;
  kanban: Kanban;
  agentId: string;
  cardId: string;
  /** The agent's shell environment (login PATH: gh). */
  env: () => Promise<NodeJS.ProcessEnv>;
  /** Tests: a fake GitHub. */
  gh?: Gh;
}

const Validate = z
  .object({
    pr: z.number().int().positive().describe('the number of the pull request this chat reviews'),
    verdict: z.enum(['ok', 'fail']),
    sha: z.string().regex(/^[0-9a-f]{7,40}$/i, 'a commit sha').optional().describe('ok: the head commit you checked (a commit pushed since is not validated)'),
    reason: z.string().trim().min(1).describe('ok: what you checked; fail: why, written for the chat that built it (it becomes its note)'),
    merge: z.boolean().optional().describe('ok only: merge right after (default true); false sets the validation only'),
  })
  .refine((i) => i.verdict === 'fail' || i.sha, { message: 'verdict ok needs sha: the head commit you checked', path: ['sha'] })
  .refine((i) => i.verdict === 'ok' || !i.merge, { message: 'merge only goes with verdict ok', path: ['merge'] });

const SPECS = {
  pr_validate: {
    description:
      "Your verdict on the pull request this chat reviews: sets the commit status qa/validated on its head with " +
      "the gate of the project (repo, required CI check) and, for ok, merges it (merge: false to only validate). " +
      "ok is refused, with the reason, while the required CI check is not green (the repo's own rules run there), the " +
      "head moved since the sha you give, the PR conflicts with its base or is not based on the repo's default branch. " +
      'fail sends it back to the chat that built it, with your reason.',
    input: Validate,
  },
} as const;

export const isPrTool = (name: string): boolean => name in SPECS;

/**
 * A review chat (#549): the chat whose PR it reviews (its parent) and that PR's url, or null. Its verdict is on that PR
 * only, recorded in the review chat (its Review step reads it there).
 */
export function reviewOf(db: Db, chatId: string): { builder: string; url: string } | null {
  const r = db.prepare('SELECT parent_id, review_pr FROM chat_children WHERE chat_id = ? AND review_pr IS NOT NULL').get(chatId) as { parent_id: string; review_pr: string } | undefined;
  return r ? { builder: r.parent_id, url: r.review_pr } : null;
}

/** The tool, offered in a review chat only (#549). */
export function prToolSpecs(review: { url: string } | null): ToolSpec[] {
  return review?.url ? specsOf(SPECS) : [];
}

export async function runPrTool(name: string, input: unknown, ctx: PrToolContext): Promise<{ output: string; isError: boolean }> {
  try {
    if (name !== 'pr_validate') throw new Error(`unknown tool ${name}`);
    const parsed = Validate.safeParse(input);
    if (!parsed.success) return { output: `invalid input for pr_validate: ${parsed.error.issues.map((i) => i.message).join('; ')}`, isError: true };
    const i = parsed.data;
    const here = ctx.kanban.get(ctx.cardId);
    // A review chat (#549): the verdict is on its builder chat's PR, that one only.
    const review = reviewOf(ctx.db, here.id);
    if (!review) throw new Error('this chat reviews no pull request: only a review chat gives a verdict');
    const card = ctx.kanban.get(review.builder);
    const project = projectRow(ctx.db, card.projectId);
    if (!project.repo) throw new Error(`project ${project.name} has no GitHub repo: set it on its project page`);
    const pr = card.prs.find((p) => p.number === i.pr && p.repo.toLowerCase() === project.repo!.toLowerCase() && p.url === review.url);
    if (!pr) throw new Error(`this chat reviews ${review.url} only`);

    const env = await ctx.env();
    const gh = ctx.gh ?? ghClient({ bin: ghBinary(), env });
    const verdict = i.verdict === 'ok' ? 'success' : 'failure';
    const out = await validate(
      { pr: pr.number, verdict, sha: i.sha ?? null, as: ctx.agentId, reason: i.reason, merge: verdict === 'success' && i.merge !== false, base: null, repo: project.repo, ciJob: project.ci_job },
      gh,
    );
    // The verdict, in the chat's history: the workflow's review step takes its exit from it (#273).
    ctx.kanban.event(here.id, 'pr_verdict', { by: ctx.agentId, verdict: i.verdict, pr: pr.number, sha: i.sha ?? null, reason: i.reason });
    return { output: out.join('\n'), isError: false };
  } catch (e) {
    return { output: e instanceof Error ? e.message : String(e), isError: true };
  }
}
