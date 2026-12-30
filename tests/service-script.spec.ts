/** Tests for scripts/dsh-superagent using a temporary checkout path with spaces and stubbed ps, tmux, and dsh binaries. */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync,
  writeFileSync }
  from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The script and the processes it starts can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 20_000 })

let root: string
let server: Server | undefined
let sleepers: ChildProcess[] = []
const cleanupDirectories: string[] = []
const control = (profile: string) => join(root, '.artifacts', 'control', 'profiles', profile)
const program = (name: string, body: string) => writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
/** Spawn a dummy process whose PID can be listed by the fake ps binary; ignoreInterrupt simulates a hung graceful stop. */
function sleeper(ignoreInterrupt = false): number {
  const [program, args] = ignoreInterrupt ? ['sh', ['-c', 'trap "" INT; exec sleep 60']] as const : ['sleep', ['60']] as const
  const child = spawn(program, [...args], { stdio: 'ignore' })
  sleepers.push(child)
  return child.pid!
}
const service = (pid: number, profile = 'superagent') => `${pid} node node /opt/my tools/dsh --profile ${profile} --no-open`
/** Write active process lines (`pid ucomm args`) for the fake ps binary. Entries prefixed with `after:<pid> ` appear only after that PID exits. */
const processes = (...lines: string[]) => writeFileSync(join(root, 'ps.txt'), lines.map(line => `${line}\n`).join(''))
const started = (...lines: string[]) => writeFileSync(join(root, 'ps-started.txt'), lines.map(line => `${line}\n`).join(''))
/** Write the pane PIDs the fake tmux lists for the profile's session; without the file, tmux reports no session. */
const panes = (...pids: number[]) => writeFileSync(join(root, 'panes'), pids.map(pid => `${pid}\n`).join(''))
/** Install a fake tmux that logs its calls and, on `new-*`, marks the service launched and prints the pane PID. */
const tmux = (hasSession: 0 | 1) => program('tmux', `if [ "$1" = -L ]; then printf '%s\\n' "$2" >> '${root}/tmux-sockets.log'; shift 2; fi\n`
  + `for a in "$@"; do printf '%s\\n' "$a"; done >> '${root}/tmux.log'; echo --- >> '${root}/tmux.log'\n`
  + `case "$1" in has-session) exit ${hasSession};; list-panes) cat '${root}/panes' 2>/dev/null || exit 1;;\n`
  + `new-*) touch '${root}/launched'; cat '${root}/pane';; esac`)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'service script '))
  cleanupDirectories.push(root)
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'bin'))
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent'), join(root, 'scripts', 'dsh-superagent'))
  processes()
  program('ps', `printf '%s\\n' "$*" >> '${root}/ps.log'; list='${root}/ps.txt'; [ -f '${root}/launched' ] && [ -f '${root}/ps-started.txt' ] && list='${root}/ps-started.txt'
want=; while [ $# -gt 0 ]; do [ "$1" = -p ] && want=$2; shift; done
while IFS= read -r line; do
  case "$line" in after:*) dep=\${line#after:}; dep=\${dep%% *}; kill -0 "$dep" 2>/dev/null && continue; line=\${line#after:$dep };; esac
  pid=\${line%% *}; kill -0 "$pid" 2>/dev/null || continue
  if [ -z "$want" ] || [ "$pid" = "$want" ]; then printf '%s\\n' "$line"; fi
done < "$list"`)
  tmux(1)
  program('dsh', 'exit 0')
})
afterEach(() => {
  server?.close(); server = undefined
  for (const child of sleepers) child.kill()
  sleepers = []
  for (const directory of cleanupDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile('python3', [join(root, 'scripts', 'dsh-superagent'), ...args],
    { env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DSH_HOME: join(root, 'dsh-home'),
      DSH_SUPERAGENT_PROFILE: '', DSH_SUPERAGENT_URL: '' },
      timeout: 20_000 },
    (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })))
}
const READY = { health: { runtime: { state: 'ready', detail: '' } }, setup: { problem: null, feishuProblem: null } }
/** Start a mock HTTP server that returns 503 until tmux launches the service (unless always is true). */
async function answering(state: unknown = READY, always = false): Promise<string> {
  server = createServer((_request, response) => {
    if (!always && !existsSync(join(root, 'launched'))) { response.writeHead(503).end(); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state))
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}
const status = async (profile: string, url = 'http://127.0.0.1:9') =>
  JSON.parse((await run('status', '--profile', profile, '--url', url)).stdout) as { pids: number[]; manually_stopped: boolean }

it('refuses to stop when two processes serve the profile, before it writes the stop marker', async () => {
  const recorded = sleeper(), other = sleeper()
  mkdirSync(control('superagent'), { recursive: true })
  writeFileSync(join(control('superagent'), 'service.pid'), `${recorded}\n`)
  processes(service(recorded), `${other} node node /opt/dsh --profile=superagent`)
  panes(recorded, other)
  expect(await run('stop')).toMatchObject({ code: 1, stderr: expect.stringContaining('Multiple dsh-superagent processes found') })
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(false)
})
it('keeps a stop per profile', async () => {
  expect(await run('stop', '--profile', 'one')).toMatchObject({ code: 0, stdout: expect.stringContaining('Automatic recovery is paused') })
  expect(await status('one')).toMatchObject({ manually_stopped: true })
  expect(await status('two')).toMatchObject({ manually_stopped: false })
  const skipped = await run('--respect-stop', 'start', '--profile', 'one')
  expect(skipped).toMatchObject({ code: 0, stdout: expect.stringContaining('Intentional stop is active') })
})
it('keeps automatic recovery on when systemd stops a failed unit', async () => {
  const failed = await new Promise<{ code: number; stdout: string }>(resolve => execFile('python3',
    [join(root, 'scripts', 'dsh-superagent'), 'stop', '--profile', 'one'],
    { env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, DSH_HOME: join(root, 'dsh-home'),
      DSH_SUPERAGENT_PROFILE: '', DSH_SUPERAGENT_URL: '', SERVICE_RESULT: 'oom-kill' } },
    (error, stdout) => resolve({ code: error ? Number(error.code) : 0, stdout })))
  expect(failed).toMatchObject({ code: 0, stdout: expect.not.stringContaining('Automatic recovery is paused') })
  expect(await status('one')).toMatchObject({ manually_stopped: false })
})
it('takes no `dsh plugin` command of the profile for its service', async () => {
  const service = sleeper(), plugin = sleeper()
  processes(`${plugin} node node /opt/my tools/dsh plugin --profile superagent add link:/x`,
    `${service} node node /opt/my tools/dsh --profile superagent --no-open`)
  panes(plugin, service)
  expect(await status('superagent')).toMatchObject({ pids: [service] })
})
it('recognizes the desktop application as the service process', async () => {
  const pid = sleeper()
  panes(pid)
  processes(`${pid} /Applications/De /Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js --profile superagent --no-open`)
  expect(await status('superagent')).toMatchObject({ pids: [pid] })
})
it('recognizes a Node DSH process whose operating-system command name is not node', async () => {
  const pid = sleeper()
  panes(pid)
  processes(`${pid} MainThread node /usr/bin/dsh --profile superagent --no-open`)
  expect(await status('superagent')).toMatchObject({ pids: [pid] })
})
it('does not take a debugger wrapper for the DSH service process', async () => {
  const pid = sleeper()
  panes(pid)
  processes(`${pid} strace /usr/bin/strace -ff -o /tmp/trace /usr/bin/dsh --profile superagent --no-open`)
  expect(await status('superagent')).toMatchObject({ pids: [] })
})
it('gives every profile a private tmux server socket', () => {
  const python = `import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader('service', ${JSON.stringify(join(root, 'scripts', 'dsh-superagent'))})
spec = importlib.util.spec_from_loader(loader.name, loader)
service = importlib.util.module_from_spec(spec)
loader.exec_module(service)
print(service.tmux_socket('superagent-inference-support-loop'))
print(service.tmux_socket('superagent-sglang'))`
  const sockets = execFileSync('python3', ['-c', python], { encoding: 'utf8' }).trim().split('\n')
  expect(sockets[0]).toMatch(/^dsh-superagent-[a-f0-9]{16}$/)
  expect(sockets[0]).not.toBe(sockets[1])
  expect(sockets[1]).toMatch(/^dsh-superagent-[a-f0-9]{16}$/)
})
it('records the service PID at start, and still refuses a second instance in the profile\'s tmux session', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const start = await run('start', '--url', url, '--timeout', '10')
  expect(start).toMatchObject({ code: 0, stdout: expect.stringContaining(`"pids": [\n    ${pid}\n  ]`) })
  expect(readFileSync(join(control('superagent'), 'service.pid'), 'utf8')).toBe(`${pid}\n`)
  const tmux = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').find(call => call.startsWith('new-session'))!.split('\n')
  expect(new Set(readFileSync(join(root, 'tmux-sockets.log'), 'utf8').trim().split('\n')))
    .toEqual(new Set([expect.stringMatching(/^dsh-superagent-[a-f0-9]{16}$/)]))
  // The checkout's path, which has a space, is one argument, and the log path inside it is quoted for the shell.
  const checkout = realpathSync(root)
  expect(tmux).toEqual(expect.arrayContaining(['-P', '-F', '#{pane_pid}', '-c', checkout]))
  const log = new RegExp(`>> '${checkout}/\\.artifacts/dsh-superagent-superagent-\\d{8}-\\d{6}-\\d+\\.log' 2>&1$`)
  expect(tmux[tmux.indexOf('/bin/sh') + 2]).toMatch(log)
  expect(tmux.slice(tmux.indexOf('/bin/sh'), tmux.indexOf('/bin/sh') + 2)).toEqual(['/bin/sh', '-c'])
  const second = sleeper()
  started(service(pid), `${second} node node /opt/dsh --profile superagent`)
  panes(pid, second)
  const again = await run('start', '--url', url, '--timeout', '10')
  expect(again).toMatchObject({ code: 1, stderr: expect.stringContaining('Multiple dsh-superagent processes') })
  expect(await status('superagent')).toMatchObject({ pids: [pid, second] })
}, 20_000)
it('starts a profile with private Session and workspace storage', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid, 'superagent-sglang'))
  // An interactive SHELL keeps the overlay free of the terminal patch whatever shell the test account has.
  vi.stubEnv('SHELL', '/bin/bash')
  try {
    expect(await run('start', '--profile', 'superagent-sglang', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  } finally { vi.unstubAllEnvs() }

  const overlay = join(control('superagent-sglang'), 'dsh-home.yml')
  const rootPath = join(root, 'dsh-home', 'profiles', 'superagent-sglang', 'runtime')
  expect(readFileSync(overlay, 'utf8')).toBe([
    "# Generated by dsh-superagent for this profile's private DSH catalog.",
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: ${JSON.stringify(join(rootPath, 'sessions'))}`,
    '- id: storage-json',
    '  config:',
    `    root: ${JSON.stringify(join(rootPath, 'storages'))}`,
    '',
  ].join('\n'))
  expect(statSync(overlay).mode & 0o777).toBe(0o600)
  const tmux = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').find(call => call.startsWith('new-session'))!.split('\n')
  const launchedOverlay = join(realpathSync(root), '.artifacts', 'control', 'profiles', 'superagent-sglang', 'dsh-home.yml')
  expect(tmux[tmux.indexOf('/bin/sh') + 2]).toContain(`--patch '${launchedOverlay}'`)
  expect(tmux[tmux.indexOf('/bin/sh') + 2]).toMatch(/^umask 022; exec /)
}, 20_000)
it('gives terminals bash when the service account shell refuses logins', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid, 'superagent-sglang'))
  vi.stubEnv('SHELL', '/usr/sbin/nologin')
  try {
    expect(await run('start', '--profile', 'superagent-sglang', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  } finally { vi.unstubAllEnvs() }

  expect(readFileSync(join(control('superagent-sglang'), 'dsh-home.yml'), 'utf8')).toContain([
    '- id: terminal-controller',
    '  config:',
    '    shell:',
    '      path: "/bin/bash"',
    '      name: bash',
    '      args: ["-i"]',
    '',
  ].join('\n'))
}, 20_000)

it('authenticates health checks with the deployment native capability', async () => {
  const stateDir = join(root, 'state', 'superagent-sglang')
  const token = 'A'.repeat(43)
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'native-proxy-token'), `${token}\n`, { mode: 0o600 })
  const pid = sleeper()
  processes(service(pid, 'superagent-sglang'))
  panes(pid)
  server = createServer((request, response) => {
    if (request.url !== '/orchestrator/api/state'
      || request.headers['x-orchestrator-request'] !== '1'
      || request.headers['x-dsh-superagent-native'] !== token) {
      response.writeHead(401).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(READY))
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`

  expect(await run('status', '--profile', 'superagent-sglang', '--url', url, '--state-dir', stateDir))
    .toMatchObject({ code: 0 })
}, 20_000)
it('waits only for the process it stopped', async () => {
  const pid = sleeper()
  // Another instance shows up once the stopped one ended.
  processes(service(pid), `after:${pid} ${sleeper()} node node /opt/dsh --profile superagent`)
  panes(pid)
  expect(await run('stop', '--stop-timeout', '5')).toMatchObject({ code: 0, stdout: expect.stringContaining('dsh-superagent stopped') })
}, 20_000)
it('keeps only the newest logs it wrote for the profile', async () => {
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  mkdirSync(join(root, '.artifacts'), { recursive: true })
  for (const profile of ['superagent', 'other']) for (let index = 0; index < 25; index++) {
    const log = join(root, '.artifacts', `dsh-superagent-${profile}-20260901-0000${String(index).padStart(2, '0')}-1.log`)
    writeFileSync(log, '')
    utimesSync(log, 1_700_000_000 + index, 1_700_000_000 + index)
  }
  writeFileSync(join(root, '.artifacts', 'dsh-superagent-20260901-000000-1.log'), '')
  expect(await run('start', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  const logs = readdirSync(join(root, '.artifacts'))
  const own = logs.filter(name => name.startsWith('dsh-superagent-superagent-')).sort()
  expect(own).toHaveLength(20)
  // The oldest went; the new one stays, with the newest earlier ones. Another profile's logs and older names stay.
  expect(own).not.toContain('dsh-superagent-superagent-20260901-000000-1.log')
  expect(own.filter(name => !name.startsWith('dsh-superagent-superagent-20260901-'))).toHaveLength(1)
  expect(logs.filter(name => name.startsWith('dsh-superagent-other-'))).toHaveLength(25)
  expect(logs).toContain('dsh-superagent-20260901-000000-1.log')
}, 20_000)
it('reports a service whose Feishu bot setup could not check as running, and reads an answer with keys missing', async () => {
  const pid = sleeper()
  processes(service(pid))
  panes(pid)
  const feishu = { health: { runtime: { state: 'ready', detail: '' }, feishu: { state: 'paused', detail: '' } },
    setup: { problem: null, feishuProblem: { code: 'feishuNoBot', detail: 'No bot' } } }
  expect(await run('status', '--url', await answering(feishu, true))).toMatchObject({ code: 0 })
  server!.close()
  expect(await run('status', '--url', await answering({ health: { runtime: { state: 'ready' } } }, true))).toMatchObject({ code: 0 })
  server!.close()
  expect(await run('status', '--url', await answering({ health: { runtime: { state: 'error' } } }, true))).toMatchObject({ code: 1 })
})
it('exits 2 while a part such as a Source reports an error, which a restart does not fix, and prints what it reports', async () => {
  const pid = sleeper()
  processes(service(pid))
  panes(pid)
  const github = { health: { runtime: { state: 'ready', detail: '' }, github: { state: 'error', detail: 'bad token' } }, setup: {} }
  const url = await answering(github, true)
  const checked = await run('status', '--url', url)
  expect(checked.code).toBe(2)
  expect(JSON.parse(checked.stdout)).toMatchObject({ errors: { github: 'bad token' } })
  expect(await run('start', '--url', url, '--timeout', '10'))
    .toMatchObject({ code: 2, stdout: expect.stringContaining('github reports an error, which a restart does not fix: bad token') })
}, 20_000)
it('exits 3 while the service waits for setup, from status and from start, which a restart does not fix', async () => {
  const pid = sleeper()
  processes(service(pid))
  panes(pid)
  const waiting = { health: { runtime: { state: 'paused', detail: '' } },
    setup: { problem: { code: 'repositoryUnset', detail: 'The GitHub Source names no repository.' }, feishuProblem: null } }
  const url = await answering(waiting, true)
  expect(await run('status', '--url', url)).toMatchObject({ code: 3 })
  expect(await run('start', '--url', url, '--timeout', '10'))
    .toMatchObject({ code: 3, stdout: expect.stringContaining('waiting for setup: The GitHub Source names no repository.') })
}, 20_000)
it('restarts the service, and a restart whose graceful stop timed out does not keep recovery off', async () => {
  const url = await answering()
  const old = sleeper(), pid = sleeper()
  processes(service(old))
  panes(old)
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  const restarted = await run('restart', '--url', url, '--timeout', '10', '--stop-timeout', '5')
  expect(restarted).toMatchObject({ code: 0, stdout: expect.stringContaining('dsh-superagent stopped.') })
  expect(restarted.stdout).not.toContain('Automatic recovery is paused')
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(false)
  expect(readFileSync(join(control('superagent'), 'service.pid'), 'utf8')).toBe(`${pid}\n`)
  // A service that does not stop in time is left running, and the next check may restart it.
  rmSync(join(root, 'launched'))
  const hung = sleeper(true)
  processes(service(hung))
  panes(hung)
  expect(await run('restart', '--url', url, '--timeout', '10', '--stop-timeout', '1'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('Graceful stop timed out') })
  expect(await status('superagent')).toMatchObject({ manually_stopped: false })
}, 20_000)
it('refuses a second control operation while one holds the profile\'s lock', async () => {
  mkdirSync(control('superagent'), { recursive: true })
  const held = join(root, 'held')
  const holder = spawn('python3', ['-c', `import fcntl, pathlib, time
lock = open(${JSON.stringify(join(control('superagent'), 'operation.lock'))}, 'a')
fcntl.flock(lock, fcntl.LOCK_EX)
pathlib.Path(${JSON.stringify(held)}).touch()
time.sleep(30)`], { stdio: 'ignore' })
  sleepers.push(holder)
  while (!existsSync(held)) await new Promise(resolve => setTimeout(resolve, 50))
  expect(await run('status')).toMatchObject({ code: 1,
    stderr: expect.stringContaining('Another dsh-superagent control operation is in progress') })
}, 20_000)
it('refuses to start a service while no process runs it but something answers at its URL', async () => {
  const url = await answering(READY, true)
  expect(await run('start', '--url', url, '--timeout', '5'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('An existing orchestrator answers at this URL') })
  expect(readFileSync(join(root, 'tmux.log'),
    'utf8').split('---\n').filter(Boolean).map(call => call.split('\n')[0])).toEqual(['list-panes', 'has-session'])
}, 20_000)

it('checks only the recorded and tmux pane PIDs, never the whole process table', async () => {
  const recorded = sleeper(), pane = sleeper(), outside = sleeper()
  mkdirSync(control('superagent'), { recursive: true })
  writeFileSync(join(control('superagent'), 'service.pid'), `${recorded}\n`)
  processes(`${recorded} sleep sleep 60`, service(pane), service(outside))
  panes(pane, recorded)
  // The recorded PID belongs to another program now; an instance outside the profile's tmux session is not looked for.
  expect(await status('superagent')).toMatchObject({ pids: [pane] })
  expect(readFileSync(join(root, 'ps.log'), 'utf8').trim().split('\n'))
    .toEqual([`-ww -p ${recorded} -o pid=,ucomm=,args=`, `-ww -p ${pane} -o pid=,ucomm=,args=`])
  const listing = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n')[0]!.split('\n')
  expect(listing).toEqual(['list-panes', '-s', '-t', '=dsh-superagent', '-F', '#{pane_pid}', ''])
})

it('reuses the profile\'s tmux session when it holds a pane that is not the service', async () => {
  const url = await answering(READY, true)
  const stranger = sleeper()
  // The session outlives the service: its pane is some other program, and nothing answers as a DSH service.
  panes(stranger)
  processes(`${stranger} sleep sleep 60`)
  expect(await run('start', '--url', url, '--timeout', '5'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('An existing orchestrator answers at this URL') })
  // It never reached `new-session`, which would have refused the session that already exists.
  expect(readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').filter(Boolean).map(call => call.split('\n')[0]))
    .toEqual(['list-panes', 'has-session'])
}, 20_000)

it('adds a window to the profile\'s stale tmux session instead of failing on new-session', async () => {
  // The session survived its service: the pane now runs something else, and nothing answers at the URL.
  const url = await answering(READY)
  const stranger = sleeper()
  tmux(0) // the session exists
  panes(stranger)
  processes(`${stranger} sleep sleep 60`)
  writeFileSync(join(root, 'pane'), `${sleeper()}\n`) // the fake tmux prints this as the new pane's PID
  const result = await run('start', '--url', url, '--timeout', '5')
  expect(result.stderr).not.toContain('duplicate session')
  const calls = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').filter(Boolean)
  // The existing session is reused with a new window; `new-session` is never attempted.
  expect(calls.map(call => call.split('\n')[0]).slice(0, 3)).toEqual(['list-panes', 'has-session', 'new-window'])
}, 20_000)

it('lets the recovery unit restart only the launcher status code that monitoring can recover', async () => {
  const recoverRoot = mkdtempSync(join(tmpdir(), 'dsh recover '))
  cleanupDirectories.push(recoverRoot)
  mkdirSync(join(recoverRoot, 'scripts'), { recursive: true })
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent-recover'),
    join(recoverRoot, 'scripts', 'dsh-superagent-recover'))
  const calls = join(recoverRoot, 'calls')
  writeFileSync(join(recoverRoot, 'scripts', 'dsh-superagent'), `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
printf '%s\\n' "$DSH_RECOVER_OUTPUT"
exit "$DSH_RECOVER_STATUS"
`, { mode: 0o755 })
  const runRecover = (status: number, stopped?: boolean) =>
    new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      execFile(join(recoverRoot, 'scripts', 'dsh-superagent-recover'),
        ['--profile', 'superagent-sglang', '--url', 'http://127.0.0.1:3083', '--state-dir', '/tmp/superagent-sglang'],
        { env: { ...process.env, DSH_RECOVER_STATUS: String(status),
          DSH_RECOVER_OUTPUT: stopped === undefined ? '' : JSON.stringify({ pids: [], manually_stopped: stopped }, null, 2) } },
        (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }))
    })

  // As an ExecCondition, 0 lets systemd restart the deployment unit and 1 skips it without failing the recovery unit.
  expect(await runRecover(1, false)).toMatchObject({ code: 0, stdout: expect.stringContaining('"manually_stopped": false') })
  expect(await runRecover(1, true)).toMatchObject({ code: 1, stderr: expect.stringContaining('Intentional stop is active') })
  expect(await runRecover(1)).toMatchObject({ code: 1, stderr: expect.stringContaining('status reported no service state') })
  expect(await runRecover(0, false)).toMatchObject({ code: 1 })
  expect(await runRecover(2, false)).toMatchObject({ code: 1, stderr: expect.stringContaining('needs operator action') })
  expect(await runRecover(3, false)).toMatchObject({ code: 1, stderr: expect.stringContaining('needs operator action') })
  expect(new Set(readFileSync(calls, 'utf8').trim().split('\n')))
    .toEqual(new Set(['status --profile superagent-sglang --url http://127.0.0.1:3083 --state-dir /tmp/superagent-sglang']))
}, 20_000)
it('lets the recovery unit restart a deployment waiting for setup once its agent CLI changed after the service started', async () => {
  const recoverRoot = mkdtempSync(join(tmpdir(), 'dsh recover '))
  cleanupDirectories.push(recoverRoot)
  mkdirSync(join(recoverRoot, 'scripts'), { recursive: true })
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'dsh-superagent-recover'),
    join(recoverRoot, 'scripts', 'dsh-superagent-recover'))
  const calls = join(recoverRoot, 'calls')
  writeFileSync(join(recoverRoot, 'scripts', 'dsh-superagent'), `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
printf '%s\\n' '{ "manually_stopped": false }'
exit 3
`, { mode: 0o755 })
  const artifacts = join(recoverRoot, 'artifacts')
  const pid = join(artifacts, 'control', 'profiles', 'superagent-sglang', 'service.pid')
  mkdirSync(join(pid, '..'), { recursive: true })
  const cli = join(recoverRoot, 'agent cli')
  writeFileSync(pid, '1\n'); writeFileSync(cli, '')
  const at = (path: string, seconds: number) => utimesSync(path, seconds, seconds)
  const runRecover = (...extra: string[]) =>
    new Promise<{ code: number; stderr: string }>(resolve => {
      execFile(join(recoverRoot, 'scripts', 'dsh-superagent-recover'),
        [...extra, '--profile', 'superagent-sglang', '--url', 'http://127.0.0.1:3083', '--state-dir', '/tmp/superagent-sglang'],
        { env: { ...process.env, DSH_SUPERAGENT_ARTIFACTS: artifacts } },
        (error, _stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : 0, stderr }))
    })

  at(pid, 1_000); at(cli, 2_000)
  expect(await runRecover('--agent-cli', cli)).toMatchObject({ code: 0, stderr: expect.stringContaining('agent GitHub CLI changed') })
  expect(await runRecover()).toMatchObject({ code: 1, stderr: expect.stringContaining('needs operator action') })
  at(pid, 3_000)
  expect(await runRecover('--agent-cli', cli)).toMatchObject({ code: 1, stderr: expect.stringContaining('needs operator action') })
  expect(new Set(readFileSync(calls, 'utf8').trim().split('\n')))
    .toEqual(new Set(['status --profile superagent-sglang --url http://127.0.0.1:3083 --state-dir /tmp/superagent-sglang']))
}, 20_000)
it('starts the service in a new window of the profile\'s tmux session when the session exists', async () => {
  tmux(0)
  const url = await answering()
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  expect(await run('start', '--url', url, '--timeout', '10')).toMatchObject({ code: 0 })
  const calls = readFileSync(join(root, 'tmux.log'), 'utf8').split('---\n').map(call => call.split('\n'))
  expect(calls.find(call => call[0] === 'new-window')).toEqual(expect.arrayContaining(['-t', '=dsh-superagent:']))
  expect(calls.some(call => call[0] === 'new-session')).toBe(false)
  expect(new Set(readFileSync(join(root, 'tmux-sockets.log'), 'utf8').trim().split('\n')))
    .toEqual(new Set([expect.stringMatching(/^dsh-superagent-[a-f0-9]{16}$/)]))
}, 20_000)
it('exits 1 when the started service does not answer in time, and leaves its process running', async () => {
  const pid = sleeper()
  writeFileSync(join(root, 'pane'), `${pid}\n`)
  started(service(pid))
  expect(await run('start', '--url', 'http://127.0.0.1:9', '--timeout', '2'))
    .toMatchObject({ code: 1, stderr: expect.stringContaining('Startup health check timed out') })
  expect(() => process.kill(pid, 0)).not.toThrow()
}, 20_000)
it('does not signal a process that took the recorded service PID, and keeps a stop that timed out', async () => {
  mkdirSync(control('superagent'), { recursive: true })
  const other = sleeper()
  processes(`${other} sleep sleep 60`)
  writeFileSync(join(control('superagent'), 'service.pid'), `${other}\n`)
  expect(await run('stop', '--stop-timeout', '1')).toMatchObject({ code: 0 })
  expect(() => process.kill(other, 0)).not.toThrow()
  // A service that does not stop in time keeps the stop, so recovery does not start it again.
  rmSync(join(control('superagent'), 'manually-stopped'))
  const hung = sleeper(true)
  processes(service(hung))
  panes(hung)
  expect(await run('stop', '--stop-timeout', '1')).toMatchObject({ code: 1, stderr: expect.stringContaining('Graceful stop timed out') })
  expect(existsSync(join(control('superagent'), 'manually-stopped'))).toBe(true)
}, 20_000)
