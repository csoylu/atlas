import { z } from 'zod';

/**
 * Projects (#213, design §17): what Master works on (a repo or not), with its own chats, artifacts, workflows, memory
 * and secrets (Atlas v2, #562: no named agents, no members).
 */

/** The hues Atlas picks a new project's colour from (the first unused one), in order. Editable afterwards. */
export const PROJECT_HUES = [212, 145, 25, 280, 335, 50, 180, 0] as const;

/** GitHub `owner/name`. */
export const RepoName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, 'a GitHub repo is owner/name');

/**
 * Internet access of a workspace (#298 §2): `on` = everything, `hosts` = only the allowed hosts (through the engine's
 * proxy), `off` = nothing but the workspace's own localhost. Applies to chats' commands in the sandbox and to web_fetch;
 * `web_search` is not offered when off. Model calls, PR polling, clones and updates are the engine's: never limited.
 */
export const NetworkLevel = z.enum(['on', 'hosts', 'off']);
export type NetworkLevel = z.infer<typeof NetworkLevel>;

/** An allowed host: `github.com`, or `*.npmjs.org` (the domain and every subdomain). Lower case, no scheme, port or path. */
export const HostRule = z
  .string()
  .trim()
  .toLowerCase()
  .transform((s) => s.replace(/\.$/, ''))
  .refine((s) => /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(s) && s.length <= 253, {
    message: 'an allowed host is a name like github.com or *.npmjs.org (no scheme, port or path)',
  });
/** `host` matches a rule `host` exactly, or `*.suffix` for the suffix itself and every subdomain of it. */
export function hostAllowed(host: string, rules: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
  return rules.some((r) => (r.startsWith('*.') ? h === r.slice(2) || h.endsWith(r.slice(1)) : h === r));
}
export const HostRules = z.array(HostRule).max(500).transform((l) => [...new Set(l)]);

/** GET /api/projects/:id/refusals: hosts the allow-list refused (what « Allow » offers). Newest first. */
export interface NetworkRefusal {
  agentId: string;
  host: string;
  count: number;
  lastAt: string;
}

/**
 * GET /api/projects/:id/pending (#308): background commands of a workspace still running on an older level (they keep
 * their sandbox until they end). `level` = the one they started with.
 */
export interface NetworkPending {
  agentId: string;
  level: NetworkLevel;
  count: number;
}

/** A workspace kept from a named agent (#214, #562): on disk until Master deletes it; its artifacts stay in the Library. */
export interface KeptWorkspace {
  /** The old agent's name (its folder's name). */
  agentId: string;
  path: string;
  /** That agent's own workdir: never deleted from Atlas. */
  home: boolean;
  keptAt: string;
}

export interface Project {
  id: string;
  name: string;
  /** GitHub owner/name, fixed once set; null = no repo. */
  repo: string | null;
  /**
   * PR validation gate (#216): the CI check that must be green on a PR's head before QA validates it; null = every
   * check run on the head green. Atlas: « test ». A repo's own rules (Atlas's changelog entry) run in its CI (#238).
   */
  ciJob: string | null;
  /** Internet level of its chats (#298 §2), default `on`. */
  network: NetworkLevel;
  /** Allowed hosts when the level is `hosts`. */
  allowedHosts: string[];
  /** Hue 0-359 of its mark. */
  colour: number;
  status: 'active' | 'archived';
  createdAt: string;
  archivedAt: string | null;
  /** Workspaces kept from named agents, still on disk. */
  kept: KeptWorkspace[];
  /** #559: free text added to the prompt of every run in the project ('' = none). */
  instructions: string;
  /** #559: the model a chat with no model of its own uses; null = the app's default. */
  defaultModel: string | null;
  /**
   * #559: a project without a repo has one shared folder (absolute path) its chats work in; null with a repo (each
   * chat gets its own worktree).
   */
  filesDir: string | null;
  /** #559: the secrets granted to the project (names): every run in it gets them as env vars. */
  secrets: string[];
  /** The default project: what an artifact gets when no project is given (the oldest active one). */
  isDefault: boolean;
}

/** A CI check name; empty = any (every check green). */
const CiJob = z
  .string()
  .trim()
  .max(100)
  .transform((s) => s || null)
  .nullable();

export const CreateProject = z.object({
  name: z.string().trim().min(1).max(60),
  repo: RepoName.nullable().default(null),
  ciJob: CiJob.default(null),
  /** omitted = the first unused hue of PROJECT_HUES. */
  colour: z.number().int().min(0).max(359).optional(),
});
export type CreateProject = z.input<typeof CreateProject>;

/** The longest project instructions (#559): they go in every run's prompt. */
export const PROJECT_INSTRUCTIONS_MAX = 20_000;

/** PATCH /api/projects/:id. The repo is fixed once its chats' checkout exists: giving another one is refused. */
export const UpdateProject = z
  .object({
    name: z.string().trim().min(1).max(60),
    repo: RepoName.nullable(),
    ciJob: CiJob,
    colour: z.number().int().min(0).max(359),
    /** Internet level of its chats (#298 §2); applies from the next command. */
    network: NetworkLevel,
    allowedHosts: HostRules,
    /** #559: free text every run in the project starts with; '' = none. */
    instructions: z.string().max(PROJECT_INSTRUCTIONS_MAX),
    /** #559: the model of a chat with no model of its own; null = the app's default. */
    defaultModel: z.string().min(1).nullable(),
  })
  .partial();
export type UpdateProject = z.input<typeof UpdateProject>;

/** GET /api/projects/repo-check?repo=owner/name: what the New project form shows under the repo field. */
export interface RepoCheck {
  repo: string;
  /** Readable with Master's GitHub login (gh). */
  found: boolean;
  private: boolean | null;
  defaultBranch: string | null;
  /** Instruction files at the root of the default branch (CLAUDE.md, AGENTS.md). */
  instructions: string[];
  /** Why it was not found (gh's message), when found is false. */
  error: string | null;
}

/** GET /api/projects/:id/files (#559): the shared folder's files of a project without a repo, newest first. */
export interface ProjectFile {
  /** Path inside the folder, with / separators. */
  path: string;
  size: number;
  modifiedAt: string;
}
