/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  /** `signal` is the terminating signal when the process did not exit by itself, so a caller can tell a kill from an exit. */
  constructor(message: string, readonly code?: number, readonly exitCode?: number, readonly signal?: NodeJS.Signals) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/** Buffer size for CLI output, and the largest rate-limit line a caller keeps from an included header. */
const OUTPUT_BYTES = 16 * 1024 * 1024, HEADER_CHARS = 4_000
/** How Commands reports the GitHub token's rate-limit headers, from every `gh` response, and its token. */
export interface GithubLimits {
  /** When the token in use was linked, so a budget from before that belongs to an older token; absent when unknown. */
  started?(): number | undefined
  /** The agent's GitHub login, whose token the headers describe. */
  login(): string | undefined
  /** Whether GitHub reads wait for the token of `login`, which a read checks before it runs. */
  waiting(login: string): boolean
  /**
   * The rate-limit headers of one `gh` response, with lowercase names, and the HTTP status and message of a response that
   * failed: a 401, a 429 or a secondary rate limit holds the token.
   */
  response(headers: Record<string, string | undefined>): void
}
/**
 * Error thrown by Commands when it runs a command while it is held, such as while GitHub reads wait behind a rate limit.
 * It is neither a failure of the command nor a success: the caller retries later.
 */
export class CommandHeld extends Error {}
/** The rate-limit headers (lowercase names) of every response in the text `gh --include` prints, up to `limit` characters. */
export function rateLimitHeaders(text: string, limit = HEADER_CHARS): Record<string, string> {
  // `gh` and the API print header names in lowercase; an echo of the request's own headers, which starts a line with `>`, is not one.
  const found: Record<string, string> = {}
  for (const line of text.slice(0, limit).split(/\r?\n/)) {
    const match = /^(x-ratelimit-[\w-]+|retry-after):\s*(\S+)\s*$/i.exec(line)
    if (match) found[match[1]!.toLowerCase()] = match[2]!
  }
  return found
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 * Reports the rate-limit headers of every GitHub response to `limits`, which pauses GitHub reads while a token is over its budget.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   * @param read - true for a read, which a spent GitHub budget pauses; writes always go out.
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal,
    private readonly limits?: GithubLimits, private readonly read = false) {}
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.deployment.repository }
  /** This Commands as a caller that reads: its GitHub calls wait while the token is over its budget. */
  reads(): Commands {
    return this.read || !this.limits ? this : new Commands(this.resolved, this.environment, this.signal, this.limits, true)
  }
  withSignal(signal?: AbortSignal): Commands {
    return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal]), this.limits, this.read) : this
  }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    const github = program === this.deployment.github.cli
    // A read waits while the token is held or down to the reserve kept for queued writes; a write always goes out.
    if (github && this.read && this.limits && this.limits.login() !== undefined && this.limits.waiting(this.limits.login()!)) {
      throw new CommandHeld('GitHub reads wait while the token is over its rate limit')
    }
    let stdout: string, stderr = ''
    try {
      ({ stdout, stderr } = await exec(program, args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: OUTPUT_BYTES,
        env: { ...process.env, ...this.environment, GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } }))
    } catch (error) {
      if (github) this.reported(error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '',
        error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '')
      throw commandError(error, program)
    }
    if (github) this.reported(stdout, stderr)
    return stdout
  }
  /**
   * Reports the rate-limit headers of the responses one `gh` call printed — its stdout when a caller asked for headers with
   * `--include`, and the last progress line of its stderr, which `gh` also prints when the call fails — with the HTTP
   * status and message of the response that failed, which tell a spent budget from a 401 or a secondary rate limit.
   */
  private reported(stdout: string, stderr: string): void {
    const progress = stderr.split(/\r?\n/).filter(line => /^HTTP\/|^x-ratelimit-|^retry-after:/i.test(line.trim())).join('\n\n')
    // `gh` and the API print headers in lowercase; an echo of the request's own headers, which starts a line with `>`, is not one.
    const status = [...`${progress}\n${stdout}`.matchAll(/^HTTP\/[\d.]+ (\d{3})/gm)].at(-1)?.[1]
    const blocked = /secondary rate limit|abuse detection|API rate limit exceeded/i.exec(`${progress}\n${stdout}`)?.[0]
    const headers: Record<string, string | undefined> = { ...rateLimitHeaders(progress), ...rateLimitHeaders(stdout),
      ...status ? { status } : {}, ...blocked ? { message: blocked } : {} }
    if (Object.keys(headers).length) this.limits?.response(headers)
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  /** Calls the GitHub API on the agent account rather than the repository, for its own budget, such as `rate_limit`. */
  async user<T>(schema: z.ZodType<T>, path: string): Promise<T> {
    if (/^\/|^[a-z]+:/.test(path)) throw new Error('GitHub calls are restricted to the configured repository')
    // Through `run`, so the rate-limit headers of a probe of the token's own reach the same budget as every other response.
    return schema.parse(JSON.parse(await this.run(this.deployment.github.cli, ['api', path])))
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
