/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, basename, join, resolve } from 'node:path'
import type { SubprocessOutcome, SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Variable a worker shim exports before running the real command; a shim that starts with it set refuses to run. */
const SHIM_GUARD = 'DSH_SUPERAGENT_IN_SHIM'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli)} auth git-credential`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; `agentIdentity` sets them once the agent account is known.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/**
 * Returns git identity variables that make the agent account the author and committer of every worker commit.
 * `git commit --author` still names another author; the committer stays the agent account.
 * @param github - The resolved agent account.
 * @returns `GIT_AUTHOR_*` and `GIT_COMMITTER_*` set to the account login and its no-reply email.
 */
export function agentIdentity(github: Pick<Deployment['github'], 'login' | 'noreply'>): Record<string, string> {
  return { GIT_AUTHOR_NAME: github.login, GIT_AUTHOR_EMAIL: github.noreply, GIT_COMMITTER_NAME: github.login, GIT_COMMITTER_EMAIL: github.noreply }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split('\n', 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Ends the body of every comment and review a worker posts through `gh`, so the GitHub Source skips it as agent output when the
 * agent shares a person's account. Outbound replies carry `dsh-superagent:<message id>` instead.
 */
export const WORKER_MARKER = '<!-- dsh-superagent:worker -->'
/**
 * Shell lines that append {@link WORKER_MARKER} to:
 * - the body of `gh pr review`, `gh pr comment` and `gh issue comment`, given by `-b`, `--body` or `--body=`, or by `-F`,
 *   `--body-file` or `--body-file=` (read here and passed as `--body`);
 * - the comment of `gh issue close`, `gh issue reopen`, `gh pr close` and `gh pr reopen`, given by `-c`, `--comment` or `--comment=`;
 * - a `body=` or `comments[][body]=` field of `gh api`, given by `-f`, `--raw-field`, `-F` or `--field`, separate or attached
 *   (`-F body=@file` is read here).
 * Short options also take their value attached, as in `-bText`. A `gh pr review` without a body, such as `--approve`, gets
 * the marker as its body. A body file that cannot be read stops the command, and so does a body or comment that is only `@`
 * and a file name, such as `--body @/tmp/reply.md`, which gh would post as that text. The subcommand is found past the
 * global `-R`/`--repo`/`--hostname` flags, so `gh -R o/r pr comment` is marked too.
 */
const markWrites = [
  `mark=${shellQuote(WORKER_MARKER)}`,
  `marked() { if [ -n "$1" ]; then printf '%s\\n\\n%s' "$1" "$mark"; else printf '%s' "$mark"; fi; }`,
  // gh posts `--body @file` as the text `@file`; a body that is only `@` and a path names a file the worker meant to post.
  // This runs before the body is marked, and on a file's text before it is marked, so both forms are refused.
  'check() {',
  '  case "$1" in *[[:space:]]*) ;; @/*|@.*|@~*|@*.md|@*.txt)',
  `    printf 'gh: the body is only the file name %s; pass the file with --body-file, or with -F body=%s in gh api.\\n' "\${1#@}" "$1" >&2; exit 1;;`,
  '  esac',
  '}',
  // `field <field|raw> <name=value>` prints the argument with a body field's value marked; `-F` reads a value of `@file`.
  'field() {',
  '  name=${2%%=*}; value=${2#*=}',
  `  case "$2:$name" in *=*:body|*=*:'comments[][body]') ;; *) printf '%s' "$2"; return;; esac`,
  '  case "$1:$value" in field:@*) from=$value; value=$(cat -- "${value#@}") || return 1;; esac',
  '  case "$1" in field:@*) check "$from";; *) check "$value";; esac',
  '  value=$(marked "$value") || return 1',
  `  printf '%s=%s' "$name" "$value"`,
  '}',
  // The subcommand is the first two non-flag words; `gh` accepts its global flags before and between them, and the
  // value of `-R`/`--repo`/`--hostname` is skipped so a repo named `pr` cannot pose as the subcommand.
  'skip=; sub1=; sub2=',
  'for arg in "$@"; do',
  '  if [ -n "$skip" ]; then skip=; continue; fi',
  '  case "$arg" in',
  '    -R|--repo|--hostname) skip=1;;',
  '    -*) ;;',
  '    *) if [ -z "$sub1" ]; then sub1=$arg; else sub2=$arg; break; fi;;',
  '  esac',
  'done',
  'case "$sub1 $sub2" in',
  "  'pr review'|'pr comment'|'issue comment') mode=$sub2;;",
  "  'pr close'|'pr reopen'|'issue close'|'issue reopen') mode=close;;",
  '  api\\ *) mode=api;;',
  '  *) mode=;;',
  'esac',
  'if [ -n "$mode" ]; then',
  '  n=$#; pending=; seen=',
  '  while [ "$n" -gt 0 ]; do',
  '    arg=$1; shift; n=$((n - 1))',
  '    if [ -n "$pending" ]; then',
  '      case "$pending:$arg" in',
  '        body:*) check "$arg"; arg=$(marked "$arg");;',
  '        file:*) text=$(cat -- "$arg") || exit 1; set -- "$@" --body; check "$text"; arg=$(marked "$text");;',
  '        field:*|raw:*) arg=$(field "$pending" "$arg") || exit 1;;',
  '      esac',
  '      pending=',
  '    else',
  '      case "$mode:$arg" in',
  '        review:-b|review:--body|comment:-b|comment:--body|close:-c|close:--comment) pending=body; seen=1;;',
  '        review:-F|review:--body-file|comment:-F|comment:--body-file) pending=file; seen=1; continue;;',
  '        review:--body=*) check "\${arg#--body=}"; arg="--body=$(marked "\${arg#--body=}")"; seen=1;;',
  '        comment:--body=*) check "\${arg#--body=}"; arg="--body=$(marked "\${arg#--body=}")"; seen=1;;',
  '        review:-b?*|comment:-b?*) check "\${arg#-b}"; arg="-b$(marked "\${arg#-b}")"; seen=1;;',
  '        close:--comment=*) check "\${arg#--comment=}"; arg="--comment=$(marked "\${arg#--comment=}")";;',
  '        close:-c?*) check "\${arg#-c}"; arg="-c$(marked "\${arg#-c}")";;',
  `        review:--body-file=*|comment:--body-file=*) text=$(cat -- "\${arg#--body-file=}") || exit 1; set -- "$@" --body; check "$text"; arg=$(marked "$text"); seen=1;;`,
  `        review:-F?*|comment:-F?*) text=$(cat -- "\${arg#-F}") || exit 1; set -- "$@" --body; check "$text"; arg=$(marked "$text"); seen=1;;`,
  '        api:-F|api:--field) pending=field;;',
  '        api:-f|api:--raw-field) pending=raw;;',
  `        api:--field=*) arg="--field=$(field field "\${arg#--field=}")" || exit 1;;`,
  `        api:--raw-field=*) arg="--raw-field=$(field raw "\${arg#--raw-field=}")" || exit 1;;`,
  `        api:-F?*) arg="-F$(field field "\${arg#-F}")" || exit 1;;`,
  `        api:-f?*) arg="-f$(field raw "\${arg#-f}")" || exit 1;;`,
  '      esac',
  '    fi',
  '    set -- "$@" "$arg"',
  '  done',
  '  if [ "$mode" = review ] && [ -z "$seen" ]; then set -- "$@" --body "$mark"; fi',
  'fi',
].join('\n')

/**
 * Shell lines that refuse `gh pr review --approve` (or `-a`) when the agent account authored or committed the pull
 * request's head commit, or when a head-commit check run or commit status other than a review gate failed or still runs,
 * read with the agent's CLI, so a reviewer cannot approve its own commit or a head whose checks are not green.
 * Review gates are exempt because they wait for this approval. The command also stops when the head commit or its checks
 * cannot be read. A login GitHub could not link to the commit reads as `null` and matches no account, so such a head is not refused.
 *
 * The subcommand is found by position among the non-flag words rather than by `"$1 $2"`: `gh` accepts its global flags
 * before the subcommand (`gh -R o/r pr review 7 --approve`), so reading only the first two arguments would let an
 * approval written that way reach the CLI unguarded. Flags that take a value are skipped with their value, so a repo or
 * body that happens to read `pr` or `review` cannot pose as the subcommand.
 * @param github - The agent's CLI and login.
 * @param gates - Names of the check runs and commit statuses that wait for review approval.
 * @returns The shell lines.
 */
function refuseOwnApproval(github: Pick<Deployment['github'], 'cli' | 'login'>, gates: readonly string[]): string {
  return [
    // Walk the arguments once. `take` swallows the value of a flag that has one, so a value that reads `pr` or
    // `review` is never mistaken for the subcommand. Non-flag words are counted, not joined, so a value containing a
    // space cannot shift the positions.
    'approving=; take=; takerepo=; repo=; n=0; word1=; word2=; word3=',
    'for arg in "$@"; do',
    '  if [ -n "$take" ]; then',
    '    take=',
    '    if [ -n "$takerepo" ]; then repo=$arg; takerepo=; fi',
    '    continue',
    '  fi',
    '  case "$arg" in',
    '    -a|--approve) approving=1;;',
    '    --approve=*) approving=1;;',
    '    -R|--repo) take=1; takerepo=1;;',
    '    --repo=*) repo=${arg#--repo=};;',
    '    -R?*) repo=${arg#-R};;',
    '    --hostname|-b|--body|-F|--body-file|--hostname=*|--body=*|--body-file=*) take=1;;',
    '    -*) ;;',
    '    *) n=$((n + 1)); case $n in 1) word1=$arg;; 2) word2=$arg;; 3) word3=$arg;; esac;;',
    '  esac',
    'done',
    'if [ "$word1 $word2" = "pr review" ] && [ -n "$approving" ]; then',
    '  pr=$word3',
    `  head=$(${shellQuote(github.cli)} pr view \${pr:+"$pr"} \${repo:+--repo "$repo"} --json url,headRefOid --jq '.url + " " + .headRefOid') &&`,
    `  url=\${head% *} && path=\${url#https://*/} &&`,
    `  authors=$(${shellQuote(github.cli)} api "repos/\${path%/pull/*}/commits/\${head##* }" --jq '.author.login, .committer.login') || {`,
    `    echo 'gh: could not read the author and committer of the head commit, so the approval was not sent.' >&2; exit 1; }`,
    `  if printf '%s\\n' "$authors" | tr '[:upper:]' '[:lower:]' | grep -qx ${shellQuote(github.login.toLowerCase())}; then`,
    `    echo ${shellQuote(`gh: ${github.login} authored or committed the head commit of this pull request, so it does not approve it. Request changes instead, or request the review of the person who asked for the change with gh pr edit <number> --add-reviewer <login>.`)} >&2; exit 1`,
    '  fi',
    `  runs=$(${shellQuote(github.cli)} api "repos/\${path%/pull/*}/commits/\${head##* }/check-runs" --paginate --jq ${shellQuote(OPEN_CHECK_RUNS)}) &&`,
    `  statuses=$(${shellQuote(github.cli)} api "repos/\${path%/pull/*}/commits/\${head##* }/status" --paginate --jq ${shellQuote(OPEN_STATUSES)}) || {`,
    `    echo 'gh: could not read the checks of the head commit, so the approval was not sent.' >&2; exit 1; }`,
    `  open=$(printf '%s\\n%s\\n' "$runs" "$statuses" | grep -v '^$'${gates.length ? ` | grep -vxF${gates.map(gate => ` -e ${shellQuote(gate)}`).join('')}` : ''} | sort -u | paste -sd, -)`,
    '  if [ -n "$open" ]; then',
    `    echo "gh: the head commit has checks that failed or still run ($open), so the approval was not sent. Request changes that link each failing log, or wait for the checks to finish." >&2; exit 1`,
    '  fi',
    'fi',
  ].join('\n')
}

/** jq filter naming each head-commit check run that has not completed with a passing conclusion. */
const OPEN_CHECK_RUNS = '.check_runs[] | select(.status != "completed" or (.conclusion | IN("success", "neutral", "skipped") | not)) | .name'
/** jq filter naming each head-commit status context that is not `success`. */
const OPEN_STATUSES = '.statuses[] | select(.state != "success") | .context'

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory, under any spelling, from PATH before exec so wrapper scripts resolving `gh` or
 * `lark-cli` by name reach the real binary, and fails when it is reached again from the command it started.
 * @param deployment - The state directory, repository and agent CLIs.
 * @param blockedCommands - Command names that fail in worker shells.
 * @param reviewGates - Names of the check runs and commit statuses that wait for review approval, which the `gh` shim
 * does not count against an approval.
 */
export async function writeEnvironment(
  deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>, blockedCommands: readonly string[], reviewGates: readonly string[],
): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
  }
  // PATH entries are compared by physical path, so `dir/` or a symlink to `dir` is removed too. A program that puts the
  // shim directory back on PATH and runs the command again reaches a shim with SHIM_GUARD set, which fails instead of
  // starting another copy of itself.
  const withoutShims = [
    `if [ -n "\${${SHIM_GUARD}:-}" ]; then echo "$0 reached itself again through PATH; refusing to run it recursively." >&2; exit 1; fi`,
    `${SHIM_GUARD}=1`, `export ${SHIM_GUARD}`,
    `self=${shellQuote(realpathSync(dir))}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do',
    '  [ -d "$entry" ] && [ "$(cd -P -- "$entry" 2>/dev/null && pwd -P)" = "$self" ] || rest="${rest:+$rest:}$entry"',
    'done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  // The body that runs the agent's CLI without the shim directory on PATH first.
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  // A worker's `gh` is not wrapped for its rate-limit headers: the deployment keeps the token's budget from its own calls,
  // and a wrapper around the real CLI is fragile against wrappers (`PATH=…/worker-bin:$PATH exec gh "$@"` recursed).
  // The approval check runs after the shim directory is stripped, so its lookups reach the agent's CLI without passing through this shim.
  await shim('gh', `${withoutShims}\n${refuseOwnApproval(github, reviewGates)}\n${markWrites}\nexec ${shellQuote(github.cli)} "$@"`)
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; use gh, which acts as ${github.login}.`))
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  // The moment this token was saved: the budget the Source reads from its responses belongs to this token.
  await own(join(dir, 'github-linked-at'), `${MARKER}\n${new Date().toISOString()}\n`)
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without the identity from `agentIdentity` instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
    // Bound each stalled transfer: git aborts one that moves under 1 byte/s for 60 s, so a remote that goes silent fails its
    // own `ls-remote` in about a minute instead of consuming the whole deadline its caller set (the unpushed-work check
    // allows two minutes for all of a workspace's repositories together). It is scoped to GitHub's address, so no
    // repository's own `[http]` section repeats a key this file set: git would stop reading this file at that repetition.
    '[http "https://github.com/"]', '\tlowSpeedLimit = 1', '\tlowSpeedTime = 60',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/**
 * Writes down the moment the agent's GitHub token was saved, which is when its rate-limit budget started. A token linked
 * again writes it again, so the budget kept from the previous token's responses is not taken for the new one's.
 */
export async function markLinked(stateDir: string): Promise<void> {
  await mkdir(workerBin(stateDir), { recursive: true })
  await own(join(workerBin(stateDir), 'github-linked-at'), `${MARKER}\n${new Date().toISOString()}\n`)
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** What `runAsWorker` may be told about the command it runs. */
export interface WorkerCommand {
  /** Environment entries for the child, merged onto the runtime's own. */
  env?: Record<string, string>
  /**
   * A sentence naming what the command is for, such as `checking /srv/work/t1 for work no remote has`. It is reported when
   * the command fails with nothing on stderr, where the program alone (`sh`, for a script) says nothing.
   */
  label?: string
  /** The deadline the caller put in `signal`, in milliseconds, so a timeout is reported with the limit it hit. */
  timeoutMs?: number
}

/**
 * How a command that did not exit by itself ended, as a sentence: the reason the caller's signal carries, which
 * `AbortSignal.timeout` and `AbortSignal.any` preserve (a `TimeoutError` for a deadline, the caller's own reason otherwise),
 * and the signal that stopped the process. A killed command is never reported as its own arguments.
 */
function ending(outcome: SubprocessOutcome, signal: AbortSignal, timeoutMs?: number): string {
  if (outcome.exitCode !== null) return `exited with ${outcome.exitCode}`
  if (signal.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason : undefined
    if (reason?.name === 'TimeoutError') return `hit its time limit${timeoutMs ? ` of ${Math.round(timeoutMs / 1000)} s` : ''}`
    // A plain `abort()` and a stop of the host carry no reason worth showing.
    if (reason && reason.name !== 'AbortError') return `was stopped: ${reason.message}`
  }
  return outcome.signal ? `was stopped by ${outcome.signal}` : 'was stopped before it finished'
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, command: WorkerCommand = {}): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...command.env ? { env: command.env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const outcome = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (outcome.exitCode === 0) return read(handle.collected.stdout)
  const message = read(handle.collected.stderr).trim() || `${command.label ?? basename(argv[0] ?? 'command')} ${ending(outcome, signal, command.timeoutMs)}`
  throw new CliError(message, undefined, outcome.exitCode ?? undefined, outcome.signal ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's GitHub credential helper. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { github, stateDir } = deployment
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir,
    AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, credentialHelper(github.cli), ''].join('\0')) throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
