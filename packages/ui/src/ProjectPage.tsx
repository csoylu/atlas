import { useEffect, useRef, useState } from 'react';
import type { Agent, Card, Memory, MemoryKind, Model, Project, ProjectFile, RepoCheck, SecretInfo, Workflow } from '@atlas/shared';
import { api } from './api.ts';
import { HeaderActions, Icon } from './ScreenHeader.tsx';
import { SetRow, SetRows, SetSec } from './SettingsKit.tsx';
import { friendlyModel } from './modelNames.ts';
import { ProjectTeam } from './ProjectsPage.tsx';
import { nodeTitle, relative } from './workflowView.ts';

/**
 * A project's page (#559, Atlas v2 mockup §2, decision 2a): the brief every chat in it starts from. Instructions,
 * default model, repo, files, memory, secrets, then its workflows. Opened by the project's name in the sidebar, at
 * #/project/<id>; it replaced Settings → Projects. Everything starts blank. Below the brief, until named agents go
 * (Atlas v2 task 4): the name, lead, members and Archive (ProjectTeam).
 */
export function ProjectPage(props: {
  project: Project;
  agents: Agent[];
  cards: Card[];
  workflows: Workflow[];
  models: Model[];
  onNewChat(p: Project): void;
  onError(e: unknown): void;
}) {
  const { project: p, onError } = props;
  const archived = p.status === 'archived';
  return (
    <div className="settings-main settings-view proj-page">
      <HeaderActions>
        {!archived && (
          <button type="button" className="btn primary" onClick={() => props.onNewChat(p)}>
            <Icon.plus />
            New chat
          </button>
        )}
      </HeaderActions>
      <div className="setb">
        {archived && (
          <div className="pj-note">
            <b>{p.name} is archived.</b> Its tasks, chats and artifacts are read-only; « Archived » in the project filter shows them.{' '}
            <button type="button" className="linklike" onClick={() => api.restoreProject(p.id).catch(onError)}>
              Restore {p.name}
            </button>
          </div>
        )}
        <SetSec first label={`${p.name}'s brief`}>
          <SetRows>
            <Instructions project={p} disabled={archived} onError={onError} />
            <DefaultModel project={p} models={props.models} disabled={archived} onError={onError} />
            <RepoRow project={p} disabled={archived} onError={onError} />
            <FilesRow project={p} disabled={archived} onError={onError} />
            <MemoryRow project={p} disabled={archived} onError={onError} />
            <SecretsRow project={p} disabled={archived} onError={onError} />
          </SetRows>
        </SetSec>
        <SetSec title="Workflows" help={p.repo ? 'PR settings (which model reviews, how a PR merges) live in the Review workflow.' : undefined}>
          <ProjectWorkflows project={p} workflows={props.workflows} />
        </SetSec>
        <ProjectTeam key={p.id} project={p} agents={props.agents} cards={props.cards} workflows={props.workflows} onError={onError} />
      </div>
    </div>
  );
}

/** Free text added to the prompt of every run in the project; saved when the field loses focus. */
function Instructions({ project: p, disabled, onError }: { project: Project; disabled: boolean; onError(e: unknown): void }) {
  const [text, setText] = useState(p.instructions);
  const [saved, setSaved] = useState(false);
  // undefined: checking; null: GitHub couldn't be asked (the help then doesn't say what it found).
  const [found, setFound] = useState<RepoCheck | null | undefined>(undefined);
  useEffect(() => setText(p.instructions), [p.id, p.instructions]);
  useEffect(() => {
    setFound(undefined);
    if (p.repo) api.repoCheck(p.repo).then((c) => setFound(c.found ? c : null), () => setFound(null));
  }, [p.repo]);
  const save = () => {
    if (text.trim() === p.instructions) return;
    api.updateProject(p.id, { instructions: text }).then(() => setSaved(true), onError);
  };
  const placeholder = p.repo
    ? "e.g. « A client's back office. PRs open as drafts. Never touch prod without asking. »"
    : 'e.g. « Four houses: buying the land, then building. Keep every quote and invoice in the files. Ask before you contact anyone. »';
  return (
    <SetRow
      label="Instructions"
      htmlFor="pp-instructions"
      help={
        <>
          Every chat in {p.name} starts with them.
          {p.repo && (
            <>
              {" The repo's AGENTS.md or CLAUDE.md is read too" + (found === null ? '.' : ': ')}
              {found === null ? null : found === undefined ? (
                'checking…'
              ) : found.instructions.length ? (
                <span className="pp-found">
                  {found.instructions.join(' and ')} found on {found.defaultBranch ?? 'main'}.
                </span>
              ) : (
                'none at the repo root yet.'
              )}
            </>
          )}
          {saved && text.trim() === p.instructions && <span className="pp-saved"> Saved.</span>}
        </>
      }
    >
      <textarea
        id="pp-instructions"
        rows={3}
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => (setText(e.target.value), setSaved(false))}
        onBlur={save}
      />
    </SetRow>
  );
}

function DefaultModel({ project: p, models, disabled, onError }: { project: Project; models: Model[]; disabled: boolean; onError(e: unknown): void }) {
  const missing = p.defaultModel && !models.some((m) => m.id === p.defaultModel);
  return (
    <SetRow label="Default model" help="New chats here start on it; a chat can switch.">
      <select
        aria-label="Default model"
        className={p.defaultModel ? 'mono' : 'pp-unset'}
        value={p.defaultModel ?? ''}
        disabled={disabled}
        onChange={(e) => api.updateProject(p.id, { defaultModel: e.target.value || null }).catch(onError)}
      >
        <option value="">Not set: the app's default</option>
        {missing && <option value={p.defaultModel!}>{p.defaultModel} (missing)</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {friendlyModel(m.name)} · {m.id}
          </option>
        ))}
      </select>
    </SetRow>
  );
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Optional, fixed once set (as before #559): a project with a repo gets a worktree per chat. */
function RepoRow({ project: p, disabled, onError }: { project: Project; disabled: boolean; onError(e: unknown): void }) {
  const [repo, setRepo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (p.repo) {
    const cloned = p.members.some((m) => m.cloneState === 'ready');
    return (
      <SetRow label="Repo" help="Set when the project was made.">
        <a className="set-val mono pp-repo" href={`https://github.com/${p.repo}`} target="_blank" rel="noreferrer">
          {p.repo}
        </a>
        <span className="pp-sub">{cloned ? `cloned · ${p.members.find((m) => m.cloneState === 'ready')?.branch ?? 'main'}` : p.members.some((m) => m.cloneState === 'failed') ? 'clone failed' : 'cloning…'}</span>
      </SetRow>
    );
  }
  const v = repo.trim();
  const set = () => {
    if (!REPO.test(v)) return setError('owner/name, as on GitHub');
    setBusy(true);
    setError(null);
    api
      .updateProject(p.id, { repo: v })
      .catch((e: unknown) => (e instanceof Error ? setError(e.message) : onError(e)))
      .finally(() => setBusy(false));
  };
  return (
    <SetRow label="Repo" help={error ?? 'Optional. With one, each chat gets its own worktree and can open PRs.'}>
      <form
        className="pp-inline"
        onSubmit={(e) => {
          e.preventDefault();
          set();
        }}
      >
        <input aria-label="GitHub repo" className="mono" placeholder="owner/name" value={repo} onChange={(e) => (setRepo(e.target.value), setError(null))} autoComplete="off" spellCheck={false} disabled={disabled || busy} />
        {v && (
          <button className="btn" disabled={busy}>
            Set
          </button>
        )}
      </form>
    </SetRow>
  );
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** With a repo: a worktree per chat (task 2 makes them). Without: one shared folder, filled by upload or by chats. */
function FilesRow({ project: p, disabled, onError }: { project: Project; disabled: boolean; onError(e: unknown): void }) {
  const [files, setFiles] = useState<ProjectFile[] | null>(null);
  const [busy, setBusy] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setFiles(null);
    if (!p.repo) api.projectFiles(p.id).then(setFiles, onError);
  }, [p.id, p.repo, onError]);
  if (p.repo)
    return (
      <SetRow label="Files" help="Each chat works in its own worktree, on its own branch from main.">
        <span className="set-val pp-muted">A worktree per chat, removed when the chat is archived.</span>
      </SetRow>
    );
  const add = async (list: FileList | null) => {
    if (!list?.length) return;
    setBusy(true);
    try {
      const ids = [];
      for (const f of Array.from(list)) ids.push((await api.uploadFile(null, f).done).id);
      setFiles(await api.addProjectFiles(p.id, ids));
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
      if (pick.current) pick.current.value = '';
    }
  };
  return (
    <SetRow label="Files" help={`One shared folder: every ${p.name} chat reads and writes the same files.`}>
      {files && files.length > 0 ? (
        <ul className="pp-list" aria-label={`${p.name}'s files`}>
          {files.map((f) => (
            <li key={f.path}>
              <span className="pp-li-t mono" title={f.path}>
                {f.path}
              </span>
              <span className="pp-sub">{size(f.size)}</span>
              {!disabled && (
                <button type="button" className="icon-btn" aria-label={`Remove ${f.path}`} title="Remove" onClick={() => api.removeProjectFile(p.id, f.path).then(setFiles, onError)}>
                  <Icon.x />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <span className="set-val pp-muted">
          <Icon.folder />
          {files ? 'Empty' : 'Loading…'}
        </span>
      )}
      <input ref={pick} type="file" multiple hidden onChange={(e) => void add(e.target.files)} />
      {!disabled && (
        <button type="button" className="btn" disabled={busy} onClick={() => pick.current?.click()}>
          <Icon.plus />
          {busy ? 'Adding…' : 'Add files…'}
        </button>
      )}
    </SetRow>
  );
}

const KINDS: { kind: MemoryKind; label: string }[] = [
  { kind: 'fact', label: 'Fact' },
  { kind: 'rule', label: 'Rule' },
  { kind: 'preference', label: 'Preference' },
];

/** The project's memory (scope shared, with its project): listed, added, edited and archived here. */
function MemoryRow({ project: p, disabled, onError }: { project: Project; disabled: boolean; onError(e: unknown): void }) {
  const [list, setList] = useState<Memory[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind>('fact');
  const load = () => api.memories({ scope: 'shared', project: p.id, status: 'active' }).then(setList, onError);
  useEffect(() => {
    setList(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id]);
  const close = () => (setAdding(false), setEditing(null), setText(''));
  const save = () => {
    const t = text.trim();
    if (!t) return;
    const done = editing !== null ? api.updateMemory(editing, { text: t }) : api.addMemory({ kind, scope: 'shared', projectId: p.id, text: t });
    done.then(() => (close(), load()), onError);
  };
  const editor = (
    <form
      className="pp-mem-edit"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <textarea aria-label="Memory" rows={2} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={`Something that stays true in ${p.name}`} />
      <div className="pp-mem-acts">
        {editing === null && (
          <select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)}>
            {KINDS.map((k) => (
              <option key={k.kind} value={k.kind}>
                {k.label}
              </option>
            ))}
          </select>
        )}
        <span className="head-sp" />
        <button type="button" className="btn ghost" onClick={close}>
          Cancel
        </button>
        <button className="btn primary" disabled={!text.trim()}>
          Save
        </button>
      </div>
    </form>
  );
  return (
    <SetRow label="Memory" help={`What stays true in ${p.name}. Chats save it; you can edit it.`}>
      {list && list.length > 0 ? (
        <ul className="pp-list" aria-label={`${p.name}'s memory`}>
          {list.map((m) =>
            editing === m.id ? (
              <li key={m.id} className="pp-li-edit">
                {editor}
              </li>
            ) : (
              <li key={m.id}>
                <span className="pp-li-t" title={m.text}>
                  {m.text}
                </span>
                <span className="pp-sub">{m.kind}</span>
                {!disabled && (
                  <>
                    <button type="button" className="icon-btn" aria-label="Edit" title="Edit" onClick={() => (setAdding(false), setEditing(m.id), setText(m.text))}>
                      <Icon.edit />
                    </button>
                    <button type="button" className="icon-btn" aria-label="Archive" title="Archive" onClick={() => api.updateMemory(m.id, { status: 'archived' }).then(load, onError)}>
                      <Icon.archive />
                    </button>
                  </>
                )}
              </li>
            ),
          )}
        </ul>
      ) : (
        !adding && <span className="set-val pp-muted">{list ? 'No memories yet.' : 'Loading…'}</span>
      )}
      {adding ? (
        editor
      ) : (
        !disabled &&
        editing === null && (
          <button type="button" className="btn" onClick={() => (setAdding(true), setText(''))}>
            <Icon.plus />
            Add
          </button>
        )
      )}
    </SetRow>
  );
}

/**
 * Secrets granted to the project: every run in it gets them as env vars. « Grant a secret… » picks from the store:
 * global secrets (one can go to several projects, like GH_TOKEN) and the project's own (a client's keys).
 */
function SecretsRow({ project: p, disabled, onError }: { project: Project; disabled: boolean; onError(e: unknown): void }) {
  const [store, setStore] = useState<SecretInfo[] | null>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    if (picking && !store) api.secrets().then((l) => setStore(l.secrets), onError);
  }, [picking, store, onError]);
  const grantable = (store ?? []).filter((s) => s.kind === 'agent' && (s.project === null || s.project === p.id) && !p.secrets.includes(s.name));
  return (
    <SetRow label="Secrets" help={`Only ${p.name}'s chats get them, as env vars.`}>
      {p.secrets.length ? (
        <ul className="pp-list" aria-label={`Secrets granted to ${p.name}`}>
          {p.secrets.map((name) => (
            <li key={name}>
              <span className="pp-li-t mono">{name}</span>
              {!disabled && (
                <button type="button" className="icon-btn" aria-label={`Take ${name} back`} title="Take it back" onClick={() => api.revokeProjectSecret(p.id, name).catch(onError)}>
                  <Icon.x />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <span className="set-val pp-muted">None granted.</span>
      )}
      {!disabled &&
        (picking ? (
          <span className="pp-inline">
            <select
              aria-label="Secret to grant"
              autoFocus
              value=""
              onChange={(e) => {
                if (!e.target.value) return;
                api.grantProjectSecret(p.id, e.target.value).then(() => (setPicking(false), setStore(null)), onError);
              }}
            >
              <option value="">{store === null ? 'Loading…' : grantable.length ? 'Pick a secret' : 'No secret to grant: add one in Settings → Secrets'}</option>
              {grantable.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}
                  {s.description ? ' · ' + s.description : ''}
                </option>
              ))}
            </select>
            <button type="button" className="btn ghost" onClick={() => setPicking(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="btn" onClick={() => setPicking(true)}>
            <Icon.plus />
            Grant a secret…
          </button>
        ))}
    </SetRow>
  );
}

/** The project's workflows, each a link to its canvas; Review first, with its state (PR settings live there, task 3). */
function ProjectWorkflows({ project: p, workflows }: { project: Project; workflows: Workflow[] }) {
  const mine = workflows.filter((w) => w.projectId === p.id).sort((a, b) => Number(b.origin === 'review') - Number(a.origin === 'review') || a.name.localeCompare(b.name));
  return (
    <div className="model-list">
      {mine.map((w) => {
        const trig = w.nodes.find((n) => n.kind === 'trigger');
        const timed = trig?.kind === 'trigger' && trig.config.kind === 'time';
        return (
        <a key={w.id} className="model-row pp-wfrow" href={'#/workflows/' + encodeURIComponent(w.id)}>
          <span className={'wf-ico ' + (timed ? 'trig-time' : 'trigger')}>{timed ? <Icon.clock /> : <Icon.workflows />}</span>
          <div className="model-main">
            <div className="model-title">
              {w.name}
              <span className={'badge' + (w.enabled ? ' ok' : ' warn')}>{w.enabled ? 'on' : 'off'}</span>
            </div>
            <div className="model-detail">
              <span>{w.lastError ?? (w.origin === 'review' ? 'When a PR asks for review. Pick the review model and how PRs merge.' : [trig ? nodeTitle(trig) : '', lastRun(w)].filter(Boolean).join(' · '))}</span>
            </div>
          </div>
          <span className="btn">{w.origin === 'review' && !w.enabled ? 'Set up' : 'Open'}</span>
        </a>
        );
      })}
      <a className="model-row add pp-add" href="#/workflows">
        <Icon.plus />
        New workflow
      </a>
    </div>
  );
}

const lastRun = (w: Workflow) => (w.lastRun ? `last run ${relative(w.lastRun.startedAt)}` : 'not run yet');
