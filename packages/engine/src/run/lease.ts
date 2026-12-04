import type { RunKind } from '@atlas/shared';
import type { Db } from '../store/db.ts';

/** Why a loop no longer holds its run: its row was ended outside this engine's loop (#495). */
export const LEASE_LOST = 'the run was ended outside this engine (its lease was taken over)';

/** A write by a loop whose row is no longer `running` and its own (rule R4): nothing is written. */
export class LeaseLost extends Error {
  constructor(readonly runId: string) {
    super(LEASE_LOST);
  }
}

/** A run this engine's loop holds: the card is held while this entry is in `held` (rule R1). */
export interface Held {
  runId: string;
  agentId: string;
  kind: RunKind;
  ctrl: AbortController;
  /** Resolves when the loop has ended or the card was let go (release). */
  done: Promise<void>;
  /** Lets go of the card now, whatever the loop is doing (rule W2): `done` resolves. */
  release: () => void;
}

/** The loop guard's counters a resumed run goes on with (#239). */
export interface Guard {
  turns: number;
  fail_streak: number;
  repeat_streak: number;
  repeat_key: string | null;
}

export interface Claim {
  runId: string;
  cardId: string;
  agentId: string;
  kind: RunKind;
  /** The interrupted run this one resumes (rule R6): its guard counters carry over, workflows follow the link. */
  resumes: string | null;
  /** Writes of the same transaction (the kick, the card's move): a start is one transaction (rule R5). */
  with?: () => void;
}

const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();

/**
 * Runs and their leases (#496), the rules R1–R4 and R6:
 * - R1: a run row is `running` only while a loop of this engine holds it (`held`), and a loop holds a card only while
 *   its row is `running` and owned by this engine. Both directions are checked on every tick.
 * - R2: tick renews every held run; a row someone else ended aborts its loop (lost); a `running` row of this engine
 *   that no loop holds is returned at once, whatever its lease says (unheld).
 * - R3: the lease time judges only the runs of another engine. This engine's own runs are judged by `held`, never by
 *   the clock (a Mac sleep makes every lease look expired).
 * - R4: every write a loop makes goes through `tx(runId, fn)`, which first checks that its row is still `running` and
 *   owned here; a loop that lost it (a zombie, a call that ignored a stop) writes nothing.
 * - R6: a run that resumes an interrupted one names it (runs.resumes).
 */
export class Leases {
  /** Card id → the run this engine's loop holds on it. */
  readonly held = new Map<string, Held>();

  constructor(
    private db: Db,
    readonly instance: string,
    readonly leaseMs: number,
  ) {}

  /** The loop of `runId` still holds its row: `running` and owned by this engine. */
  holds(runId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND owner = ?").get(runId, this.instance);
  }

  /** Rule R4: `fn` in a transaction, only while the run's row is held; else LeaseLost and nothing is written. */
  tx<T>(runId: string, fn: () => T): T {
    return this.db.transaction(() => {
      if (!this.holds(runId)) throw new LeaseLost(runId);
      return fn();
    })();
  }

  /**
   * Rule R5 (start): the run row, its guard counters and `with` (the kick, the card's move), in one immediate
   * transaction. False if another run (of any engine) is on the card.
   */
  claim(c: Claim): boolean {
    return this.db
      .transaction(() => {
        if (this.db.prepare("SELECT 1 FROM runs WHERE card_id = ? AND status = 'running'").get(c.cardId)) return false;
        const g = c.resumes
          ? (this.db.prepare('SELECT turns, fail_streak, repeat_streak, repeat_key FROM runs WHERE id = ? AND agent_id = ?').get(c.resumes, c.agentId) as Guard | undefined)
          : undefined;
        this.db
          .prepare(
            `INSERT INTO runs (id, card_id, agent_id, kind, status, started_at, owner, lease_until, turns, fail_streak, repeat_streak, repeat_key, resumes)
             VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(c.runId, c.cardId, c.agentId, c.kind, new Date().toISOString(), this.instance, isoIn(this.leaseMs), g?.turns ?? 0, g?.fail_streak ?? 0, g?.repeat_streak ?? 0, g?.repeat_key ?? null, c.resumes);
        c.with?.();
        return true;
      })
      .immediate();
  }

  /**
   * Rule R2, one tick: renew every held run; the held runs whose row was ended behind their loop's back are returned
   * as `lost` (the caller aborts them), the `running` rows of this engine no loop holds as `unheld` (the caller closes
   * them).
   */
  tick(): { lost: [string, Held][]; unheld: string[] } {
    const held = [...this.held.entries()];
    const stmt = this.db.prepare("UPDATE runs SET lease_until = ? WHERE id = ? AND owner = ? AND status = 'running'");
    const until = isoIn(this.leaseMs);
    return this.db.transaction(() => {
      const lost = held.filter(([, h]) => stmt.run(until, h.runId, this.instance).changes === 0);
      return { lost, unheld: this.unheld() };
    })();
  }

  /** `running` rows owned by this engine that no loop of it holds (rule R1, the row's side). */
  unheld(): string[] {
    const live = new Set([...this.held.values()].map((h) => h.runId));
    return (this.db.prepare("SELECT id FROM runs WHERE status = 'running' AND owner = ?").pluck().all(this.instance) as string[]).filter((id) => !live.has(id));
  }

  /**
   * The `running` rows no live loop holds (rule R3): this engine's own not held, whatever their lease; another
   * engine's (or none's) only once its lease expired.
   */
  reapable(): string[] {
    const now = new Date().toISOString();
    const others = this.db
      .prepare("SELECT id FROM runs WHERE status = 'running' AND (owner IS NULL OR owner != ?) AND (lease_until IS NULL OR lease_until < ?)")
      .pluck()
      .all(this.instance, now) as string[];
    return [...this.unheld(), ...others];
  }

  /** Shutdown with a run still going: its lease expires now, so the next start resumes it at once (design §6). */
  expire(runId: string): void {
    this.db.prepare("UPDATE runs SET lease_until = ? WHERE id = ? AND owner = ? AND status = 'running'").run(new Date().toISOString(), runId, this.instance);
  }
}
