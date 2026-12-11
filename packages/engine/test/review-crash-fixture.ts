import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ContentBlock } from '@atlas/shared';
import type { ModelRequest, ModelResponse, OnDelta, Provider } from '../src/providers/types.ts';
import type { GhPr } from '../src/prs.ts';

/**
 * review-crash.test.ts (#549): a fake GitHub kept in a file of the data folder (it outlives each SIGKILLed engine, as
 * GitHub does), and a provider that plays the reviewer (the review chat: pr_validate ok once per review chat, then a line) and
 * the builder chat (one line).
 */
export const REPO = 'csoylu/atlas';
/** Each PR's head commit, from its number (hex). */
export const headOf = (n: number) => 'abc' + n.toString(16).padStart(10, '0');

interface State {
  prs: Record<string, GhPr>;
  merges: string[];
}

export function fileGitHub(dataDir: string) {
  const file = join(dataDir, 'github.json');
  const load = (): State => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as State) : { prs: {}, merges: [] });
  const save = (s: State) => {
    writeFileSync(file + '.tmp', JSON.stringify(s));
    renameSync(file + '.tmp', file); // a kill never leaves half a file
  };
  const open = (n: number) => {
    const s = load();
    s.prs[n] = { state: 'open', mergeSha: null, headSha: headOf(n), branch: `feat/${n}`, base: 'main', mergeable: true, ci: 'success', qa: null, qaDescription: null };
    save(s);
  };
  const read = async (repo: string, n: number): Promise<GhPr> => {
    const pr = load().prs[n];
    if (repo !== REPO || !pr) throw new Error(`gh: no PR ${repo}#${n}`);
    return { ...pr };
  };
  const gh = async (args: string[]): Promise<string> => {
    const path = args[1]!;
    const m = path.match(/^repos\/csoylu\/atlas\/(?:pulls|commits|statuses)\/([^/]+)/);
    const s = load();
    const byNumber = (x: string) => s.prs[Number(x)];
    if (/\/pulls\/\d+$/.test(path)) {
      const pr = byNumber(m![1]!)!;
      return JSON.stringify({ state: pr.state === 'open' ? 'open' : 'closed', merged: pr.state === 'merged', draft: false, mergeable: pr.mergeable, base: { ref: 'main', repo: { full_name: REPO, default_branch: 'main' } }, head: { sha: pr.headSha, ref: pr.branch, repo: { full_name: REPO } } });
    }
    if (path.includes('/check-runs')) return JSON.stringify({ check_runs: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://ci/1' }] });
    if (path.includes('/statuses/')) {
      const state = args.find((a) => a.startsWith('state='))?.slice(6);
      const sha = path.split('/').at(-1);
      for (const pr of Object.values(s.prs)) if (pr.headSha === sha && (state === 'success' || state === 'failure')) pr.qa = state;
      save(s);
      return '{}';
    }
    if (path.endsWith('/merge')) {
      const n = path.split('/').at(-2)!;
      const pr = byNumber(n)!;
      if (pr.state !== 'open') throw new Error('gh: HTTP 405: Pull Request is not mergeable');
      pr.state = 'merged';
      pr.mergeSha = 'e96a8e2ffff';
      s.merges.push(n);
      save(s);
      return JSON.stringify({ sha: 'e96a8e2ffff', merged: true });
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  return { open, read, gh, merges: () => load().merges, state: load };
}

export class ReviewProvider implements Provider {
  async complete(req: ModelRequest, onText: OnDelta, signal: AbortSignal): Promise<ModelResponse> {
    await new Promise((r) => setTimeout(r, 150));
    signal.throwIfAborted();
    const blocks = req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text' as const, text: m.content }]));
    // Validated: a pr_validate call that got its result. One a kill cut (INTERRUPTED, is_error) is tried again, like a model.
    const calls = new Set(blocks.flatMap((b) => (b.type === 'tool_use' && b.name === 'pr_validate' ? [b.id] : [])));
    const validated = blocks.some((b) => b.type === 'tool_result' && calls.has(b.tool_use_id) && !b.is_error);
    const reply = (content: ContentBlock[]): ModelResponse => ({ content, stopReason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input: 1, output: 1 } });
    if (req.system.includes("A review chat: the project's Review workflow opened it")) {
      if (validated) return reply([{ type: 'text', text: 'reviewed' }]);
      const pr = Number(/to review https:\/\/github\.com\/csoylu\/atlas\/pull\/(\d+)/.exec(req.system)?.[1]);
      return reply([{ type: 'tool_use', id: 'toolu_' + randomUUID().slice(0, 8), name: 'pr_validate', input: { pr, verdict: 'ok', sha: headOf(pr), merge: false, reason: 'checked' } }]);
    }
    onText('noted', 'text');
    return reply([{ type: 'text', text: 'noted' }]);
  }
}
