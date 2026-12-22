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
/** Commands workers need, which `blockedCommands` cannot block: each has its own shim. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
/**
 * File that each non-interactive `bash` reads before its command, through `BASH_ENV`: it sets `TMPDIR` from `TICKET_TMPDIR` and
 * removes that variable, so a bash that the command starts leaves `TMPDIR` as the command passes it, also when empty or unset.
 */
export const workerBashEnv = (stateDir: string): string => join(stateDir, 'worker-bash-env')
/**
 * A ticket's temporary directory, named after its worktree. It lies outside the ticket's directory, so git never lists what it
 * holds and the unpushed-work check never keeps a workspace for it.
 */
export const ticketTemp = (stateDir: string, name: string): string => join(stateDir, 'ticket-tmp', name)
/** The `DSH_*` variable that DSH sets on each shell command of a ticket's worker and its subagents: the ticket's `ticketTemp`. */
export const TICKET_TMPDIR = 'DSH_SUPERAGENT_TMPDIR'
/** Directory of the review tickets' markers: one file per ticket, named by its worktree, holding its directory's physical path. */
export const reviewTickets = (stateDir: string): string => join(stateDir, 'review-tickets')

/**
 * Records a review ticket's directory, so the `git` shim refuses `git push` in it and below it.
 * @param stateDir - The state directory.
 * @param name - The ticket's worktree name, which names the marker file.
 * @param directory - The ticket's existing directory, recorded by its physical path.
 */
export async function markReview(stateDir: string, name: string, directory: string): Promise<void> {
  await mkdir(reviewTickets(stateDir), { recursive: true })
  await writeFile(join(reviewTickets(stateDir), name), realpathSync(directory))
}

/** Removes a ticket's review marker, if it has one. */
export async function unmarkReview(stateDir: string, name: string): Promise<void> {
  await unlink(join(reviewTickets(stateDir), name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
}
/** What a review ticket's worker is told when its command would push: the review is its only deliverable. */
export const NO_PUSH = 'This ticket reviews a pull request; its deliverable is the review, so it pushes no commits. '
  + 'Submit the changes you want with `gh pr review --request-changes` and leave the commits to the author.'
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
 * environment may name, and operator git identity/config overrides, that make bash read `workerBashEnv`, and that make pytest
 * keep only failing tests' temporary directories.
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
    // DSH runs shell tool commands as `bash -c`, which reads this file first, so a ticket's commands write temporary files in
    // its own directory.
    BASH_ENV: workerBashEnv(stateDir),
    // pytest otherwise keeps every test's tmp_path from its last three runs in a ticket's temporary directory; this removes
    // a passing test's when the test ends.
    PYTEST_ADDOPTS: '-o tmp_path_retention_policy=failed',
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
 *   (`-F body=@file` is read here);
 * - the `body` and `comments[].body` of a JSON object that `gh api --input` sends from a file or standard input, passed to
 *   `gh` as a marked copy; input that is not JSON passes unchanged.
 * Short options also take their value attached, as in `-bText`. A `gh pr review` without a body, such as `--approve`, and a
 * `gh pr comment` or `gh issue comment` with only `--attach` files, get the marker as their body. A body file that cannot be read stops the command, and so does a body or comment that is only `@`
 * and a file name, such as `--body @/tmp/reply.md`, which gh would post as that text, or one that starts, after any white
 * space, with a JSON object with a `body` field, such as a `gh api --input` payload passed as a body file, which gh would
 * post as JSON text. A body that links a
 * `raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>` file the agent's CLI cannot read at that ref, such as an image on a
 * branch that was never pushed, stops the command too; a ref containing `/` is matched by trying each split of the path.
 * The subcommand is found past the global `-R`/`--repo`/`--hostname` flags, so `gh -R o/r pr comment` is marked too.
 * @param cli - The agent's CLI, which reads the linked files.
 * @returns The shell lines.
 */
const markWrites = (cli: string): string => [
  `mark=${shellQuote(WORKER_MARKER)}`,
  `marked() { if [ -n "$1" ]; then printf '%s\\n\\n%s' "$1" "$mark"; else printf '%s' "$mark"; fi; }`,
  // gh posts `--body @file` as the text `@file`; a body that is only `@` and a path names a file the worker meant to post.
  // A body whose first JSON value, after any white space, is an object with a `body` field is a `gh api --input` payload,
  // which gh would post as JSON text; jq reads only that first value, so text after it does not let the payload through.
  // This runs before the body is marked, and on a file's text before it is marked, so both forms are refused.
  'check() {',
  '  case "$1" in *[[:space:]]*) ;; @/*|@.*|@~*|@*.md|@*.txt)',
  `    printf 'gh: the body is only the file name %s; pass the file with --body-file, or with -F body=%s in gh api.\\n' "\${1#@}" "$1" >&2; exit 1;;`,
  '  esac',
  `  if printf '%s' "$1" | jq -e -n 'try (input | type == "object" and has("body")) catch false' >/dev/null 2>&1; then`,
  `    printf 'gh: the body starts with a JSON object with a body field, which gh would post as JSON text; pass the text itself, or send the object with gh api <path> --input <file>.\\n' >&2; exit 1`,
  '  fi',
  '  links "$1" || exit 1',
  '}',
  // A raw link names `<owner>/<repo>/<ref>/<path>`, and a ref may contain `/`, so each split is tried until one reads.
  // Trailing punctuation that Markdown prose leaves after a URL is dropped first.
  'links() {',
  "  printf '%s\\n' \"$1\" | grep -oE 'https://raw\\.githubusercontent\\.com/[^][()<>\"`[:space:]]+' | while IFS= read -r url; do",
  '    url=${url%[.,;:]}; rest=${url#https://raw.githubusercontent.com/}; rest=${rest%%[?#]*}',
  '    owner=${rest%%/*}; rest=${rest#*/}; repo=${rest%%/*}; rest=${rest#*/}; ref=${rest%%/*}; file=${rest#*/}; found=',
  '    while :; do',
  `      if ${shellQuote(cli)} api "repos/$owner/$repo/contents/$file?ref=$ref" --silent >/dev/null 2>&1; then found=1; break; fi`,
  '      case "$file" in */*) ref=$ref/${file%%/*}; file=${file#*/};; *) break;; esac',
  '    done',
  `    [ -n "$found" ] || { printf 'gh: the body links %s, which does not exist on GitHub; upload the image with gh pr comment <number> --attach <file> instead of linking it.\\n' "$url" >&2; exit 1; }`,
  '  done',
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
  // `markinput <file|->` copies a `gh api --input` file, or standard input, with its `body` and `comments[].body` marked, and
  // opens the copy as descriptor 3, removed so it outlives no command; input that is not JSON is copied unchanged.
  'markinput() {',
  '  raw=$(mktemp) && out=$(mktemp) || exit 1',
  '  cat -- "$1" > "$raw" || { rm -f -- "$raw" "$out"; exit 1; }',
  `  jq --arg mark "$mark" 'def m: if type == "string" and length > 0 then . + "\\n\\n" + $mark else $mark end;`,
  `    if type == "object" then (if has("body") then .body |= m else . end)`,
  `      | (if (.comments | type) == "array" then .comments |= map(if type == "object" and has("body") then .body |= m else . end) else . end)`,
  `    else . end' < "$raw" > "$out" 2>/dev/null || cp -- "$raw" "$out"`,
  '  exec 3< "$out"; rm -f -- "$raw" "$out"',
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
  '  n=$#; pending=; seen=; attach=',
  '  while [ "$n" -gt 0 ]; do',
  '    arg=$1; shift; n=$((n - 1))',
  '    if [ -n "$pending" ]; then',
  '      case "$pending:$arg" in',
  '        body:*) check "$arg"; arg=$(marked "$arg");;',
  '        file:*) text=$(cat -- "$arg") || exit 1; set -- "$@" --body; check "$text"; arg=$(marked "$text");;',
  '        field:*|raw:*) arg=$(field "$pending" "$arg") || exit 1;;',
  '        input:*) markinput "$arg"; arg=/dev/fd/3;;',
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
  '        comment:--attach|comment:--attach=*) attach=1;;',
  '        api:-F|api:--field) pending=field;;',
  '        api:-f|api:--raw-field) pending=raw;;',
  '        api:--input) pending=input;;',
  '        api:--input=*) markinput "\${arg#--input=}"; arg=--input=/dev/fd/3;;',
  `        api:--field=*) arg="--field=$(field field "\${arg#--field=}")" || exit 1;;`,
  `        api:--raw-field=*) arg="--raw-field=$(field raw "\${arg#--raw-field=}")" || exit 1;;`,
  `        api:-F?*) arg="-F$(field field "\${arg#-F}")" || exit 1;;`,
  `        api:-f?*) arg="-f$(field raw "\${arg#-f}")" || exit 1;;`,
  '      esac',
  '    fi',
  '    set -- "$@" "$arg"',
  '  done',
  '  if [ -z "$seen" ] && { [ "$mode" = review ] || [ -n "$attach" ]; }; then set -- "$@" --body "$mark"; fi',
  'fi',
].join('\n')

/**
 * Shell lines that guard each pull request review a worker submits, whether through `gh pr review` with `--approve`,
 * `--request-changes` or `--comment` (or `-a`, `-r`, `-c`), or by posting to `repos/<owner>/<repo>/pulls/<number>/reviews`
 * through `gh api` with an `event` field or an `--input` file whose `event` is set. They read with the agent's CLI and refuse:
 * - an approval when the agent account authored or committed the reviewed commit, or when a check run or commit status on
 *   it other than a review gate failed or still runs. Review gates are exempt because they wait for this approval, and so is
 *   a check run that concluded `action_required`, GitHub's word for waiting on a person, which this approval is. A login
 *   GitHub could not link to the commit reads as `null` and matches no account, so such a commit is not refused;
 * - an approval while the body says a pull request merges (or must merge) first and one it names as `owner/repo#N`, in any
 *   sentence, has not merged. A body that says so only of "this one", "this PR" or "this pull request" names no
 *   prerequisite. Named issues and the pull request itself are skipped, and a bare `#N` is not read, since these bodies use
 *   it for numbers in other repositories;
 * - a second review of the same commit that keeps the state of the agent's latest review there, or any comment-only review
 *   of a commit the agent already reviewed, pointing to the body edit of that review instead. A review that changes the
 *   state, such as requesting changes after a check failed on an approved commit, is let through, since GitHub cannot change
 *   the state of a submitted review. Dismissed and pending reviews do not count.
 * The reviewed commit is the API request's `commit_id`, or the pull request's head. The command stops when the pull request,
 * its body, a pull request read under that rule, the commit, its checks or the reviews cannot be read, when an `--input` is standard input or not JSON, and when
 * a present `commit_id`, empty included, is not a commit SHA. An API review without `event` is a pending draft and is not guarded. These checks need `jq`
 * for an `--input` file.
 *
 * The subcommand is found by position among the non-flag words rather than by `"$1 $2"`: `gh` accepts its global flags
 * before the subcommand (`gh -R o/r pr review 7 --approve`), so reading only the first two arguments would let a review
 * written that way reach the CLI unguarded. Words are read the way `gh` parses them: bundled short flags one letter at a
 * time (`-ab`, `-ifevent=APPROVE`), a flag's value skipped with it, so a repo or body that happens to read `pr` or `review`
 * cannot pose as the subcommand, and every word after `--` as positional.
 * @param github - The agent's CLI and login.
 * @param gates - Names of the check runs and commit statuses that wait for review approval.
 * @returns The shell lines.
 */
function guardReviews(github: Pick<Deployment['github'], 'cli' | 'login'>, gates: readonly string[]): string {
  const cli = shellQuote(github.cli)
  const reviewsOf = `.[] | select((.user.login | ascii_downcase) == ${JSON.stringify(github.login.toLowerCase())}) | .commit_id + " " + (.state | ascii_upcase) + " " + (.id | tostring)`
  return [
    // `each` hands its visitor one word at a time and splits bundled short flags the way `gh` does: `-ab` is `-a -b`, and
    // once a letter makes the visitor wait for a value (`pending`), the rest of the word is that value (`-bLGTM`). A value
    // and every word after `--` reach the visitor whole. Non-flag words are counted, not joined, so a value containing a
    // space cannot shift the positions.
    'each() {',
    '  visit=$1; shift',
    '  for arg in "$@"; do',
    '    if [ -n "$pending" ] || [ -n "$ended" ]; then "$visit" "$arg"; continue; fi',
    '    case "$arg" in',
    '      --) ended=1;;',
    "      --*|-|''|[!-]*) \"$visit\" \"$arg\";;",
    '      *) word=${arg#-}',
    '        while [ -n "$word" ]; do',
    '          "$visit" "-${word%"${word#?}"}"; word=${word#?}',
    '          if [ -n "$pending" ] && [ -n "$word" ]; then "$visit" "$word"; word=; fi',
    '        done;;',
    '    esac',
    '  done',
    '}',
    'event=; pending=; ended=; takerepo=; repo=; n=0; word1=; word2=; word3=',
    'command_word() {',
    '  if [ -n "$pending" ]; then',
    '    pending=',
    '    if [ -n "$takerepo" ]; then repo=$1; takerepo=; fi',
    '    return',
    '  fi',
    '  if [ -z "$ended" ]; then',
    '    case "$1" in',
    '      -a|--approve|--approve=*) event=APPROVE; return;;',
    '      -r|--request-changes|--request-changes=*) event=REQUEST_CHANGES; return;;',
    '      -c|--comment|--comment=*) event=COMMENT; return;;',
    '      -R|--repo) pending=1; takerepo=1; return;;',
    '      --repo=*) repo=${1#--repo=}; return;;',
    '      --hostname|-b|--body|-F|--body-file) pending=1; return;;',
    '      -*) return;;',
    '    esac',
    '  fi',
    '  n=$((n + 1)); case $n in 1) word1=$1;; 2) word2=$1;; 3) word3=$1;; esac',
    '}',
    'each command_word "$@"',
    'refuse() { printf \'gh: %s\\n\' "$1" >&2; exit 1; }',
    'target=',
    'if [ "$word1 $word2" = "pr review" ] && [ -n "$event" ]; then',
    '  pr=$word3',
    `  head=$(${cli} pr view \${pr:+"$pr"} \${repo:+--repo "$repo"} --json url,headRefOid --jq '.url + " " + .headRefOid') ||`,
    "    refuse 'could not read the pull request, so the review was not sent.'",
    '  url=${head% *}; path=${url#https://*/}; repopath=${path%/pull/*}; number=${path##*/pull/}; sha=${head##* }; target=1',
    'elif [ "$word1" = api ]; then',
    // `gh api` takes the endpoint as its first non-flag word and posts when it has fields or an input, unless a method is named.
    '  event=; commit=; nocommit=1; method=; sends=; input=; endpoint=; pending=; ended=; seen=',
    '  field() { case "${1%%=*}" in event) event=$(printf \'%s\' "${1#*=}" | tr \'[:lower:]\' \'[:upper:]\');; commit_id) commit=${1#*=}; nocommit=;; esac; }',
    '  api_word() {',
    '    if [ -n "$pending" ]; then',
    '      case $pending in field) field "$1";; method) method=$1;; input) input=$1;; esac',
    '      pending=; return',
    '    fi',
    '    if [ -z "$ended" ]; then',
    '      case "$1" in',
    '        -f|-F|--field|--raw-field) pending=field; sends=1; return;;',
    '        --field=*|--raw-field=*) field "${1#*=}"; sends=1; return;;',
    '        -X|--method) pending=method; return;;',
    '        --method=*) method=${1#--method=}; return;;',
    '        --input) pending=input; sends=1; return;;',
    '        --input=*) input=${1#--input=}; sends=1; return;;',
    '        -H|--header|-q|--jq|-t|--template|-p|--preview|--cache|--hostname|-R|--repo) pending=skip; return;;',
    '        -*) return;;',
    '      esac',
    '    fi',
    '    if [ -z "$seen" ]; then seen=1; elif [ -z "$endpoint" ]; then endpoint=$1; fi',
    '  }',
    '  each api_word "$@"',
    '  method=$(printf \'%s\' "${method:-${sends:+POST}}" | tr \'[:lower:]\' \'[:upper:]\')',
    `  found=$(printf '%s' "\${endpoint%%\\?*}" | sed -n 's#^/\\{0,1\\}repos/\\([^/][^/]*/[^/][^/]*\\)/pulls/\\([0-9][0-9]*\\)/reviews/\\{0,1\\}$#\\1 \\2#p')`,
    '  if [ "$method" = POST ] && [ -n "$found" ]; then',
    '    repopath=${found% *}; number=${found##* }',
    '    if [ -n "$input" ]; then',
    "      [ \"$input\" = - ] && refuse 'a review posted from standard input is not checked, so it was not sent; pass the JSON with --input <file>.'",
    // A present commit_id is prefixed with `=`, so an empty one stays apart from a missing one.
    `      read=$(jq -r '[(.event // "" | ascii_upcase), (if has("commit_id") then "=" + (.commit_id | tostring) else "" end)] | join(" ")' < "$input") ||`,
    "        refuse 'could not read the event and commit_id of the --input file, so the review was not sent.'",
    '      event=${read% *}; commit=${read#* }',
    '      case $commit in =*) commit=${commit#=}; nocommit=;; esac',
    '    fi',
    '    if [ -n "$event" ]; then',
    '      if [ -z "$nocommit" ]; then sha=$commit',
    `      else sha=$(${cli} api "repos/$repopath/pulls/$number" --jq .head.sha) ||`,
    "        refuse 'could not read the pull request, so the review was not sent.'",
    '      fi',
    "      case $sha in ''|*[!0-9a-fA-F]*) refuse \"commit_id $sha is not a commit SHA, so the review was not sent.\";; esac",
    '      target=1',
    '    fi',
    '  fi',
    'fi',
    'if [ -n "$target" ]; then',
    '  if [ "$event" = APPROVE ]; then',
    `    authors=$(${cli} api "repos/$repopath/commits/$sha" --jq '.author.login, .committer.login') ||`,
    "      refuse 'could not read the author and committer of the head commit, so the approval was not sent.'",
    `    if printf '%s\\n' "$authors" | tr '[:upper:]' '[:lower:]' | grep -qx ${shellQuote(github.login.toLowerCase())}; then`,
    `      refuse ${shellQuote(`${github.login} authored or committed the head commit of this pull request, so it does not approve it. Request changes instead.`)}`,
    '    fi',
    `    runs=$(${cli} api "repos/$repopath/commits/$sha/check-runs" --paginate --jq ${shellQuote(OPEN_CHECK_RUNS)}) &&`,
    `    statuses=$(${cli} api "repos/$repopath/commits/$sha/status" --paginate --jq ${shellQuote(OPEN_STATUSES)}) ||`,
    "      refuse 'could not read the checks of the head commit, so the approval was not sent.'",
    `    open=$(printf '%s\\n%s\\n' "$runs" "$statuses" | grep -v '^$'${gates.length ? ` | grep -vxF${gates.map(gate => ` -e ${shellQuote(gate)}`).join('')}` : ''} | sort -u | paste -sd, -)`,
    '    if [ -n "$open" ]; then',
    '      refuse "the head commit has checks that failed or still run ($open), so the approval was not sent. Request changes that link each failing log, or wait for the checks to finish."',
    '    fi',
    `    body=$(${cli} api "repos/$repopath/pulls/$number" --jq .body) ||`,
    "      refuse 'could not read the body of the pull request, so the approval was not sent.'",
    `    if printf '%s' "$body" | tr -s '[:space:]' ' ' | tr '[:upper:]' '[:lower:]' | sed -E 's/this (one|pr|pull request)( [a-z]+){0,2} merges? first//g' | grep -qE 'merges? first'; then`,
    `      for ref in $(printf '%s\\n' "$body" | grep -oE '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[0-9]+' | sort -u); do`,
    '        [ "$ref" = "$repopath#$number" ] && continue',
    `        merged=$(${cli} api "repos/\${ref%#*}/issues/\${ref##*#}" --jq 'if .pull_request then .pull_request.merged_at // "" else "issue" end') ||`,
    '          refuse "could not read $ref, which the body names while it says another pull request merges first, so the approval was not sent."',
    '        if [ -z "$merged" ]; then',
    '          refuse "$ref has not merged, and the body says another pull request merges first, so the approval was not sent. Request changes that name $ref and its head, and review again once it has merged."',
    '        fi',
    '      done',
    '    fi',
    '  fi',
    `  reviews=$(${cli} api "repos/$repopath/pulls/$number/reviews" --paginate --jq ${shellQuote(reviewsOf)}) ||`,
    "    refuse 'could not read the reviews of the pull request, so the review was not sent.'",
    `  last=$(printf '%s\\n' "$reviews" | awk -v sha="$sha" '$1 == sha && $2 != "DISMISSED" && $2 != "PENDING"' | tail -n 1)`,
    '  if [ -n "$last" ]; then',
    '    state=${last#* }; id=${state#* }; state=${state% *}',
    '    case "$event:$state" in',
    '      APPROVE:APPROVED|REQUEST_CHANGES:CHANGES_REQUESTED|COMMENT:*)',
    `        refuse "${github.login} already reviewed commit $sha of this pull request (review $id, $state), so this review was not sent. Edit that review's body with gh api -X PUT repos/$repopath/pulls/$number/reviews/$id -f body=<text>; post a new review of this commit only to change its state, or review again after a push moves the head.";;`,
    '    esac',
    '  fi',
    'fi',
  ].join('\n')
}

/**
 * Returns the `git` shim's check that refuses `git push` in a review ticket's directory or below it. It reads git's global
 * options before the subcommand, follows each `-C <path>`, and also checks the paths that `--git-dir` and `--work-tree` name.
 * A git started by its absolute path, a push from a directory outside the ticket's, and an alias of `push` are not checked.
 * @param stateDir - The state directory, whose `review-tickets` directory holds one physical directory path per file.
 * @returns POSIX shell lines that print `NO_PUSH` and exit 1 when the check refuses.
 */
function guardPush(stateDir: string): string {
  return [
    'here=$(pwd -P); paths=; next=; sub=',
    'for arg do',
    '  case $next in',
    '    C) case $arg in /*) here=$arg;; *) here=$here/$arg;; esac; next=; continue;;',
    '    path) case $arg in /*) paths="$paths:$arg";; *) paths="$paths:$here/$arg";; esac; next=; continue;;',
    '    skip) next=; continue;;',
    '  esac',
    '  case $arg in',
    '    -C) next=C;;',
    '    -c|--config-env|--namespace|--super-prefix) next=skip;;',
    '    --git-dir|--work-tree) next=path;;',
    '    --git-dir=*|--work-tree=*) value=${arg#*=}; case $value in /*) paths="$paths:$value";; *) paths="$paths:$here/$value";; esac;;',
    '    -*) ;;',
    '    *) sub=$arg; break;;',
    '  esac',
    'done',
    'if [ "$sub" = push ]; then',
    '  IFS=:; set -f',
    '  for candidate in $here$paths; do',
    '    set +f; unset IFS',
    '    [ -n "$candidate" ] || continue',
    '    physical=$(cd -P -- "$candidate" 2>/dev/null && pwd -P) || physical=$candidate',
    `    for marker in ${shellQuote(reviewTickets(stateDir))}/*; do`,
    '      [ -f "$marker" ] || continue',
    '      marked=$(cat -- "$marker")',
    `      case "$physical/" in "$marked"/*) echo ${shellQuote(NO_PUSH)} >&2; exit 1;; esac`,
    '    done',
    '  done',
    'fi',
  ].join('\n')
}

/**
 * jq filter naming each head-commit check run that failed or still runs. A run concluding `action_required` is left out: that
 * is GitHub's conclusion for a run waiting on a person, and a reviewer's approval is that person's action, so a check that
 * waits for the review must not block the review it waits for. Branch protection still requires it before a merge.
 */
const OPEN_CHECK_RUNS = '.check_runs[] | select(.status != "completed" or (.conclusion | IN("success", "neutral", "skipped", "action_required") | not)) | .name'
/** jq filter naming each head-commit status context that is not `success`. */
const OPEN_STATUSES = '.statuses[] | select(.state != "success") | .context'

/**
 * Atomically writes worker CLI shims, the isolated git configuration file and the bash startup file into the state directory,
 * refusing to overwrite foreign files.
 * Each shim strips the shim directory, under any spelling, from PATH before exec so wrapper scripts resolving `gh` or
 * `lark-cli` by name reach the real binary, and fails when it is reached again from the command it started.
 * @param deployment - The state directory, repository and agent CLIs.
 * @param blockedCommands - Command names that fail in worker shells.
 * @param reviewGates - Names of the check runs and commit statuses that wait for review approval, which the `gh` shim
 * does not count against an approval.
 * @param commands - The `sh` scripts of the deployment's own commands, by name.
 */
export async function writeEnvironment(
  deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>, blockedCommands: readonly string[], reviewGates: readonly string[],
  commands: Readonly<Record<string, string>> = {},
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
  const strip = [
    `self=${shellQuote(realpathSync(dir))}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do',
    '  [ -d "$entry" ] && [ "$(cd -P -- "$entry" 2>/dev/null && pwd -P)" = "$self" ] || rest="${rest:+$rest:}$entry"',
    'done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const withoutShims = [
    `if [ -n "\${${SHIM_GUARD}:-}" ]; then echo "$0 reached itself again through PATH; refusing to run it recursively." >&2; exit 1; fi`,
    `${SHIM_GUARD}=1`, `export ${SHIM_GUARD}`, strip,
  ].join('\n')
  // The body that runs the agent's CLI without the shim directory on PATH first.
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  // A worker's `gh` is not wrapped for its rate-limit headers: the deployment keeps the token's budget from its own calls,
  // and a wrapper around the real CLI is fragile against wrappers (`PATH=…/worker-bin:$PATH exec gh "$@"` recursed).
  // The review checks run after the shim directory is stripped, so their lookups reach the agent's CLI without passing through this shim.
  await shim('gh', `${withoutShims}\n${guardReviews(github, reviewGates)}\n${markWrites(github.cli)}\nexec ${shellQuote(github.cli)} "$@"`)
  // The `git` shim runs the real git by its path with PATH unchanged, so hooks and aliases still reach the other shims.
  await shim('git', [
    'saved=$PATH', strip,
    "real=$(command -v git) || { echo 'git is not installed.' >&2; exit 127; }",
    'PATH=$saved', 'export PATH',
    guardPush(stateDir),
    'exec "$real" "$@"',
  ].join('\n'))
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; use gh, which acts as ${github.login}.`))
  }
  for (const [name, script] of Object.entries(commands)) await shim(name, script)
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
    // allows two minutes for all of a workspace's repositories together). It is scoped to GitHub's address because git
    // prefers a URL-scoped key to a plain `[http]` one, so a repository's own `[http]` section cannot replace it.
    '[http "https://github.com/"]', '\tlowSpeedLimit = 1', '\tlowSpeedTime = 60',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
  // Only the shell commands of a ticket's worker and its subagents carry TICKET_TMPDIR; any other bash keeps its TMPDIR, as
  // does a command whose directory cannot be created. Unsetting it keeps a TMPDIR that the command gives a bash it starts.
  await own(workerBashEnv(stateDir), [
    MARKER,
    `if [ -n "\${${TICKET_TMPDIR}:-}" ] && { [ -d "$${TICKET_TMPDIR}" ] || mkdir -p -- "$${TICKET_TMPDIR}"; }; then export TMPDIR="$${TICKET_TMPDIR}"; fi`,
    `unset ${TICKET_TMPDIR}`,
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
