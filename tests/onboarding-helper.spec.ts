import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'scripts', 'dsh-superagent-onboard')

function run(request: unknown): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = execFile(script, ['--dry-run'], { timeout: 10_000 })
    child.stdin?.end(JSON.stringify(request))
    let stdout = '', stderr = ''
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.once('error', error => resolve({ code: 1, stdout, stderr: String(error) }))
    child.once('close', code => resolve({ code: code ?? 0, stdout, stderr }))
  })
}

it('plans a person and deployment with derived server paths', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-onboard-plan-'))
  const person = await run({
    operation: 'person', login: 'alice', gatewayUser: 'gateway', gatewayGroup: 'gateway',
    checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(person).toMatchObject({ code: 0 })
  expect(JSON.parse(person.stdout)).toEqual({
    user: 'dsh-alice', home: `${baseDir}/people/alice`, dshHome: `${baseDir}/people/alice/dsh-home`,
  })

  const deployment = await run({
    operation: 'deployment', login: 'alice', id: 'widgets', repository: 'example-org/widgets',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
    usedPorts: ['http://127.0.0.1:3082'],
  })
  expect(deployment).toMatchObject({ code: 0 })
  expect(JSON.parse(deployment.stdout)).toMatchObject({
    id: 'widgets', profile: 'superagent-widgets', repository: 'example-org/widgets',
    profileTemplate: 'web',
    url: 'http://127.0.0.1:3083',
    stateDir: `${baseDir}/people/alice/deployments/widgets`,
    workspace: `${baseDir}/people/alice/worktrees/widgets`,
    tokenDir: `${baseDir}/gateway/tokens/widgets`,
    healthUnit: '/etc/systemd/system/dsh-superagent-person-alice-widgets-health.service',
    recoverUnit: '/etc/systemd/system/dsh-superagent-person-alice-widgets-recover.service',
    healthTimer: '/etc/systemd/system/dsh-superagent-person-alice-widgets-health.timer',
    tmpDir: `${baseDir}/people/alice/deployments/widgets/tmp`,
    tmpfiles: '/etc/tmpfiles.d/dsh-superagent-person-alice-widgets.conf',
  })

  const credentials = await run({
    operation: 'credentials', login: 'alice', id: 'widgets', githubToken: 'agent-github-token-1234',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(credentials).toMatchObject({ code: 0 })
  expect(JSON.parse(credentials.stdout)).toEqual({
    id: 'widgets', cli: `${baseDir}/people/alice/bin/agent-widgets`,
  })

  const lifecycle = await run({
    operation: 'lifecycle', login: 'alice', id: 'widgets', action: 'restart',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(lifecycle).toMatchObject({ code: 0 })
  expect(JSON.parse(lifecycle.stdout)).toEqual({
    id: 'widgets', action: 'restart', state: 'unchanged',
    unit: 'dsh-superagent-person-alice-widgets.service', output: '',
  })

  const status = await run({
    operation: 'status', login: 'alice', id: 'widgets',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(status).toMatchObject({ code: 0 })
  expect(JSON.parse(status.stdout)).toEqual({
    id: 'widgets', state: 'unchanged', unit: 'dsh-superagent-person-alice-widgets.service',
  })

  const logs = await run({
    operation: 'logs', login: 'alice', id: 'widgets', lines: 80,
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(logs).toMatchObject({ code: 0 })
  expect(JSON.parse(logs.stdout)).toEqual({
    id: 'widgets', state: 'unchanged', unit: 'dsh-superagent-person-alice-widgets.service', tail: '',
  })

  const removed = await run({
    operation: 'deployment-remove', login: 'alice', id: 'widgets',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
  })
  expect(removed).toMatchObject({ code: 0 })
  const plan = JSON.parse(removed.stdout) as { archive: string; archived: Record<string, string>; deleted: string[] }
  expect(plan).toMatchObject({
    id: 'widgets', removed: true,
    units: [
      'dsh-superagent-person-alice-widgets-health.timer', 'dsh-superagent-person-alice-widgets-health.service',
      'dsh-superagent-person-alice-widgets-recover.service', 'dsh-superagent-person-alice-widgets.service',
    ],
    archived: {
      stateDir: `${baseDir}/people/alice/deployments/widgets`,
      workspace: `${baseDir}/people/alice/worktrees/widgets`,
      profile: `${baseDir}/people/alice/dsh-home/profiles/superagent-widgets`,
    },
  })
  expect(plan.archive).toMatch(new RegExp(`^${baseDir}/people/alice/deployments/\\.removed/widgets-\\d{8}T\\d{6}Z$`))
  expect(plan.deleted).toEqual([
    '/etc/systemd/system/dsh-superagent-person-alice-widgets-health.timer',
    '/etc/systemd/system/dsh-superagent-person-alice-widgets-health.service',
    '/etc/systemd/system/dsh-superagent-person-alice-widgets-recover.service',
    '/etc/systemd/system/dsh-superagent-person-alice-widgets.service',
    '/etc/tmpfiles.d/dsh-superagent-person-alice-widgets.conf',
    '/etc/dsh-superagent/deployments/person-alice-widgets.env',
    `${baseDir}/people/alice/bin/agent-widgets`,
    `${baseDir}/gateway/tokens/widgets`,
  ])
  expect(plan.deleted.some(path => path.includes('/deployments/widgets'))).toBe(false)
})

it('keeps a deployment\'s temporary files on its state disk and removes them after a day unused', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    "state = Path('/var/lib/people/alice/deployments/widgets')",
    "sys.stdout.write(json.dumps([module['env_content']('superagent-widgets', 'http://127.0.0.1:3083', state, "
      + "Path('/var/lib/people/alice/artifacts'), Path('/var/lib/people/alice/dsh-home')), module['tmpfiles_content'](state)]))",
  ].join('\n')], { encoding: 'utf8' })
  const [env, tmpfiles] = JSON.parse(output) as [string, string]
  expect(env.split('\n')).toEqual(expect.arrayContaining([
    'TMPDIR="/var/lib/people/alice/deployments/widgets/tmp"',
    'NODE_COMPILE_CACHE="/var/lib/people/alice/deployments/widgets/tmp/node-compile-cache"',
  ]))
  // systemd reads the file as a shell would: a quoted path keeps a space in it part of the value.
  expect(execFileSync('sh', ['-c', `${env}printf '%s' "$TMPDIR"`], { encoding: 'utf8' })).toBe('/var/lib/people/alice/deployments/widgets/tmp')
  expect(tmpfiles).toBe('e /var/lib/people/alice/deployments/widgets/tmp - - - 1d\n')
})

it('checks as the person and restarts the deployment through its own unit when recovery may help', () => {
  const unit = execFileSync('python3', ['-c', [
    'import runpy, sys',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    "sys.stdout.write(module['recover_unit_content']('dsh-alice', '/opt/dsh-superagent', '/etc/example.env', "
      + "'superagent-widgets', 'http://127.0.0.1:3083', '/var/lib/widgets', '/var/lib/people/alice/bin/agent-widgets', "
      + "'dsh-superagent-person-alice-widgets.service'))",
  ].join('\n')], { encoding: 'utf8' })
  expect(unit).toContain('User=dsh-alice\n')
  expect(unit).toContain('ExecCondition=/opt/dsh-superagent/scripts/dsh-superagent-recover '
    + '--agent-cli /var/lib/people/alice/bin/agent-widgets --profile superagent-widgets '
    + '--url http://127.0.0.1:3083 --state-dir /var/lib/widgets\n')
  expect(unit).toContain('ExecStart=+systemctl restart dsh-superagent-person-alice-widgets.service\n')
  expect(unit).not.toContain('KillMode=')
})

it('allows stop and restart to outlive the launcher graceful-stop budget', () => {
  const timeouts = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, types',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'calls = []',
    "module['systemctl_state'] = lambda _unit: 'inactive'",
    'def run(command, **options):',
    '    if command[1] in ("start", "stop", "restart"):',
    '        calls.append((command[1], options["timeout"]))',
    "    return types.SimpleNamespace(returncode=0, stdout='', stderr='')",
    "module['subprocess'].run = run",
    "for action in ('start', 'stop', 'restart'):",
    "    module['systemctl_action']('alice', 'widgets', action, False)",
    'print(json.dumps(calls))',
  ].join('\n')], { encoding: 'utf8' })) as [string, number][]

  expect(timeouts).toEqual([['start', 300], ['stop', 340], ['restart', 340]])
})

it('repairs an existing person without rerunning useradd', () => {
  execFileSync('python3', ['-c', [
    'import runpy, tempfile, types',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'commands = []',
    "module['subprocess'].run = lambda *args, **kwargs: types.SimpleNamespace(returncode=0)",
    "module['run_checked'] = lambda command: commands.append(command)",
    "module['shutil'].chown = lambda *args, **kwargs: None",
    'modes = {}',
    "module['os'].chmod = lambda path, mode: modes.__setitem__(str(path), mode)",
    'with tempfile.TemporaryDirectory() as base:',
    "    result = module['create_person']('alice', Path(base), False)",
    '    assert commands == []',
    "    assert modes[result['home']] == 0o700",
    "    assert Path(result['home']).is_dir()",
  ].join('\n')])
})

it('plans worker grants as the person, without following symbolic links, and none on the session store', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-onboard-worker-'))
  const home = `${baseDir}/people/alice`
  const state = `${home}/deployments/widgets`
  execFileSync('mkdir', ['-p', `${home}/bin`, `${home}/.kube`, `${home}/dsh-home`, `${state}/work/ticket`, `${state}/worker-bin`, `${state}/tmp`])
  execFileSync('touch', [`${home}/bin/agent-widgets`, `${home}/bin/other`, `${home}/.kube/nexus-compiler-agent`,
    `${home}/dsh-home/session`, `${state}/work/ticket/file`, `${state}/worker-bin/gh`, `${state}/tmp/file`, `${state}/orchestrator.sqlite`])
  const outside = mkdtempSync(join(tmpdir(), 'dsh-onboard-outside-'))
  execFileSync('touch', [`${outside}/shadow`])
  execFileSync('ln', ['-s', `${outside}/shadow`, `${home}/.kube/config`])
  execFileSync('ln', ['-s', outside, `${home}/worktrees`])
  execFileSync('ln', ['-s', outside, `${state}/work/escape`])
  const worker = await run({ operation: 'worker', login: 'alice', gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir })
  expect(worker).toMatchObject({ code: 0 })
  const plan = JSON.parse(worker.stdout) as { commands: string[][] }
  expect(plan).toMatchObject({
    user: 'dsh-alice-w', home: `${baseDir}/workers/alice`, sudoers: '/etc/sudoers.d/dsh-superagent-worker-alice',
    sudoersContent: 'dsh-alice ALL=(dsh-alice-w) NOPASSWD:SETENV: ALL\n',
  })
  for (const command of plan.commands) {
    expect(command.slice(0, 4)).toEqual(['runuser', '-u', 'dsh-alice', '--'])
    expect(command).toContain('-P')
  }

  // Run each command with setfacl replaced by echo, and without the owner filter, to list what it would change.
  const touched = new Map<string, string>()
  for (const command of plan.commands) {
    const argv = command.slice(4).filter((arg, index, all) => arg !== '-user' && all[index - 1] !== '-user')
      .map(arg => arg === 'setfacl' ? 'echo' : arg)
    for (const line of execFileSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }).trim().split('\n')) {
      const [, , entries, ...paths] = line.split(' ')
      for (const path of paths) touched.set(path, entries!)
    }
  }
  expect(Object.fromEntries(touched)).toEqual({
    [home]: 'u:dsh-alice-w:x',
    [`${home}/bin/agent-widgets`]: 'u:dsh-alice-w:rX',
    [`${home}/.kube`]: 'u:dsh-alice-w:rX,d:u:dsh-alice-w:rX',
    [`${home}/.kube/nexus-compiler-agent`]: 'u:dsh-alice-w:rX',
    [`${home}/deployments`]: 'u:dsh-alice-w:x',
    [state]: 'u:dsh-alice-w:x',
    [`${state}/work`]: 'u:dsh-alice-w:rwX,d:u:dsh-alice-w:rwX,d:u:dsh-alice:rwX',
    [`${state}/work/ticket`]: 'u:dsh-alice-w:rwX,d:u:dsh-alice-w:rwX,d:u:dsh-alice:rwX',
    [`${state}/work/ticket/file`]: 'u:dsh-alice-w:rwX',
    [`${state}/worker-bin`]: 'u:dsh-alice-w:rX,d:u:dsh-alice-w:rX',
    [`${state}/worker-bin/gh`]: 'u:dsh-alice-w:rX',
    [`${state}/tmp`]: 'u:dsh-alice-w:rwX,d:u:dsh-alice-w:rwX,d:u:dsh-alice:rwX',
    [`${state}/tmp/file`]: 'u:dsh-alice-w:rwX',
  })

  const long = await run({ operation: 'worker', login: 'a'.repeat(39), gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir })
  expect(JSON.parse(long.stdout).user).toMatch(/^dsh-w-[0-9a-f]{16}$/)
})

it('creates the worker user, grants and a visudo-checked sudoers rule', () => {
  execFileSync('python3', ['-c', [
    'import runpy, tempfile, types',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})['worker'].__globals__`,
    'commands = []',
    "module['subprocess'].run = lambda *args, **kwargs: types.SimpleNamespace(returncode=2)",
    "module['run_checked'] = lambda command: commands.append(command)",
    "module['shutil'].chown = lambda *args, **kwargs: None",
    'with tempfile.TemporaryDirectory() as base, tempfile.TemporaryDirectory() as etc:',
    "    original = module['worker_plan']",
    "    def plan(login, root):",
    "        user, person_user, person_home, home, result = original(login, root)",
    "        return user, person_user, person_home, home, {**result, 'sudoers': f'{etc}/dsh-superagent-worker-alice'}",
    "    module['worker_plan'] = plan",
    "    result = module['worker']({'login': 'alice', 'gatewayUser': 'gateway', 'gatewayGroup': 'gateway', 'checkout': '/opt/dsh-superagent', 'baseDir': base}, False)",
    "    names = [command[4] if command[0] == 'runuser' else command[0] for command in commands]",
    "    assert names == ['useradd', 'useradd', 'setfacl', 'find', 'visudo'], names",
    "    assert commands[1][-1] == 'dsh-alice-w'",
    "    assert Path(result['sudoers']).read_text() == 'dsh-alice ALL=(dsh-alice-w) NOPASSWD:SETENV: ALL\\n'",
    "    assert oct(Path(result['sudoers']).stat().st_mode & 0o777) == '0o440'",
    "    assert oct(Path(result['home']).stat().st_mode & 0o777) == '0o700'",
  ].join('\n')])
})

it('grants the worker the rewritten agent CLI again when credentials replace it', () => {
  execFileSync('python3', ['-c', [
    'import runpy, tempfile, types',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})['credentials'].__globals__`,
    'commands = []',
    "module['subprocess'].run = lambda *args, **kwargs: types.SimpleNamespace(returncode=0)",
    "module['run_checked'] = lambda command: commands.append(command)",
    "module['shutil'].chown = lambda *args, **kwargs: None",
    'with tempfile.TemporaryDirectory() as base:',
    "    result = module['credentials']({'operation': 'credentials', 'login': 'alice', 'id': 'widgets', 'githubToken': 'agent-github-token-1234', 'gatewayUser': 'gateway', 'gatewayGroup': 'gateway', 'checkout': '/opt/dsh-superagent', 'baseDir': base}, False)",
    "    assert commands == [['runuser', '-u', 'dsh-alice', '--', 'setfacl', '-P', '-m', 'u:dsh-alice-w:rX', result['cli']]], commands",
  ].join('\n')])
})

it('archives a removed deployment\'s state and revokes only its proxy keys', () => {
  execFileSync('python3', ['-c', [
    'import runpy, tempfile, types',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})['deployment_remove'].__globals__`,
    'calls, patched = [], []',
    "module['subprocess'].run = lambda command, **kwargs: calls.append(command) or types.SimpleNamespace(returncode=0)",
    "module['run_checked'] = lambda command: calls.append(command)",
    'def management(state, method, suffix, body=None):',
    "    if method == 'GET':",
    "        return ['dsh-widgets-old', 'dsh-widgets-new', 'dsh-widgets2-key', 'dsh-t-ticket-key']",
    '    patched.append(body)',
    "module['management_request'] = management",
    'with tempfile.TemporaryDirectory() as base:',
    '    root = Path(base)',
    "    home = root / 'people' / 'alice'",
    "    for path in [home / 'deployments' / 'widgets' / 'backup-1', home / 'worktrees' / 'widgets',",
    "                 home / 'dsh-home' / 'profiles' / 'superagent-widgets', root / 'gateway' / 'tokens' / 'widgets',",
    "                 root / 'model-proxies' / 'alice', home / 'bin']:",
    '        path.mkdir(parents=True)',
    "    (home / 'deployments' / 'widgets' / 'backup-1' / 'session.db').write_text('kept')",
    "    (home / 'bin' / 'agent-widgets').write_text('wrapper')",
    "    (root / 'model-proxies' / 'alice' / 'management-secret').write_text('secret')",
    "    result = module['deployment_remove']({'login': 'alice', 'id': 'widgets', 'gatewayUser': 'gateway', 'gatewayGroup': 'gateway', 'checkout': '/opt/dsh-superagent', 'baseDir': base}, False)",
    "    archive = Path(result['archive'])",
    "    assert (archive / 'stateDir' / 'backup-1' / 'session.db').read_text() == 'kept'",
    "    assert sorted(result['archived']) == ['profile', 'stateDir', 'workspace'], result",
    "    assert not (home / 'deployments' / 'widgets').exists()",
    "    assert not (home / 'worktrees' / 'widgets').exists()",
    "    assert not (home / 'bin' / 'agent-widgets').exists()",
    "    assert not (root / 'gateway' / 'tokens' / 'widgets').exists()",
    "    assert patched == [['dsh-widgets2-key', 'dsh-t-ticket-key']], patched",
    "    assert ['systemctl', 'disable', '--now', 'dsh-superagent-person-alice-widgets.service'] in calls, calls",
    "    assert calls[-1] == ['systemctl', 'daemon-reload'], calls",
  ].join('\n')])
})

it('rejects invalid names instead of deriving unsafe paths', async () => {
  const invalidRemove = await run({
    operation: 'deployment-remove', login: 'alice', id: '../widgets',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(invalidRemove).toMatchObject({ code: 1, stderr: expect.stringContaining('invalid deployment id') })

  const invalid = await run({
    operation: 'deployment', login: 'alice;rm', id: 'widgets', repository: 'example-org/widgets',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(invalid).toMatchObject({ code: 1, stderr: expect.stringContaining('invalid login') })

  const invalidToken = await run({
    operation: 'credentials', login: 'alice', id: 'widgets', githubToken: 'short-token',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(invalidToken).toMatchObject({ code: 1, stderr: expect.stringContaining('invalid GitHub token') })

  const invalidAction = await run({
    operation: 'lifecycle', login: 'alice', id: 'widgets', action: 'shell',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(invalidAction).toMatchObject({ code: 1, stderr: expect.stringContaining('action must be') })

  const invalidLines = await run({
    operation: 'logs', login: 'alice', id: 'widgets', lines: 81,
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(invalidLines).toMatchObject({ code: 1, stderr: expect.stringContaining('lines must be between') })

  const longLogin = await run({
    operation: 'person', login: 'A'.repeat(39), gatewayUser: 'gateway', gatewayGroup: 'gateway',
    checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  })
  expect(longLogin).toMatchObject({ code: 0 })
  const user = JSON.parse(longLogin.stdout).user as string
  expect(user).toMatch(/^dsh-[a-z0-9-]{1,28}$/)
  expect(user.length).toBeLessThanOrEqual(32)
})

it('plans a protected model proxy on a dedicated Linux identity', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-proxy-plan-'))
  const result = await run({
    operation: 'model-proxy', action: 'ensure', login: 'alice',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir,
    modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
  })
  expect(result).toMatchObject({ code: 0 })
  const plan = JSON.parse(result.stdout) as Record<string, unknown>
  expect(plan).toMatchObject({
    user: 'dsh-alice-models',
    stateDir: `${baseDir}/model-proxies/alice`,
    legacyStateDir: `${baseDir}/people/alice/model-proxy`,
    config: `${baseDir}/model-proxies/alice/config.yaml`,
    authDir: `${baseDir}/model-proxies/alice/auth`,
    managementSecret: `${baseDir}/model-proxies/alice/management-secret`,
    unit: 'dsh-superagent-person-alice-model-proxy.service',
  })
  expect(plan.unitContent).toContain('User=dsh-alice-models')
  expect(plan.unitContent).toContain('ProtectHome=yes')
  expect(plan.unitContent).toContain('ProtectSystem=strict')
  expect(plan.unitContent).toContain(`ReadWritePaths=${baseDir}/model-proxies/alice`)
})

it('derives a short model-proxy user for long GitHub logins', async () => {
  const result = await run({
    operation: 'model-proxy', action: 'ensure', login: 'A'.repeat(39),
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent',
    baseDir: '/var/lib/dsh-superagent',
    modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
  })
  expect(result).toMatchObject({ code: 0 })
  const user = JSON.parse(result.stdout).user as string
  expect(user).toMatch(/^dsh-m-[a-f0-9]{16}$/)
  expect(user.length).toBeLessThanOrEqual(32)
})

it('rejects unbounded model-proxy configuration', async () => {
  const missing = await run({
    operation: 'model-proxy', action: 'ensure', login: 'alice',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent',
    baseDir: '/var/lib/dsh-superagent',
  })
  expect(missing).toMatchObject({ code: 1, stderr: expect.stringContaining('modelProxy configuration is required') })

  const invalid = await run({
    operation: 'model-proxy', action: 'status', login: 'alice',
    gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent',
    baseDir: '/var/lib/dsh-superagent',
    modelProxy: { binary: 'relative', portRange: { start: 80, end: 90 } },
  })
  expect(invalid).toMatchObject({ code: 1, stderr: expect.stringContaining('absolute path') })
})

it('defaults Claude login expiry when the proxy omits it', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["claude_start"].__globals__',
    'overrides["config"] = lambda _request: ('
      + '"gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'overrides["model_proxy_plan"] = lambda _login, _base: ("model-user", "/tmp", None, {})',
    'overrides["management_request"] = lambda _state, _method, _suffix: {'
      + '"status": "ok", "url": "https://claude.example/authorize", "state": "state-token", "expires_at": None}',
    'value = module["claude_start"]({'
      + '"login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway", '
      + '"checkout": "/opt/dsh-superagent", "baseDir": "/tmp"'
      + '}, False)',
    'print(json.dumps(value))',
  ].join('\n')], { encoding: 'utf8' }))

  expect(result).toMatchObject({
    url: 'https://claude.example/authorize',
    state: 'state-token',
  })
  expect(result.expiresAt).toMatch(/Z$/)
  expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now())
})

it('reports expired Claude authorization as auth-expired', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["model_proxy_status"].__globals__',
    'overrides["config"] = lambda _request: ('
      + '"gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'overrides["model_proxy_config"] = lambda _request: ("/opt/cliproxyapi/cli-proxy-api", 8317, 8416)',
    'def model_proxy_plan(_login, _base):',
    '    return ("model-user", Path(_base) / "model-proxies" / "alice", None, {"unit": "unit.service"})',
    'overrides["model_proxy_plan"] = model_proxy_plan',
    'overrides["allocate_model_proxy_port"] = lambda _login, _state, _start, _end: 8317',
    'overrides["systemctl_state"] = lambda _unit: "active"',
    'def management_request(_state, method, suffix, body=None):',
    '    if suffix == "/config/access/api-keys": return []',
    '    if suffix == "/config/api-keys/openai-compatibility": return []',
    '    if method == "PATCH" and suffix == "/credentials/fields":',
    '        if body["name"] == "claude.json": raise module["ManagementHTTPError"](404)',
    '        return {"status": "ok"}',
    '    raise AssertionError(suffix)',
    'overrides["management_request"] = management_request',
    'with tempfile.TemporaryDirectory() as base:',
    '    state = Path(base) / "model-proxies" / "alice"',
    '    auth = state / "auth"',
    '    auth.mkdir(parents=True)',
    '    (auth / "claude.json").write_text(json.dumps({',
    '        "type": "claude", "access_token": "opaque", "expired": "2026-01-01T00:00:00Z",',
    '        "last_refresh": "2025-12-31T00:00:00Z"',
    '    }))',
    '    (state / "config.yaml").write_text("force-model-prefix: true\\n")',
    '    (auth / "nexus13.json").write_text(json.dumps({',
    '        "type": "claude", "prefix": "nexus13", "access_token": "opaque",',
    '        "expired": "2099-01-01T00:00:00Z"',
    '    }))',
    '    (auth / "second.json").write_text(json.dumps({',
    '        "type": "claude", "email": "bob@example.com", "access_token": "opaque",',
    '        "expired": "2025-06-01T00:00:00Z"',
    '    }))',
    '    value = module["model_proxy_status"]({',
    '        "login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway",',
    '        "checkout": "/opt/dsh-superagent", "baseDir": base, "deploymentIds": []',
    '    }, False)',
    '    print(json.dumps(value))',
  ].join('\n')], { encoding: 'utf8' })) as {
    providers: { id: string; state: string; expiresAt?: string }[]
    anthropicAccounts: { id: string; name: string; state: string; sharedPool: boolean; prefix: string; prefixError?: string }[]
  }

  expect(result.providers).toMatchObject([
    expect.objectContaining({ id: 'one-nexus', state: 'missing' }),
    expect.objectContaining({ id: 'openai', state: 'missing' }),
    expect.objectContaining({ id: 'claude', label: 'Anthropic', state: 'auth-expired', expiresAt: '2026-01-01T00:00:00Z' }),
  ])
  expect(result.anthropicAccounts).toEqual([
    { id: 'claude.json', name: 'claude', state: 'auth-expired', sharedPool: true, prefix: '',
      prefixError: 'Prefix assignment failed with HTTP 404' },
    { id: 'nexus13.json', name: 'nexus13', state: 'connected', sharedPool: false, prefix: 'nexus13' },
    { id: 'second.json', name: 'bob@example.com', state: 'auth-expired', sharedPool: false, prefix: 'bob' },
  ])
})

it('gives each unprefixed Anthropic account its own stable model prefix while the proxy serves bare ids too', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["model_proxy_status"].__globals__',
    'overrides["config"] = lambda _request: ('
      + '"gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'overrides["model_proxy_config"] = lambda _request: ("/opt/cliproxyapi/cli-proxy-api", 8317, 8416)',
    'def model_proxy_plan(_login, _base):',
    '    return ("model-user", Path(_base) / "model-proxies" / "alice", None, {"unit": "unit.service"})',
    'overrides["model_proxy_plan"] = model_proxy_plan',
    'overrides["allocate_model_proxy_port"] = lambda _login, _state, _start, _end: 8317',
    'overrides["systemctl_state"] = lambda _unit: "active"',
    'patches = []',
    'def management_request(_state, method, suffix, body=None):',
    '    if suffix == "/config/access/api-keys": return []',
    '    if suffix == "/config/api-keys/openai-compatibility": return []',
    '    if method == "PATCH" and suffix == "/credentials/fields":',
    '        patches.append(body)',
    '        if body["name"] == "refused.json": raise module["ManagementHTTPError"](404)',
    '        return {"status": "ok"}',
    '    raise AssertionError(suffix)',
    'overrides["management_request"] = management_request',
    'with tempfile.TemporaryDirectory() as base:',
    '    state = Path(base) / "model-proxies" / "alice"',
    '    auth = state / "auth"',
    '    auth.mkdir(parents=True)',
    '    (state / "config.yaml").write_text("routing:\\n  force-model-prefix: false\\n")',
    '    for name, email in [("a.json", "bob@example.com"), ("b.json", "Bob@other.example"), ("refused.json", "")]:',
    '        (auth / name).write_text(json.dumps({"type": "claude", "email": email, "access_token": "opaque"}))',
    '    (auth / "c.json").write_text(json.dumps({"type": "claude", "prefix": "team", "access_token": "opaque"}))',
    '    value = module["model_proxy_status"]({',
    '        "login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway",',
    '        "checkout": "/opt/dsh-superagent", "baseDir": base, "deploymentIds": []',
    '    }, False)',
    '    print(json.dumps({"accounts": value["anthropicAccounts"], "patches": patches}))',
  ].join('\n')], { encoding: 'utf8' })) as {
    accounts: { id: string; prefix: string; sharedPool: boolean }[]
    patches: { name: string; prefix: string }[]
  }

  const second = result.patches[1]!.prefix
  expect(second).toMatch(/^bob-[0-9a-f]{6}$/)
  expect(result.patches).toEqual([{ name: 'a.json', prefix: 'bob' }, { name: 'b.json', prefix: second },
    { name: 'refused.json', prefix: 'refused' }])
  expect(result.accounts.map(({ id, prefix, sharedPool }) => ({ id, prefix, sharedPool }))).toEqual([
    { id: 'a.json', prefix: 'bob', sharedPool: true },
    { id: 'b.json', prefix: second, sharedPool: true },
    { id: 'c.json', prefix: 'team', sharedPool: true },
    { id: 'refused.json', prefix: '', sharedPool: true },
  ])
})

it('removes only an existing Anthropic credential through the proxy management API', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["claude_remove"].__globals__',
    'overrides["config"] = lambda _request: ("gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'def model_proxy_plan(_login, _base):',
    '    return ("model-user", Path(_base) / "model-proxies" / "alice", None, {})',
    'overrides["model_proxy_plan"] = model_proxy_plan',
    'calls = []',
    'overrides["management_request"] = lambda _state, method, suffix, _body=None: calls.append([method, suffix])',
    'def attempt(account):',
    '    try:',
    '        return module["claude_remove"]({"login": "alice", "account": account, "baseDir": base}, False)',
    '    except module["OnboardingError"] as error:',
    '        return str(error)',
    'with tempfile.TemporaryDirectory() as base:',
    '    auth = Path(base) / "model-proxies" / "alice" / "auth"',
    '    auth.mkdir(parents=True)',
    '    (auth / "claude-bob@example.com.json").write_text(json.dumps({"type": "claude"}))',
    '    (auth / "codex.json").write_text(json.dumps({"type": "codex"}))',
    '    print(json.dumps({',
    '        "removed": attempt("claude-bob@example.com.json"),',
    '        "missing": attempt("absent.json"),',
    '        "other": attempt("codex.json"),',
    '        "traversal": attempt("../alice.json"),',
    '        "calls": calls,',
    '    }))',
  ].join('\n')], { encoding: 'utf8' })) as Record<string, unknown>

  expect(result).toEqual({
    removed: { removed: true },
    missing: 'Anthropic account is not signed in to the model proxy',
    other: 'credential is not an Anthropic account',
    traversal: expect.stringContaining('Anthropic account'),
    calls: [['DELETE', '/credentials?name=claude-bob%40example.com.json']],
  })
})

it('allocates stable, distinct proxy ports for multiple protected people', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-proxy-ports-'))
  const modelProxy = { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 8416 } }
  const plan = async (login: string): Promise<number> => {
    const result = await run({
      operation: 'model-proxy', action: 'ensure', login,
      gatewayUser: 'gateway', gatewayGroup: 'gateway', checkout: '/opt/dsh-superagent', baseDir, modelProxy,
    })
    expect(result).toMatchObject({ code: 0 })
    const port = JSON.parse(result.stdout).port as number
    expect(port).toBeGreaterThanOrEqual(8317)
    expect(port).toBeLessThanOrEqual(8416)
    return port
  }
  const alice = await plan('alice')
  const bob = await plan('bob')
  expect(alice).not.toBe(bob)
  expect(await plan('alice')).toBe(alice)
})

it('reuses an assigned port and skips ports already owned by another protected person', () => {
  const ports = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    'import yaml',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    "module['port_is_available'] = lambda _port: True",
    'with tempfile.TemporaryDirectory() as base:',
    '    root = Path(base) / "model-proxies"',
    '    alice = root / "alice"',
    '    bob = root / "bob"',
    '    alice.mkdir(parents=True)',
    '    bob.mkdir(parents=True)',
    '    first = module["allocate_model_proxy_port"]("alice", alice, 8317, 8416)',
    '    (alice / "config.yaml").write_text(yaml.safe_dump({"port": first}))',
    '    reused = module["allocate_model_proxy_port"]("alice", alice, 8317, 8416)',
    '    second = module["allocate_model_proxy_port"]("bob", bob, 8317, 8416)',
    '    print(json.dumps({"first": first, "reused": reused, "second": second}))',
  ].join('\n')], { encoding: 'utf8' })) as { first: number; reused: number; second: number }
  expect(ports.reused).toBe(ports.first)
  expect(ports.second).not.toBe(ports.first)
})

it('reads protected proxy ports from legacy and v8 config layouts', () => {
  const ports = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    'import yaml',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'with tempfile.TemporaryDirectory() as base:',
    '    state = Path(base)',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"port": 8401}))',
    '    legacy = module["configured_model_proxy_port"](state)',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"server": {"port": 8402}}))',
    '    v8 = module["configured_model_proxy_port"](state)',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"server": {"port": True}, "port": 8403}))',
    '    legacy_fallback = module["configured_model_proxy_port"](state)',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"server": {}}))',
    '    missing = module["configured_model_proxy_port"](state)',
    '    print(json.dumps({"legacy": legacy, "v8": v8, "legacyFallback": legacy_fallback, "missing": missing}))',
  ].join('\n')], { encoding: 'utf8' })) as {
    legacy: number
    v8: number
    legacyFallback: number
    missing: null
  }
  expect(ports).toEqual({ legacy: 8401, v8: 8402, legacyFallback: 8403, missing: null })
})

it('reports a controlled error when protected proxy management has no port', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    'import yaml',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'with tempfile.TemporaryDirectory() as base:',
    '    state = Path(base)',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"server": {}}))',
    '    (state / "management-secret").write_text("management-secret")',
    '    try:',
    '        module["management_request"](state, "GET", "/config/access/api-keys")',
    '    except Exception as error:',
    '        print(json.dumps({"type": type(error).__name__, "message": str(error)}))',
  ].join('\n')], { encoding: 'utf8' }))
  expect(result).toEqual({
    type: 'OnboardingError',
    message: 'model proxy config has no valid port',
  })
})

it('treats a missing provider list as empty when setting a provider key', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-proxy-providers-'))
  const state = join(baseDir, 'model-proxies', 'alice')
  execFileSync('mkdir', ['-p', state])
  execFileSync('python3', ['-c', [
    'import yaml',
    'from pathlib import Path',
    `state = Path(${JSON.stringify(state)})`,
    '(state / "config.yaml").write_text(yaml.safe_dump({"server": {"port": 8401}}))',
    '(state / "management-secret").write_text("management-secret")',
  ].join('\n')])

  const result = execFileSync('python3', ['-c', [
    'import json, runpy',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'requests = []',
    'def request(_state, method, suffix, body=None, secret=None):',
    '    if method == "GET":',
    '        raise module["ManagementHTTPError"](404)',
    '    requests.append(body)',
    '    return None',
    "module['provider_key_set'].__globals__['management_request'] = request",
    'value = module["provider_key_set"]({',
    '    "login": "alice", "provider": "one-nexus", "apiKey": "replacement-key",',
    `    "gatewayUser": "gateway", "gatewayGroup": "gateway", "checkout": "/opt/dsh-superagent", "baseDir": ${JSON.stringify(baseDir)},`,
    '    "modelProxy": {"binary": "/opt/cliproxyapi/cli-proxy-api", "portRange": {"start": 8317, "end": 9316}},',
    '}, False)',
    'print(json.dumps({"result": value, "names": [item["name"] for item in requests[0]], '
      + '"cooling": [item.get("disable-cooling") for item in requests[0]]}))',
  ].join('\n')], { encoding: 'utf8' })

  expect(JSON.parse(result)).toEqual({
    result: { provider: 'one-nexus', configured: true }, names: ['one-nexus'], cooling: [true],
  })
})

it('adds supported OpenAI replay models without dropping existing provider models', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-proxy-providers-'))
  const state = join(baseDir, 'model-proxies', 'alice')
  execFileSync('mkdir', ['-p', state])
  execFileSync('python3', ['-c', [
    'import yaml',
    'from pathlib import Path',
    `state = Path(${JSON.stringify(state)})`,
    '(state / "config.yaml").write_text(yaml.safe_dump({"server": {"port": 8401}}))',
    '(state / "management-secret").write_text("management-secret")',
  ].join('\n')])

  const result = execFileSync('python3', ['-c', [
    'import json, runpy, types',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'requests = []',
    'def request(_state, method, suffix, body=None, secret=None):',
    '    if method == "GET":',
    '        return [{"name": "openai", "base-url": "https://api.openai.com/v1", "keys": [{"api-key": "old"}], '
      + '"models": [{"name": "custom-model", "alias": "custom-model"}]}]',
    '    requests.append(body)',
    '    return None',
    "module['provider_key_set'].__globals__['management_request'] = request",
    'value = module["provider_key_set"]({',
    '    "login": "alice", "provider": "openai", "apiKey": "replacement-key",',
    `    "gatewayUser": "gateway", "gatewayGroup": "gateway", "checkout": "/opt/dsh-superagent", "baseDir": ${JSON.stringify(baseDir)},`,
    '    "modelProxy": {"binary": "/opt/cliproxyapi/cli-proxy-api", "portRange": {"start": 8317, "end": 9316}},',
    '}, False)',
    'print(json.dumps({"result": value, "models": [item["name"] for item in requests[0][0]["models"]], '
      + '"cooling": requests[0][0].get("disable-cooling")}))',
  ].join('\n')], { encoding: 'utf8' })

  expect(JSON.parse(result)).toEqual({
    result: { provider: 'openai', configured: true },
    models: ['custom-model', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-5.6-sol'],
    cooling: true,
  })
})

const caData = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIfixture\n-----END CERTIFICATE-----\n').toString('base64')
const clusterRequest = (overrides: Record<string, unknown> = {}) => ({
  operation: 'cluster', action: 'connect', login: 'alice', gatewayUser: 'gateway', gatewayGroup: 'gateway',
  checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
  modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
  clusters: { publicAddress: '203.0.113.7' },
  name: 'mi355x-a', chips: ['mi355x'], route: { host: 'bastion.example.com', user: 'ops', apiHostPort: '10.0.0.10:6443' },
  caData, minterToken: 'minter-token-fixture-0123456789',
  ...overrides,
})

it('plans a cluster connect as a per-person tunnel unit without echoing the minter token', async () => {
  const result = await run(clusterRequest())
  expect(result).toMatchObject({ code: 0 })
  const plan = JSON.parse(result.stdout) as Record<string, string>
  expect(plan).toMatchObject({
    name: 'mi355x-a', context: 'mi355x-a', state: 'host-key-pending',
    unit: 'dsh-superagent-person-alice-cluster-mi355x-a.service',
    renewTimer: 'dsh-superagent-person-alice-cluster-renew.timer',
    kubeconfig: '/var/lib/dsh-superagent/people/alice/.kube/clusters',
    index: '/var/lib/dsh-superagent/people/alice/.kube/clusters.json',
  })
  expect(plan.unitContent).toContain('Restart=always')
  expect(plan.unitContent).toMatch(/-N .*-L 127\.0\.0\.1:\d+:10\.0\.0\.10:6443 ops@bastion\.example\.com/)
  expect(result.stdout).not.toContain('minter-token-fixture')
  expect(result.stdout).not.toContain(caData)
})

it('refuses cluster requests carrying paths, shell text, or an unknown action', async () => {
  const refused = [
    clusterRequest({ action: 'exec' }),
    clusterRequest({ name: '../etc' }),
    clusterRequest({ name: 'Upper' }),
    clusterRequest({ name: 'a'.repeat(33) }),
    clusterRequest({ namespace: 'ns;rm -rf /' }),
    clusterRequest({ namespace: '/etc/passwd' }),
    clusterRequest({ chips: ['$(id)'] }),
    clusterRequest({ route: { host: 'host;id', user: 'ops', apiHostPort: '10.0.0.10:6443' } }),
    clusterRequest({ route: { host: '-oProxyCommand=id', user: 'ops', apiHostPort: '10.0.0.10:6443' } }),
    clusterRequest({ route: { host: 'bastion', user: 'ops', apiHostPort: '10.0.0.10:6443 -R 1:x:1' } }),
    clusterRequest({ route: { host: 'bastion', user: 'ops', apiHostPort: '/run/sock:6443' } }),
    clusterRequest({ route: 'bastion' }),
    clusterRequest({ tlsServerName: 'name`id`' }),
    clusterRequest({ caData: 'bm90IGEgY2VydA==' }),
    clusterRequest({ minterToken: 'short' }),
    clusterRequest({ clusters: { publicAddress: 'not-an-ip' } }),
  ]
  for (const request of refused) {
    const result = await run(request)
    expect(result.code, JSON.stringify(request)).not.toBe(0)
    expect(result.stdout).not.toContain('minter-token-fixture')
  }
})

it('names cluster contexts, renews at a third of the lifetime, and keeps secrets out of the index', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys, tempfile, yaml',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    "settings = {'name': 'a', 'namespace': 'other', 'chips': ['mi355x'], 'state': 'connected', 'expiresAt': '2026-12-05T00:00:00Z',",
    "            'caData': 'Q0E=', 'tlsServerName': '10.0.0.10', 'port': 8400, 'minterToken': 'never'}",
    'directory = Path(tempfile.mkdtemp())',
    "(directory / 'agent-token').write_text('agent-token-fixture')",
    'sys.stdout.write(json.dumps({',
    "  'contexts': [module['cluster_context']('a', 'supercompiler'), module['cluster_context']('a', 'other')],",
    "  'renew': [module['needs_renewal'](0, 86400, now) for now in (57599, 57601)],",
    "  'index': module['cluster_index_entry'](settings),",
    "  'key': module['authorized_key_line']('ssh-ed25519 AAAAkey tunnel\\n', '10.0.0.10:6443', '203.0.113.7'),",
    "  'kubeconfig': yaml.safe_load(module['cluster_kubeconfig']([(directory, settings)])),",
    '}))',
  ].join('\n')], { encoding: 'utf8' })
  const result = JSON.parse(output) as {
    contexts: string[]; renew: boolean[]; index: Record<string, unknown>; key: string
    kubeconfig: { clusters: { name: string; cluster: Record<string, string> }[]; contexts: { name: string; context: Record<string, string> }[]; 'current-context': string }
  }
  expect(result.contexts).toEqual(['a', 'a/other'])
  expect(result.renew).toEqual([false, true])
  expect(result.index).toEqual({ name: 'a', context: 'a/other', namespace: 'other', chips: ['mi355x'], state: 'connected', expiresAt: '2026-12-05T00:00:00Z' })
  expect(result.key).toBe('restrict,port-forwarding,permitopen="10.0.0.10:6443",permitlisten="127.0.0.1:1",'
    + 'from="203.0.113.7",command="/bin/false" ssh-ed25519 AAAAkey tunnel')
  expect(result.kubeconfig.clusters[0]).toEqual({ name: 'a/other', cluster: {
    server: 'https://127.0.0.1:8400', 'certificate-authority-data': 'Q0E=', 'tls-server-name': '10.0.0.10' } })
  expect(result.kubeconfig.contexts[0]).toEqual({ name: 'a/other', context: { cluster: 'a/other', user: 'a/other', namespace: 'other' } })
  expect(result.kubeconfig['current-context']).toBe('a/other')
})

// A renew whose token is fresh only checks /readyz; the fake answers 200 once something listens on the port.
const renewFixture = [
  'import json, runpy, socket, sys, tempfile, threading',
  'from datetime import datetime, timedelta, timezone',
  'from pathlib import Path',
  `module = runpy.run_path(${JSON.stringify(script)})['renew_cluster'].__globals__`,
  'def readyz(settings, method, path, token, body=None):',
  '    try:',
  "        socket.create_connection(('127.0.0.1', settings['port']), timeout=1).close()",
  '    except OSError:',
  '        return None, None',
  '    return 200, None',
  "module['cluster_call'] = readyz",
  'now = datetime.now(timezone.utc)',
  'directory = Path(tempfile.mkdtemp())',
  "(directory / 'agent-token').write_text('agent-token-fixture')",
  'probe = socket.create_server(("127.0.0.1", 0))',
  'port = probe.getsockname()[1]',
  'probe.close()',
  "settings = {'name': 'a', 'namespace': 'supercompiler', 'port': port, 'issuedAt': module['auth_time_text'](now),",
  "            'expiresAt': module['auth_time_text'](now + timedelta(hours=23))}",
  "(directory / 'cluster.json').write_text(json.dumps(settings))",
]

it('renews a cluster whose tunnel port opens shortly after the renew starts as connected', () => {
  const output = execFileSync('python3', ['-c', [
    ...renewFixture,
    'listeners = []',
    "threading.Timer(0.7, lambda: listeners.append(socket.create_server(('127.0.0.1', port)))).start()",
    "settings, renewed = module['renew_cluster'](directory, False, now)",
    "recorded = json.loads((directory / 'cluster.json').read_text())",
    "sys.stdout.write(json.dumps([settings['state'], recorded['state'], renewed]))",
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual(['connected', 'connected', false])
})

it('still records tunnel-down when the tunnel port never opens within the bounded wait', () => {
  const output = execFileSync('python3', ['-c', [
    ...renewFixture,
    'waits = []',
    "module['wait_for_port'] = lambda port, seconds: waits.append([port, seconds]) or False",
    "settings, renewed = module['renew_cluster'](directory, True, now)",
    "recorded = json.loads((directory / 'cluster.json').read_text())",
    "sys.stdout.write(json.dumps({'state': recorded['state'], 'renewed': renewed, 'waits': waits, 'port': port}))",
  ].join('\n')], { encoding: 'utf8' })
  const result = JSON.parse(output) as { state: string; renewed: boolean; waits: number[][]; port: number }
  expect(result).toMatchObject({ state: 'tunnel-down', renewed: false, waits: [[result.port, 20]] })
})

it('orders the renew service after the person\'s cluster tunnel units', () => {
  const unit = execFileSync('python3', ['-c', [
    'import runpy, sys',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    "sys.stdout.write(module['cluster_renew_unit_content']('/opt/dsh-superagent', '/var/lib/renew.json',",
    "    ['dsh-superagent-person-alice-cluster-a.service', 'dsh-superagent-person-alice-cluster-b.service']))",
  ].join('\n')], { encoding: 'utf8' })
  const tunnels = 'dsh-superagent-person-alice-cluster-a.service dsh-superagent-person-alice-cluster-b.service'
  expect(unit).toContain(`After=network-online.target ${tunnels}\n`)
  expect(unit).toContain(`Wants=${tunnels}\n`)
  expect(unit).toContain('StandardInput=file:/var/lib/renew.json\n')
})

it('records tunnel-down through renew when a connect\'s tunnel port never opens, and orders the renew unit after it', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys, tempfile',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})['cluster_connect'].__globals__`,
    'base, etc = Path(tempfile.mkdtemp()), Path(tempfile.mkdtemp())',
    'original_write = module["write"]',
    "def write(path, content, mode=0o600, user=None, group=None):",
    "    path = etc / path.name if str(path).startswith('/etc/systemd/system') else path",
    '    original_write(path, content, mode)',
    "module['write'] = write",
    "module['create_person'] = lambda login, root, dry: None",
    'def tunnel_key(login, name, root):',
    "    key_dir = module['cluster_root'](login, root) / name / 'tunnel'",
    '    key_dir.mkdir(parents=True)',
    "    (key_dir / 'id_ed25519.pub').write_text('ssh-ed25519 AAAAkey tunnel')",
    "    return 'dsh-alice-tunnel', key_dir.parent, key_dir",
    "module['ensure_tunnel_key'] = tunnel_key",
    "module['host_key_scan'] = lambda host: ('bastion ssh-ed25519 AAAAhost', 'SHA256:' + 'A' * 43)",
    "module['port_is_available'] = lambda port: True",
    'commands, waits, calls = [], [], []',
    "module['run_checked'] = commands.append",
    "module['wait_for_port'] = lambda port, seconds: waits.append(seconds) or False",
    "module['cluster_call'] = lambda *args, **kwargs: calls.append(args[2]) or (None, None)",
    "module['write_cluster_views'] = lambda login, root: [module['cluster_index_entry'](settings)",
    "                                                     for _directory, settings in module['cluster_entries'](login, root)]",
    `request = json.loads(${JSON.stringify(JSON.stringify(clusterRequest({ hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` })))})`,
    "request['baseDir'] = str(base)",
    "result = module['cluster_connect'](request, False)",
    "recorded = json.loads((base / 'clusters' / 'alice' / 'mi355x-a' / 'cluster.json').read_text())",
    "renew = (etc / 'dsh-superagent-person-alice-cluster-renew.service').read_text()",
    "sys.stdout.write(json.dumps({'result': result, 'recorded': recorded['state'], 'waits': waits, 'calls': calls, 'renew': renew}))",
  ].join('\n')], { encoding: 'utf8' })
  const result = JSON.parse(output) as { result: Record<string, unknown>; recorded: string; waits: number[]; calls: string[]; renew: string }
  expect(result.result).toMatchObject({ name: 'mi355x-a', state: 'tunnel-down' })
  expect(result.recorded).toBe('tunnel-down')
  // One bounded wait, inside renew, and no cluster call once the port stayed closed.
  expect(result.waits).toEqual([20])
  expect(result.calls).toEqual([])
  expect(result.renew).toContain('After=network-online.target dsh-superagent-person-alice-cluster-mi355x-a.service\n')
  expect(result.renew).toContain('Wants=dsh-superagent-person-alice-cluster-mi355x-a.service\n')
})

// A connected cluster for status, with every cluster call answered by `answer` and the views stubbed.
const statusFixture = (answer: string[]) => [
  'import fcntl, json, os, runpy, sys, tempfile',
  'from pathlib import Path',
  `module = runpy.run_path(${JSON.stringify(script)})['cluster_status'].__globals__`,
  'base = Path(tempfile.mkdtemp())',
  "directory = base / 'clusters' / 'alice' / 'a'",
  'directory.mkdir(parents=True)',
  "(directory / 'agent-token').write_text('old-agent-token')",
  "(directory / 'minter-token').write_text('minter-token-fixture-0123456789')",
  "(directory / 'cluster.json').write_text(json.dumps({'name': 'a', 'namespace': 'supercompiler', 'port': 8400,",
  "    'caData': 'Q0E=', 'tlsServerName': '10.0.0.10', 'state': 'tunnel-down'}))",
  "module['write_cluster_views'] = lambda login, root: [module['cluster_index_entry'](settings)",
  "                                                     for _directory, settings in module['cluster_entries'](login, root)]",
  'def lock_is_free():',
  "    with open(base / 'model-proxies.lock', 'a+') as handle:",
  '        try:',
  '            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '        except BlockingIOError:',
  '            return False',
  '        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)',
  '        return True',
  'calls = []',
  'def cluster_call(settings, method, path, token, body=None):',
  ...answer.map(line => `    ${line}`),
  "module['cluster_call'] = cluster_call",
  "request = {'operation': 'cluster', 'action': 'status', 'login': 'alice', 'name': 'a', 'gatewayUser': 'gateway',",
  "           'gatewayGroup': 'gateway', 'checkout': '/opt/dsh-superagent', 'baseDir': str(base)}",
]

it('probes a cluster for status without holding the lock, then records the result', () => {
  const output = execFileSync('python3', ['-c', [
    ...statusFixture([
      'calls.append([path, lock_is_free()])',
      "if path.endswith('/token'):",
      "    return 201, {'status': {'token': 'new-agent-token', 'expirationTimestamp': '2026-12-07T00:00:00Z'}}",
      'return 200, None',
    ]),
    "result = module['cluster_status'](request, False)",
    "recorded = json.loads((directory / 'cluster.json').read_text())",
    "sys.stdout.write(json.dumps({'result': result, 'calls': calls, 'state': recorded['state'],",
    "    'expiresAt': recorded['expiresAt'], 'token': (directory / 'agent-token').read_text()}))",
  ].join('\n')], { encoding: 'utf8' })
  const result = JSON.parse(output) as { result: Record<string, unknown>; calls: [string, boolean][]; state: string; expiresAt: string; token: string }
  // /readyz with the old token, the TokenRequest, /readyz with the new token: none of them under the lock.
  expect(result.calls).toEqual([
    ['/readyz', true],
    ['/api/v1/namespaces/supercompiler/serviceaccounts/nexus-compiler-agent/token', true],
    ['/readyz', true],
  ])
  expect(result.result).toMatchObject({ name: 'a', state: 'connected', expiresAt: '2026-12-07T00:00:00Z' })
  expect(result).toMatchObject({ state: 'connected', expiresAt: '2026-12-07T00:00:00Z', token: 'new-agent-token' })
})

it('drops a status probe whose cluster was removed or reconnected while it ran', () => {
  const output = execFileSync('python3', ['-c', [
    ...statusFixture([
      "if path.endswith('/token'):",
      '    change(directory)',
      "    return 201, {'status': {'token': 'new-agent-token', 'expirationTimestamp': '2026-12-07T00:00:00Z'}}",
      'return 200, None',
    ]),
    'import shutil',
    'results = {}',
    "change = lambda directory: shutil.rmtree(directory)",
    'try:',
    "    module['cluster_status'](request, False)",
    'except module["OnboardingError"] as error:',
    "    results['removed'] = [str(error), directory.exists()]",
    'directory.mkdir(parents=True)',
    "(directory / 'agent-token').write_text('old-agent-token')",
    "(directory / 'cluster.json').write_text(json.dumps({'name': 'a', 'namespace': 'supercompiler', 'port': 8400,",
    "    'caData': 'Q0E=', 'tlsServerName': '10.0.0.10', 'state': 'tunnel-down'}))",
    'def reconnect(directory):',
    "    settings = json.loads((directory / 'cluster.json').read_text())",
    "    (directory / 'cluster.json').write_text(json.dumps({**settings, 'port': 8401}))",
    'views = []',
    "write_views = module['write_cluster_views']",
    "module['write_cluster_views'] = lambda login, root: views.append(login) or write_views(login, root)",
    'change = reconnect',
    "result = module['cluster_status'](request, False)",
    "recorded = json.loads((directory / 'cluster.json').read_text())",
    "results['reconnected'] = [result['state'], recorded['port'], recorded['state'], (directory / 'agent-token').read_text(),",
    '    len(views)]',
    'def renew(directory):',
    "    settings = json.loads((directory / 'cluster.json').read_text())",
    "    (directory / 'agent-token').write_text('renewed-agent-token')",
    "    (directory / 'cluster.json').write_text(json.dumps({**settings, 'state': 'connected',",
    "        'issuedAt': '2026-12-06T12:00:00Z', 'expiresAt': '2026-12-07T12:00:00Z'}))",
    'change = renew',
    "result = module['cluster_status'](request, False)",
    "recorded = json.loads((directory / 'cluster.json').read_text())",
    "results['renewed'] = [result['state'], result['expiresAt'], recorded['issuedAt'], recorded['expiresAt'],",
    "    (directory / 'agent-token').read_text(), len(views)]",
    'sys.stdout.write(json.dumps(results))',
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual({
    // No token is written into a removed cluster's directory.
    removed: ['cluster is not connected', false],
    // The reconnect's settings stand; the probe of the old connection is not recorded over them, and the views are
    // written so the answer matches them.
    reconnected: ['tunnel-down', 8401, 'tunnel-down', 'old-agent-token', 1],
    // A renew that ran meanwhile keeps its token and times; the probe's older token does not replace them.
    renewed: ['connected', '2026-12-07T12:00:00Z', '2026-12-06T12:00:00Z', '2026-12-07T12:00:00Z', 'renewed-agent-token', 2],
  })
})

it('defaults the TLS server name to the API host', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    `request = json.loads(${JSON.stringify(JSON.stringify(clusterRequest()))})`,
    "settings, fingerprint, minter = module['cluster_connect_input'](request)",
    "sys.stdout.write(json.dumps([settings['tlsServerName'], settings['namespace'], fingerprint]))",
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual(['10.0.0.10', 'supercompiler', null])
})

it('finds the key line address and the cluster CA without asking the person', () => {
  // The kubeconfig as kubeadm writes it: quoted, so a base64 line over 76 columns is not folded.
  const clusterInfo = JSON.stringify({ data: { kubeconfig: `clusters:\n- cluster:\n    certificate-authority-data: "${caData}"\n    server: https://10.0.0.10:6443\n  name: ""\n` } })
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    `request = json.loads(${JSON.stringify(JSON.stringify(clusterRequest({ caData: undefined, clusters: undefined })))})`,
    "settings, _fingerprint, _minter = module['cluster_connect_input'](request)",
    'sys.stdout.write(json.dumps({',
    "  'caData': settings['caData'],",
    "  'detected': module['public_address']({}, '127.0.0.1'),",
    "  'override': module['public_address']({'clusters': {'publicAddress': '203.0.113.7'}}, '127.0.0.1'),",
    `  'discovered': module['cluster_info_ca'](${JSON.stringify(clusterInfo)}),`,
    "  'kubeconfig': module['cluster_kubeconfig']([(module['Path']('/nonexistent'), {**settings, 'port': 8400})]),",
    '}))',
  ].join('\n')], { encoding: 'utf8' })
  const result = JSON.parse(output) as Record<string, string | null>
  expect(result).toMatchObject({ caData: null, detected: '127.0.0.1', override: '203.0.113.7', discovered: caData })
  expect(result.kubeconfig).not.toContain('certificate-authority-data')
})

it('reads the cluster CA from cluster-info whether it carries a kubeconfig or ca.crt', () => {
  const caPem = Buffer.from(caData, 'base64').toString()
  const kubeconfig = JSON.stringify({ data: { kubeconfig: `clusters:\n- cluster:\n    certificate-authority-data: ${caData}\n    server: https://10.0.0.10:6443\n  name: ""\n` } })
  // ca.crt with a kubeconfig that Kubernetes did not publish: the PEM is what counts.
  const caCrt = JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', data: { 'ca.crt': caPem, kubeconfig: 'clusters: []\n' } })
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'sys.stdout.write(json.dumps({',
    `  'kubeconfig': module['cluster_info_ca'](${JSON.stringify(kubeconfig)}),`,
    `  'caCrt': module['cluster_info_ca'](${JSON.stringify(caCrt)}),`,
    '}))',
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual({ kubeconfig: caData, caCrt: caData })
})

it('discovers the cluster CA through the tunnel, and refuses a body over the cap', () => {
  const certs = mkdtempSync(join(tmpdir(), 'dsh-cluster-certs-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(certs, 'key.pem'),
    '-out', join(certs, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
  { stdio: 'ignore' })
  const clusterInfo = JSON.stringify({ data: { kubeconfig: `clusters:\n- cluster:\n    certificate-authority-data: "${caData}"\n` } })
  // Two listeners: the first answers cluster-info, the second a body over the helper's cap.
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, socket, ssl, sys, threading',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    `cluster_info = ${JSON.stringify(clusterInfo)}`,
    'context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)',
    `context.load_cert_chain(${JSON.stringify(join(certs, 'cert.pem'))}, ${JSON.stringify(join(certs, 'key.pem'))})`,
    'def listen(body):',
    "    listener = socket.create_server(('127.0.0.1', 0))",
    '    def serve():',
    '        while True:',
    '            connection, _address = listener.accept()',
    '            def answer(connection=connection):',
    '                try:',
    '                    stream = context.wrap_socket(connection, server_side=True)',
    '                    request = stream.makefile("rb")',
    '                    request.readline()',
    "                    stream.sendall(b'HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\ncontent-length: %d\\r\\n\\r\\n' % len(body) + body)",
    '                    stream.close()',
    '                except OSError:',
    '                    pass',
    '            threading.Thread(target=answer, daemon=True).start()',
    '    threading.Thread(target=serve, daemon=True).start()',
    '    return listener.getsockname()[1]',
    "reachable, oversized = listen(cluster_info.encode()), listen((cluster_info + ' ' * (70 * 1024)).encode())",
    'results = []',
    'for port in (reachable, oversized):',
    "    settings = {'port': port, 'caData': None}",
    "    results.append([module['discover_cluster_ca'](settings), settings['caData']])",
    'sys.stdout.write(json.dumps(results))',
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual([[true, caData], [false, null]])
})
