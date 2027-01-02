/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Budget, Hold } from './app/limit-holds.ts'
import type { ProviderCooldown, StoppedWork } from './core/model.ts'
import type { Retry } from './sources/github.ts'
import type { MeterEntry } from './app/ticket-meter.ts'
import type { LivePage } from './app/live-page.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /**
     * The built-in text of a prompt part an override was edited from, or the default a team section was saved against, by its
     * `base`, which shows what an upgrade changed.
     */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID, and the latest model provider cooldown, whose later ones belong to the same outage until a day passed or a call succeeded. */
  runtime: { masterId: record<string>('master-id'), modelCooldown: record<ProviderCooldown>('model-cooldown') },
  /** Limit holds: the model routes and GitHub tokens whose latest call failed a shared limit, until a probe works or a person resumes them. */
  limits: { holds: record<Hold[]>('limit-holds') },
  /** Ticket meter keys: what each metered Ticket asked the gateway for, until its key ended (`TicketMeters`). */
  meters: { ticket: family<MeterEntry, [ticket: string]>('ticket-meter:') },
  /** Live pages: the last page each Ticket's page command printed, which stays after the Ticket ended (`LivePages`). */
  livePages: { last: family<LivePage, [ticket: string]>('live-page:') },
  /**
   * Executor: what a host stop ended of each ticket's worker (#249), from that stop until the next launch resumes its subagents;
   * the cursor of each open ticket's wake command, up to which its lines were routed or kept; the newest lines for the worker
   * a look kept while the worker could not hear them yet, with how many older lines were left out and the page footer;
   * lines already told while the cursor could not be stored, and outstanding writer acknowledgements with their deadlines.
   */
  executor: { stopped: family<StoppedWork, [ticket: string]>('stopped-work:'), wakeCursor: family<string, [ticket: string]>('wake-cursor:'),
    wakeHeld: family<{ lines: string[]; older?: number; footer?: string }, [ticket: string]>('wake-held:'),
    wakeTold: family<[string, number][], [ticket: string]>('wake-told:'),
    wakeSubmits: family<{ sender: string; run: string; until: number }[], [ticket: string]>('wake-submits:') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; per-PR CI fingerprint, revision, reported failing
   * checks, and the last head whose checks finished (`revision` counts reported CI changes so each produces a distinct Trigger
   * ID); when each own PR was last swept; when open assignments
   * and review requests were last reconciled; and the state of the declared review and merge workflow.
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number; failures?: string[]; finished?: string }, [number: number]>('github-ci:'),
    sweep: family<string, [number: number]>('github-sweep:'), reconcile: record<string>('github-reconcile'),
    /** The declared workflow: the head each PR's reviewer was requested on and its merge tried at, and merges whose Issues await closing. */
    flowReview: family<string, [number: number]>('github-flow-review:'), flowMerge: family<string, [number: number]>('github-flow-merge:'),
    flowClose: record<Record<string, { sha: string; issues: number[] }>>('github-flow-close'),
    /** Each token's budget from its latest response (`started` names the token's linking, so a new token starts a new budget). */
    budgets: record<{ login: string; started: number; budget: Budget }[]>('github-budgets') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
