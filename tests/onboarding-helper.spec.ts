import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { SubscriptionAccount } from '../src/app/fleet.ts'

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

it('creates a model proxy that forces model prefixes and keeps an existing proxy\'s setting', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, sys, tempfile, types',
    'from pathlib import Path',
    'import yaml',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'helper = module["ensure_model_proxy"].__globals__',
    // The steps that need root: the proxy user, ownership, backups, systemd and the unit file.
    'helper["create_model_proxy_user"] = lambda *_args: None',
    'helper["chown_proxy_tree"] = lambda *_args: None',
    'helper["backup_proxy_state"] = lambda *_args: None',
    'helper["run_checked"] = lambda _command: None',
    'helper["subprocess"] = types.SimpleNamespace(DEVNULL=None, run=lambda *_args, **_kwargs: types.SimpleNamespace(stdout=b""))',
    'helper["management_request"] = lambda *_args, **_kwargs: []',
    'write = helper["write"]',
    'helper["write"] = lambda path, content, **_options: None if str(path).startswith("/etc/") else write(path, content)',
    'with tempfile.TemporaryDirectory() as base:',
    '    request = {"login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway", "checkout": "/opt/dsh-superagent",',
    '               "baseDir": base, "modelProxy": {"binary": sys.executable, "portRange": {"start": 8317, "end": 9316}}}',
    '    state = Path(base) / "model-proxies" / "alice"',
    '    module["ensure_model_proxy"](request, False)',
    '    created = yaml.safe_load((state / "config.yaml").read_text())',
    '    forces = [module["model_proxy_forces_prefix"](state)]',
    '    (state / "config.yaml").write_text(yaml.safe_dump({"port": created["port"], "routing": {"force-model-prefix": False}}))',
    '    module["ensure_model_proxy"](request, False)',
    '    forces.append(module["model_proxy_forces_prefix"](state))',
    '    kept = yaml.safe_load((state / "config.yaml").read_text())',
    '    print(json.dumps({"created": created, "kept": kept, "forces": forces}))',
  ].join('\n')], { encoding: 'utf8' }))
  expect(result).toMatchObject({
    created: { 'force-model-prefix': true, host: '127.0.0.1' },
    kept: { routing: { 'force-model-prefix': false }, host: '127.0.0.1' },
    forces: [true, false],
  })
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

it('starts each subscription sign-in through its own proxy OAuth provider and defaults its expiry when the proxy omits it', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["subscription_start"].__globals__',
    'overrides["config"] = lambda _request: ('
      + '"gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'overrides["model_proxy_plan"] = lambda _login, _base: ("model-user", "/tmp", None, {})',
    'calls = []',
    'def management_request(_state, method, suffix):',
    '    calls.append([method, suffix])',
    '    return {"status": "ok", "url": "https://login.example/authorize", "state": "state-token", "expires_at": None}',
    'overrides["management_request"] = management_request',
    'request = {"login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway", '
      + '"checkout": "/opt/dsh-superagent", "baseDir": "/tmp"}',
    'handlers = {"claude": module["subscription_start"], "codex": module["subscription_start"]}',
    'print(json.dumps({"logins": {provider: start(request, False, provider) for provider, start in handlers.items()}, '
      + '"calls": calls}))',
  ].join('\n')], { encoding: 'utf8' })) as { logins: Record<string, { url: string; state: string; expiresAt: string }>
    calls: string[][] }

  expect(result.calls).toEqual([['GET', '/oauth/auth-url?provider=claude'], ['GET', '/oauth/auth-url?provider=codex']])
  for (const login of Object.values(result.logins)) {
    expect(login).toMatchObject({ url: 'https://login.example/authorize', state: 'state-token' })
    expect(login.expiresAt).toMatch(/Z$/)
    expect(new Date(login.expiresAt).getTime()).toBeGreaterThan(Date.now())
  }
})

it('hands a ChatGPT sign-in callback to the proxy as the codex provider, and refuses one without a code or error', async () => {
  const request = {
    operation: 'model-proxy', login: 'alice', state: 'a'.repeat(32), gatewayUser: 'gateway', gatewayGroup: 'gateway',
    checkout: '/opt/dsh-superagent', baseDir: '/var/lib/dsh-superagent',
    modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } },
  }
  expect(await run({ ...request, action: 'codex-callback', code: 'one-time-code' })).toMatchObject({
    code: 0, stdout: expect.stringContaining('"accepted": true'),
  })
  expect(await run({ ...request, action: 'codex-callback' })).toMatchObject({
    code: 1, stderr: expect.stringContaining('OAuth callback needs code or error'),
  })
  const callback = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["subscription_callback"].__globals__',
    'overrides["config"] = lambda _request: ("gateway", "gateway", "/opt/dsh-superagent", "/tmp")',
    'overrides["model_proxy_plan"] = lambda _login, _base: ("model-user", "/tmp", None, {})',
    'calls = []',
    'overrides["management_request"] = lambda _state, method, suffix, body=None: calls.append([method, suffix, body])',
    `module["subscription_callback"]({"login": "alice", "state": ${JSON.stringify('a'.repeat(32))}, "code": "one-time-code"}, `
      + 'False, "codex")',
    'print(json.dumps(calls))',
  ].join('\n')], { encoding: 'utf8' }))
  expect(callback).toEqual([['POST', '/oauth/callback', { provider: 'codex', state: 'a'.repeat(32), code: 'one-time-code' }]])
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
    { id: 'codex', label: 'ChatGPT', state: 'missing' },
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

it('lists each OpenAI account with its plan, own prefix and the chat models the proxy serves it, apart from the Anthropic pool', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile, urllib.parse',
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
    // The proxy's model definitions are the Pro plan's.
    'definitions = [',
    '    {"id": "gpt-6.1-sol", "context_length": 272000, "max_completion_tokens": 128000,',
    '     "thinking": {"levels": ["low", "max"]}, "supportedInputModalities": ["text", "image"]},',
    '    {"id": "gpt-5.6-sol", "context_length": 921000, "max_completion_tokens": 128000, "supportedInputModalities": ["text"]},',
    '    {"id": "codex-auto-review", "context_length": 272000, "max_completion_tokens": 128000},',
    '    {"id": "gpt-image-2"},',
    ']',
    'served = {',
    '    "codex-1a2b3c4d-bob@example.com-plus.json": [{"id": "gpt-6.1-sol"},',
    '        {"id": "bob/gpt-6.1-sol", "display_name": "GPT 6.1 Sol"}, {"id": "bob/gpt-5.6-sol", "display_name": "GPT 5.6 Sol"},',
    '        {"id": "bob/codex-auto-review"}, {"id": "bob/gpt-image-2"}, {"id": "bob/gpt-7-unsized"}],',
    '    "codex-5e6f7a8b-carol@example.com-free.json": [{"id": "carol/gpt-5.6-sol", "display_name": "GPT 5.6 Sol"}],',
    '    "codex-7a8b9c0d-erin@example.com-pro.json": [{"id": "erin/gpt-5.6-sol"}],',
    '}',
    'def management_request(_state, method, suffix, body=None):',
    '    if suffix == "/config/access/api-keys": return []',
    '    if suffix == "/config/api-keys/openai-compatibility": return []',
    '    if method == "PATCH" and suffix == "/credentials/fields":',
    '        patches.append(body)',
    '        return {"status": "ok"}',
    '    if suffix == "/routing/model-definitions/codex": return {"channel": "codex", "models": definitions}',
    '    if suffix.startswith("/credentials/models?"):',
    '        return {"models": served[urllib.parse.parse_qs(suffix.split("?", 1)[1])["name"][0]]}',
    '    raise AssertionError(suffix)',
    'overrides["management_request"] = management_request',
    'with tempfile.TemporaryDirectory() as base:',
    '    state = Path(base) / "model-proxies" / "alice"',
    '    auth = state / "auth"',
    '    auth.mkdir(parents=True)',
    '    (state / "config.yaml").write_text("routing:\\n  force-model-prefix: true\\n")',
    '    (auth / "claude-bob@example.com.json").write_text(json.dumps({',
    '        "type": "claude", "email": "bob@example.com", "prefix": "bob", "access_token": "opaque",',
    '        "expired": "2099-01-01T00:00:00Z"}))',
    '    (auth / "codex-1a2b3c4d-bob@example.com-plus.json").write_text(json.dumps({',
    '        "type": "codex", "email": "bob@example.com", "plan_type": "plus", "access_token": "opaque",',
    '        "expired": "2099-01-01T00:00:00Z", "last_refresh": "2098-12-31T00:00:00Z"}))',
    '    (auth / "codex-5e6f7a8b-carol@example.com-free.json").write_text(json.dumps({',
    '        "type": "codex", "email": "carol@example.com", "plan_type": "free", "access_token": "opaque",',
    '        "expired": "2026-01-01T00:00:00Z"}))',
    '    (auth / "codex-7a8b9c0d-erin@example.com-pro.json").write_text(json.dumps({',
    '        "type": "codex", "email": "erin@example.com", "prefix": "erin", "plan_type": "pro", "access_token": "opaque",',
    '        "expired": "2099-01-01T00:00:00Z"}))',
    '    (auth / "codex-9c0d1e2f-dave@example.com-pro.json").write_text(json.dumps({',
    '        "type": "codex", "email": "dave@example.com", "prefix": "dave", "disabled": True, "access_token": "opaque"}))',
    '    value = module["model_proxy_status"]({',
    '        "login": "alice", "gatewayUser": "gateway", "gatewayGroup": "gateway",',
    '        "checkout": "/opt/dsh-superagent", "baseDir": base, "deploymentIds": []',
    '    }, False)',
    '    print(json.dumps({"value": value, "patches": patches}))',
  ].join('\n')], { encoding: 'utf8' })) as {
    value: { providers: { id: string }[]; anthropicAccounts: unknown[]; openaiAccounts: unknown[]
      authFiles: { name: string; provider: string }[] }
    patches: { name: string; prefix: string }[]
  }

  // An OpenAI account may reuse an Anthropic account's prefix: the two serve no model id in common.
  expect(result.patches).toEqual([{ name: 'codex-1a2b3c4d-bob@example.com-plus.json', prefix: 'bob' },
    { name: 'codex-5e6f7a8b-carol@example.com-free.json', prefix: 'carol' }])
  // Each account lists only its own prefixed models, sized by the proxy's definitions whatever its plan, without the
  // review and image models or a model the definitions do not size.
  expect(result.value.openaiAccounts).toEqual([
    { id: 'codex-1a2b3c4d-bob@example.com-plus.json', name: 'bob@example.com', state: 'connected', sharedPool: false,
      prefix: 'bob', plan: 'plus', models: [
        { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', contextWindow: 272000, maxTokens: 128000, input: ['text', 'image'],
          efforts: ['low', 'max'] },
        { id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', contextWindow: 921000, maxTokens: 128000, input: ['text'], efforts: [] },
      ] },
    { id: 'codex-5e6f7a8b-carol@example.com-free.json', name: 'carol@example.com', state: 'auth-expired', sharedPool: false,
      prefix: 'carol', plan: 'free', models: [
        { id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', contextWindow: 921000, maxTokens: 128000, input: ['text'], efforts: [] },
      ] },
    { id: 'codex-7a8b9c0d-erin@example.com-pro.json', name: 'erin@example.com', state: 'connected', sharedPool: false,
      prefix: 'erin', plan: 'pro', models: [
        { id: 'gpt-5.6-sol', name: 'gpt-5.6-sol', contextWindow: 921000, maxTokens: 128000, input: ['text'], efforts: [] },
      ] },
  ])
  // The gateway and the Desktop read accounts with this schema, which keeps every field the helper reports.
  expect(z.array(SubscriptionAccount).parse(result.value.openaiAccounts)).toEqual(result.value.openaiAccounts)
  expect(result.value.anthropicAccounts).toEqual([
    { id: 'claude-bob@example.com.json', name: 'bob@example.com', state: 'connected', sharedPool: false, prefix: 'bob' },
  ])
  // The ChatGPT card is the best of its accounts, every one counted: OpenAI accounts form no pool.
  expect(result.value.providers.find(item => item.id === 'codex')).toEqual({ id: 'codex', label: 'ChatGPT', state: 'connected',
    expiresAt: '2026-01-01T00:00:00Z', lastRefreshAt: '2098-12-31T00:00:00Z' })
  expect(result.value.providers.find(item => item.id === 'claude')).toEqual({ id: 'claude', label: 'Anthropic', state: 'missing' })
  expect(result.value.authFiles.map(({ name, provider }) => [provider, name])).toEqual([
    ['claude', 'claude-bob@example.com.json'], ['codex', 'codex-1a2b3c4d-bob@example.com-plus.json'],
    ['codex', 'codex-5e6f7a8b-carol@example.com-free.json'], ['codex', 'codex-7a8b9c0d-erin@example.com-pro.json']])
})

it('removes only an existing credential of the named subscription provider through the proxy management API', () => {
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import json, runpy, tempfile',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})`,
    'overrides = module["subscription_remove"].__globals__',
    'overrides["config"] = lambda _request: ("gateway", "gateway", "/opt/dsh-superagent", _request["baseDir"])',
    'def model_proxy_plan(_login, _base):',
    '    return ("model-user", Path(_base) / "model-proxies" / "alice", None, {})',
    'overrides["model_proxy_plan"] = model_proxy_plan',
    'calls = []',
    'overrides["management_request"] = lambda _state, method, suffix, _body=None: calls.append([method, suffix])',
    'def attempt(account, provider="claude"):',
    '    try:',
    '        return module["subscription_remove"]({"login": "alice", "account": account, "baseDir": base}, False, provider)',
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
    '        "openaiRemoved": attempt("codex.json", "codex"),',
    '        "openaiOther": attempt("claude-bob@example.com.json", "codex"),',
    '        "openaiMissing": attempt("absent.json", "codex"),',
    '        "calls": calls,',
    '    }))',
  ].join('\n')], { encoding: 'utf8' })) as Record<string, unknown>

  expect(result).toEqual({
    removed: { removed: true },
    missing: 'Anthropic account is not signed in to the model proxy',
    other: 'credential is not an Anthropic account',
    traversal: expect.stringContaining('Anthropic account'),
    openaiRemoved: { removed: true },
    openaiOther: 'credential is not an OpenAI account',
    openaiMissing: 'OpenAI account is not signed in to the model proxy',
    calls: [['DELETE', '/credentials?name=claude-bob%40example.com.json'], ['DELETE', '/credentials?name=codex.json']],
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

/** What the list reads of the tunnel unit at one moment: `systemctl show`, the unit's journal, and its port's listener.
 * `recorded` is the state the last check wrote, connected unless given; `keyWrittenAt` is when connect last wrote the
 * tunnel's known_hosts, in microseconds since the epoch, long before the lines unless given. */
interface TunnelAnswer {
  show: Record<string, string | number>; journal: Record<string, unknown>[]; listening: boolean; recorded?: string
  keyWrittenAt?: number
}
/** Microseconds since the epoch, as journald stamps a line. */
const micros = (time: string) => Date.parse(time) * 1000
/** A line the tunnel's ssh wrote, as journald's JSON gives it: journald keeps each line without its trailing whitespace,
 * so ssh's carriage return is gone and MESSAGE is text. */
const sshLine = (pid: number, text: string, at = micros('2026-12-18T07:01:35Z')) =>
  ({ __REALTIME_TIMESTAMP: String(at), _PID: String(pid), MESSAGE: text })
const tunnelUnit = 'dsh-superagent-person-alice-cluster-a.service'
const tunnelCommands = {
  show: ['systemctl', 'show', tunnelUnit, '--property=ActiveState,SubState,NRestarts'],
  journal: ['journalctl', `_SYSTEMD_UNIT=${tunnelUnit}`, '-n', '40', '-o', 'json', '--output-fields=MESSAGE,_PID', '-q', '--no-pager'],
}

/** Lists the person's cluster `a` once per answer; a call toward the cluster fails the run. Each result is the listed
 * entry, the commands run, and whether cluster.json is as it was. */
function listTunnel(answers: TunnelAnswer[]) {
  const output = execFileSync('python3', ['-c', [
    'import json, os, runpy, sys, tempfile, types',
    'from pathlib import Path',
    `module = runpy.run_path(${JSON.stringify(script)})['cluster_status'].__globals__`,
    'base = Path(tempfile.mkdtemp())',
    "directory = base / 'clusters' / 'alice' / 'a'",
    "(directory / 'tunnel').mkdir(parents=True)",
    "(directory / 'tunnel' / 'known_hosts').write_text('192.0.2.10 ssh-ed25519 AAAAconfirmed\\n')",
    "settings = {'name': 'a', 'namespace': 'supercompiler', 'port': 8400, 'caData': 'Q0E=', 'tlsServerName': '10.0.0.10',",
    "            'expiresAt': '2026-12-18T12:00:00Z'}",
    'def contact(*args, **kwargs):',
    "    raise AssertionError('the list contacted the cluster')",
    "module['cluster_call'] = module['wait_for_port'] = module['discover_cluster_ca'] = contact",
    `answers = json.loads(${JSON.stringify(JSON.stringify(answers))})`,
    "request = {'operation': 'cluster', 'action': 'status', 'login': 'alice', 'gatewayUser': 'gateway',",
    "           'gatewayGroup': 'gateway', 'checkout': '/opt/dsh-superagent', 'baseDir': str(base)}",
    'results = []',
    'for answer in answers:',
    "    recorded = json.dumps({**settings, 'state': answer.get('recorded', 'connected')})",
    "    (directory / 'cluster.json').write_text(recorded)",
    "    written = answer.get('keyWrittenAt', 0) * 1000",
    "    os.utime(directory / 'tunnel' / 'known_hosts', ns=(written, written))",
    '    commands = []',
    '    def run(command, **kwargs):',
    '        commands.append(command)',
    "        show = ''.join(f'{key}={value}\\n' for key, value in answer['show'].items())",
    "        journal = ''.join(json.dumps(row) + '\\n' for row in answer['journal'])",
    "        return types.SimpleNamespace(stdout=show if command[0] == 'systemctl' else journal, returncode=0)",
    "    module['subprocess'] = types.SimpleNamespace(run=run)",
    "    module['port_is_listening'] = lambda port: port == 8400 and answer['listening']",
    "    listed = module['cluster_status'](request, False)['clusters']",
    "    results.append({'listed': listed, 'commands': commands,",
    "                    'unchanged': (directory / 'cluster.json').read_text() == recorded})",
    'sys.stdout.write(json.dumps(results))',
  ].join('\n')], { encoding: 'utf8' })
  return JSON.parse(output) as { listed: Record<string, unknown>[]; commands: string[][]; unchanged: boolean }[]
}

it('lists a tunnel unit that keeps failing as tunnel-down, with its restarts and last error, without contacting the cluster', () => {
  const failed = [sshLine(4101, 'Timeout, server 192.0.2.10 not responding.'),
    sshLine(4102, 'ssh: connect to host 192.0.2.10 port 22: Connection timed out'),
    sshLine(4103, 'ssh: connect to host 192.0.2.10 port 22: No route to host')]
  const [restarting, connecting, up] = listTunnel([
    { show: { ActiveState: 'activating', SubState: 'auto-restart', NRestarts: 12 }, journal: failed, listening: false },
    // systemd reports the unit active while its next ssh is still connecting: no listener yet, so still down.
    { show: { ActiveState: 'active', SubState: 'running', NRestarts: 13 }, journal: failed, listening: false },
    { show: { ActiveState: 'active', SubState: 'running', NRestarts: 13 }, journal: failed, listening: true },
  ])
  const entry = { name: 'a', context: 'a', namespace: 'supercompiler', chips: [], expiresAt: '2026-12-18T12:00:00Z' }
  expect(restarting!.listed).toEqual([{ ...entry, state: 'tunnel-down', tunnel: { systemd: 'activating (auto-restart)',
    restarts: 12, lastError: 'ssh: connect to host 192.0.2.10 port 22: No route to host' } }])
  expect(connecting!.listed).toEqual([{ ...entry, state: 'tunnel-down', tunnel: { systemd: 'active (running)',
    restarts: 13, lastError: 'ssh: connect to host 192.0.2.10 port 22: No route to host' } }])
  // Up again: the state the last check recorded stands, and the journal is not read.
  expect(up!.listed).toEqual([{ ...entry, state: 'connected', tunnel: { systemd: 'active (running)', restarts: 13, lastError: null } }])
  expect(restarting!.commands).toEqual([tunnelCommands.show, tunnelCommands.journal])
  expect(up!.commands).toEqual([tunnelCommands.show])
  // The list records nothing.
  expect([restarting, connecting, up].every(result => result!.unchanged)).toBe(true)
})

/** OpenSSH 9.6's warning when the far end presents a host key other than the confirmed one, as one run of the tunnel's
 * ssh writes it: ric1-rd's on 2026-12-18, for the person alice's cluster `a`. */
const hostKeyWarning = (pid: number, fingerprint: string, at?: number) => [
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@', '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
  '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@', 'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
  'Someone could be eavesdropping on you right now (man-in-the-middle attack)!',
  'It is also possible that a host key has just been changed.',
  'The fingerprint for the ED25519 key sent by the remote host is', `${fingerprint}.`,
  'Please contact your system administrator.',
  'Add correct host key in /var/lib/dsh-superagent/clusters/alice/a/tunnel/known_hosts to get rid of this message.',
  'Offending ED25519 key in /var/lib/dsh-superagent/clusters/alice/a/tunnel/known_hosts:1', '  remove with:',
  "  ssh-keygen -f '/var/lib/dsh-superagent/clusters/alice/a/tunnel/known_hosts' -R '192.0.2.10'",
  'Host key for 192.0.2.10 has changed and you have requested strict checking.',
  'Host key verification failed.'].map(text => sshLine(pid, text, at))

it('lists a changed host key from ssh\'s runs since connect last wrote the confirmed key, and an unknown key as tunnel-down', () => {
  const fingerprint = `SHA256:${'K'.repeat(43)}`
  const warned = hostKeyWarning(4200, fingerprint, micros('2026-12-18T07:01:35Z'))
  const restarting = { ActiveState: 'activating', SubState: 'auto-restart' }, connecting = { ActiveState: 'active', SubState: 'running' }
  const [failed, retrying, confirmed, unknown] = listTunnel([
    { show: { ...restarting, NRestarts: 1 }, journal: warned, listening: false, keyWrittenAt: micros('2026-12-17T09:00:00Z') },
    // After an automatic restart the next run is still connecting and has written nothing: the key it checks against is
    // the one the run before was refused with, so that warning stands.
    { show: { ...connecting, NRestarts: 2 }, journal: warned, listening: false, keyWrittenAt: micros('2026-12-17T09:00:00Z') },
    // A connect confirmed the new key at 07:20Z and restarted the unit, whose ssh has written nothing yet. The warning is
    // older than the key, so it no longer counts, whatever the restart counter says.
    { show: { ...connecting, NRestarts: 158 }, journal: warned, listening: false, keyWrittenAt: micros('2026-12-18T07:20:00Z') },
    // A key that known_hosts lacks fails verification too, but nothing says it changed.
    { show: { ...restarting, NRestarts: 4 }, journal: [...warned,
      sshLine(4305, 'No ED25519 host key is known for 192.0.2.10 and you have requested strict checking.', micros('2026-12-18T07:01:41Z')),
      sshLine(4305, 'Host key verification failed.', micros('2026-12-18T07:01:41Z'))], listening: false },
  ])
  const refused = { state: 'host-key-changed', hostKeyFingerprint: fingerprint }
  expect(failed!.listed[0]).toMatchObject({ ...refused,
    tunnel: { systemd: 'activating (auto-restart)', restarts: 1, lastError: 'Host key verification failed.' } })
  expect(retrying!.listed[0]).toMatchObject({ ...refused,
    tunnel: { systemd: 'active (running)', restarts: 2, lastError: 'Host key verification failed.' } })
  expect(confirmed!.listed[0]).toMatchObject({ state: 'tunnel-down', tunnel: { restarts: 158, lastError: null } })
  expect(unknown!.listed[0]).toMatchObject({ state: 'tunnel-down', tunnel: { restarts: 4, lastError: 'Host key verification failed.' } })
  expect([confirmed, unknown].map(result => 'hostKeyFingerprint' in result!.listed[0]!)).toEqual([false, false])
})

it('reads the unit\'s journal lines as text, or from bytes for a message that is not printable', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys, types',
    `module = runpy.run_path(${JSON.stringify(script)})['unit_journal'].__globals__`,
    // A far end's disconnect text with a bell, which ssh passes through and journald gives as bytes.
    "rows = [{'__REALTIME_TIMESTAMP': '1797577295886000', '_PID': '4101', 'MESSAGE': '  remove with:'},",
    "        {'__REALTIME_TIMESTAMP': '1797577301300000', '_PID': '4102',",
    "         'MESSAGE': list('Received disconnect from 192.0.2.10 port 22:2: \\x07bye'.encode())}]",
    "run = lambda command, **kwargs: types.SimpleNamespace(stdout=''.join(json.dumps(row) + '\\n' for row in rows), returncode=0)",
    "module['subprocess'] = types.SimpleNamespace(run=run)",
    "sys.stdout.write(json.dumps(module['unit_journal']('a.service')))",
  ].join('\n')], { encoding: 'utf8' })
  expect(JSON.parse(output)).toEqual([[1797577295886000, '4101', 'remove with:'],
    [1797577301300000, '4102', 'Received disconnect from 192.0.2.10 port 22:2: \u0007bye']])
})

it('reads the tunnel port\'s listener from the kernel\'s table, so nothing connects to it', () => {
  const output = execFileSync('python3', ['-c', [
    'import json, runpy, sys, types',
    `module = runpy.run_path(${JSON.stringify(script)})['port_is_listening'].__globals__`,
    'table = "\\n".join([',
    "    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',",
    "    '   0: 0100007F:20D0 00000000:0000 0A 00000000:00000000 00:00000000 00000000   999        0 30412 1 0 100 0 0 10 0',",
    "    '   1: 0100007F:20D1 0100007F:9C40 01 00000000:00000000 00:00000000 00000000   999        0 30413 1 0 20 4 30 10 -1',",
    '])',
    "module['Path'] = lambda path: types.SimpleNamespace(read_text=lambda: table if path == '/proc/net/tcp' else None)",
    "sys.stdout.write(json.dumps([module['port_is_listening'](port) for port in (8400, 8401, 8402)]))",
  ].join('\n')], { encoding: 'utf8' })
  // 8400 listens; 8401 is only a connection's local end; nothing holds 8402.
  expect(JSON.parse(output)).toEqual([true, false, false])
})

/** A row of a unit's journal as `journalctl -o json` prints it. */
interface JournalRow { __REALTIME_TIMESTAMP: string; SYSLOG_IDENTIFIER: string; _PID: string; N_RESTARTS?: string; MESSAGE: string }
/** ric1-rd's tunnel unit on 2026-12-18 between 07:00 and 07:18Z, in four windows; see the fixture's PROVENANCE.md. */
const ric1rd = readFileSync(join(import.meta.dirname, 'fixtures', 'ric1-rd-tunnel-2026-12-18', 'journal.jsonl'), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line) as JournalRow)

/** What the list read of ric1-rd's tunnel at `time` (UTC), rebuilt from systemd's own rows. The unit is active (running)
 * from a "Started" row until its run exits. Before systemd's first row, the run that was up before the window still
 * listens. The tunnel's key was confirmed before the window, and the 07:08:49Z renew recorded tunnel-down. */
function ric1rdAt(time: string): TunnelAnswer {
  const at = micros(`2026-12-18T${time}Z`), when = (row: JournalRow) => Number(row.__REALTIME_TIMESTAMP)
  const systemd = ric1rd.filter(row => row.SYSLOG_IDENTIFIER === 'systemd' && when(row) <= at)
  const ended = ric1rd.filter(row => row.SYSLOG_IDENTIFIER === 'ssh' && when(row) <= at)
  const running = systemd.length === 0 || systemd.at(-1)!.MESSAGE.startsWith('Started ')
  return {
    show: { ActiveState: running ? 'active' : 'activating', SubState: running ? 'running' : 'auto-restart',
      NRestarts: systemd.filter(row => row.N_RESTARTS).at(-1)?.N_RESTARTS ?? 0 },
    journal: ended.slice(-40).map(row => ({ __REALTIME_TIMESTAMP: row.__REALTIME_TIMESTAMP, _PID: row._PID, MESSAGE: row.MESSAGE })),
    listening: systemd.length === 0,
    recorded: at < micros('2026-12-18T07:08:49Z') ? 'connected' : 'tunnel-down',
  }
}

it('replays ric1-rd\'s tunnel journal of 2026-12-18: tunnel-down from the drop, then host-key-changed with the presented key', () => {
  const moments = ['07:00:20', '07:00:25', '07:01:00', '07:01:36', '07:08:49', '07:14:00', '07:15:10', '07:17:59']
  const listed = listTunnel(moments.map(ric1rdAt)).map(result => result.listed[0] as {
    state: string; tunnel?: { systemd: string; restarts: number; lastError: string | null }; hostKeyFingerprint?: string })
  const fingerprint = 'SHA256:KiERivyeMJOAseyE4ftNMlnzmcetU+mpZDrVGNDtVEA'
  const timeout = 'Timeout, server 192.0.2.10 not responding.', refused = 'Host key verification failed.'
  expect(listed.map(({ state, tunnel, hostKeyFingerprint }) => [state, tunnel?.systemd, tunnel?.restarts, tunnel?.lastError, hostKeyFingerprint]))
    .toEqual([
      // The tunnel opened before the window still listens, so the recorded state stands.
      ['connected', 'active (running)', 0, null, undefined],
      // ServerAlive ended it at 07:00:22Z.
      ['tunnel-down', 'activating (auto-restart)', 0, timeout, undefined],
      // systemd shows the next run active for the 68 s it spends connecting to the rebuilt node; nothing listens.
      ['tunnel-down', 'active (running)', 1, timeout, undefined],
      // From the first run that reached the rebuilt node, at 07:01:35Z.
      ['host-key-changed', 'activating (auto-restart)', 1, refused, fingerprint],
      // At the renew, which recorded tunnel-down.
      ['host-key-changed', 'activating (auto-restart)', 81, refused, fingerprint],
      // While a run spends 136 s connecting through the node's reboot, the warning of the run before stands.
      ['host-key-changed', 'active (running)', 127, refused, fingerprint],
      ['tunnel-down', 'activating (auto-restart)', 127, 'ssh: connect to host 192.0.2.10 port 22: Connection timed out', undefined],
      ['host-key-changed', 'activating (auto-restart)', 158, refused, fingerprint],
    ])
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
