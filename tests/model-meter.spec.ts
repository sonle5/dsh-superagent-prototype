import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { TicketUsage } from '../src/app/ticket-meter.ts'
import { budgetSpent } from '../src/executor/dsh.ts'

const meter = join(import.meta.dirname, '..', 'scripts', 'dsh-superagent-model-meter')
const onboard = join(import.meta.dirname, '..', 'scripts', 'dsh-superagent-onboard')
const ticket = 'a'.repeat(32)
const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

// A fake CLIProxyAPI that answers chat completions with fixed usage, as JSON or as an OpenAI SSE stream, and records
// each request so the test can see what the meter forwarded.
const harness = `
import http.client, json, runpy, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

state = Path(sys.argv[1])
seen = []

class Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args):
        pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        seen.append({"auth": self.headers["Authorization"], "body": body})
        if self.path == "/v1/messages":
            # Anthropic reports cached prompt tokens apart from input_tokens.
            usage = {"input_tokens": 12, "cache_read_input_tokens": 180, "cache_creation_input_tokens": 8}
            if body.get("stream"):
                chunks = [{"type": "message_start", "message": {"usage": {**usage, "output_tokens": 1}}},
                          {"type": "message_delta", "usage": {"output_tokens": 40}}]
                data = b"".join(b"event: x\\ndata: " + json.dumps(c).encode() + b"\\n\\n" for c in chunks)
                kind = "text/event-stream"
            else:
                data = json.dumps({"usage": {**usage, "output_tokens": 40}}).encode()
                kind = "application/json"
        elif body.get("stream"):
            chunks = [{"choices": [{"delta": {"content": "hi"}}]}]
            if body.get("stream_options", {}).get("include_usage"):
                chunks.append({"choices": [], "usage": {"prompt_tokens": 70, "completion_tokens": 30}})
            data = b"".join(b"data: " + json.dumps(c).encode() + b"\\n\\n" for c in chunks) + b"data: [DONE]\\n\\n"
            kind = "text/event-stream"
        else:
            data = json.dumps({"choices": [], "usage": {"prompt_tokens": 40, "completion_tokens": 10}}).encode()
            kind = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
threading.Thread(target=upstream.serve_forever, daemon=True).start()
(state / "meter.json").write_text(json.dumps({"port": 0, "upstreamPort": upstream.server_port,
                                             "upstreamKey": "upstream-secret"}))
module = runpy.run_path(sys.argv[2])

def start():
    server = module["make_server"](state)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server

def call(server, key, body, path="/v1/chat/completions"):
    connection = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
    connection.request("POST", path, body=json.dumps(body),
                       headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    response = connection.getresponse()
    text = response.read().decode()
    connection.close()
    return {"status": response.status, "text": text}
`

function prepare(limit: unknown, revoked = false): string {
  const state = mkdtempSync(join(tmpdir(), 'dsh-model-meter-'))
  execFileSync('python3', ['-c', [
    'import hashlib, json, sys',
    'from pathlib import Path',
    'entry = {"keyHash": hashlib.sha256(b"ticket-key").hexdigest(), "limit": json.loads(sys.argv[2])}',
    `entry["revoked"] = ${revoked ? 'True' : 'False'}`,
    `Path(sys.argv[1], "tickets.json").write_text(json.dumps({"${ticket}": entry}))`,
  ].join('\n'), state, JSON.stringify(limit)])
  return state
}

function python(state: string, body: string): unknown {
  return JSON.parse(execFileSync('python3', ['-c', harness + body, state, meter], { encoding: 'utf8' }))
}

it('meters a Ticket key, forwards with its own key, and refuses once the limit is spent', () => {
  const state = prepare({ inputTokens: 100, outputTokens: 1000 })
  const result = python(state, `
server = start()
calls = [call(server, "ticket-key", {"model": "m", "messages": []}) for _ in range(4)]
print(json.dumps({"calls": calls, "auth": [item["auth"] for item in seen]}))
`) as { calls: { status: number; text: string }[]; auth: string[] }

  expect(result.calls.map(item => item.status)).toEqual([200, 200, 200, 403])
  expect(JSON.parse(result.calls[3]?.text ?? "")).toEqual({ error: {
    type: 'permission_error', code: 'insufficient_quota',
    message: 'Ticket token limit spent: input 120/100, output 30/1000 tokens. '
      + 'The model proxy refuses further model calls for this Ticket.',
  } })
  // The refused call never reached the provider, and the Ticket key itself was never forwarded.
  expect(result.auth).toEqual(Array(3).fill('Bearer upstream-secret'))
  // The Executor ends the Ticket on this refusal, as the model client reports it, and not on a provider's own quota error.
  expect(budgetSpent(new Error(`403 ${result.calls[3]!.text}`))).toBe(true)
  expect(budgetSpent(new Error('429 {"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your current quota"}}')))
    .toBe(false)
})

it('passes and records every call of a key with no limit, enforces a side that has one, and refuses any other limit', { timeout: 30_000 }, () => {
  // sonle5/nexus-compiler#482, ruling 6: an issue may set no token limit, and its Ticket is still metered.
  const calls = (state: string, count: number) => python(state, `
server = start()
print(json.dumps([call(server, "ticket-key", {"model": "m", "messages": []}) for _ in range(${count})]))
`) as { status: number; text: string }[]
  const unlimited = prepare({ inputTokens: null, outputTokens: null })
  expect(calls(unlimited, 5).map(item => item.status)).toEqual([200, 200, 200, 200, 200])
  expect(JSON.parse(execFileSync('python3', [meter, 'usage', '--state-dir', unlimited, '--ticket', ticket], { encoding: 'utf8' })))
    .toMatchObject({ state: 'active', inputTokens: 200, outputTokens: 50, requests: 5, limit: { inputTokens: null, outputTokens: null } })
  // A side with a limit is still enforced. The refusal names the other side as having none, and the Executor ends the Ticket on it.
  const input = calls(prepare({ inputTokens: 100, outputTokens: null }), 4)
  expect(input.map(item => item.status)).toEqual([200, 200, 200, 403])
  expect((JSON.parse(input[3]!.text) as { error: { message: string } }).error.message).toBe('Ticket token limit spent: input 120/100, '
    + 'output 30/no limit tokens. The model proxy refuses further model calls for this Ticket.')
  expect(budgetSpent(new Error(`403 ${input[3]!.text}`))).toBe(true)
  // A limit that is not a whole number or null on each side refuses every call.
  for (const limit of [null, {}, { inputTokens: null }, { inputTokens: '100', outputTokens: null }, { inputTokens: true, outputTokens: null }]) {
    expect(calls(prepare(limit), 1).map(item => item.status)).toEqual([403])
  }
})

it('asks a stream for usage and records it from the final chunk', () => {
  const state = prepare({ inputTokens: 1000, outputTokens: 1000 })
  const result = python(state, `
server = start()
reply = call(server, "ticket-key", {"model": "m", "messages": [], "stream": True})
print(json.dumps({"reply": reply, "forwarded": seen[0]["body"]}))
`) as { reply: { status: number; text: string }; forwarded: Record<string, unknown> }

  expect(result.reply.status).toBe(200)
  expect(result.reply.text).toContain('"prompt_tokens": 70')
  expect(result.forwarded.stream_options).toEqual({ include_usage: true })
  const records = readFileSync(join(state, 'usage.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(records).toMatchObject([{ ticket, path: '/v1/chat/completions', model: 'm', status: 200,
    inputTokens: 70, outputTokens: 30 }])
  expect(statSync(join(state, 'usage.jsonl')).mode & 0o777).toBe(0o600)
})

it('counts Anthropic cached prompt tokens on /v1/messages against the input limit', () => {
  const state = prepare({ inputTokens: 300, outputTokens: 1000 })
  const result = python(state, `
server = start()
calls = [call(server, "ticket-key", {"model": "m", "messages": [], "stream": stream}, "/v1/messages")["status"]
         for stream in (False, True, False)]
print(json.dumps(calls))
`)
  // 12 uncached + 180 cache read + 8 cache creation = 200 input tokens per call, so the second call spends the limit.
  expect(result).toEqual([200, 200, 403])
  const records = readFileSync(join(state, 'usage.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(records).toMatchObject([
    { path: '/v1/messages', inputTokens: 200, outputTokens: 40 },
    { path: '/v1/messages', inputTokens: 200, outputTokens: 40 },
  ])
})

it('keeps the spend across a restart and reports it read-only', () => {
  const state = prepare({ inputTokens: 50, outputTokens: 1000 })
  python(state, `
server = start()
call(server, "ticket-key", {"model": "m", "messages": []})
server.shutdown()
print("{}")
`)
  const result = python(state, `
server = start()
print(json.dumps(call(server, "ticket-key", {"model": "m", "messages": []})))
`) as { status: number }
  expect(result.status).toBe(200)

  const after = python(state, `
server = start()
print(json.dumps({"refused": call(server, "ticket-key", {"model": "m", "messages": []})["status"],
                  "upstream": len(seen)}))
`)
  expect(after).toEqual({ refused: 403, upstream: 0 })

  const readFrom = Math.floor(Date.now() / 1000) * 1000
  const usage = JSON.parse(execFileSync('python3', [meter, 'usage', '--state-dir', state, '--ticket', ticket],
    { encoding: 'utf8' })) as { asOf: string }
  const readTo = Date.now()
  // asOf is the read's own time, to the second, in UTC, so a record that copies the spend shows how current it is.
  expect(usage.asOf).toMatch(ISO_SECOND)
  expect(Date.parse(usage.asOf)).toBeGreaterThanOrEqual(readFrom)
  expect(Date.parse(usage.asOf)).toBeLessThanOrEqual(readTo)
  expect(usage).toEqual({ ticket, state: 'active', inputTokens: 80, outputTokens: 20, requests: 2,
    models: [{ model: 'm', inputTokens: 80, outputTokens: 20, requests: 2, firstCallAt: expect.stringMatching(ISO_SECOND),
      lastCallAt: expect.stringMatching(ISO_SECOND) }],
    limit: { inputTokens: 50, outputTokens: 1000 }, asOf: usage.asOf })
})

it('splits the spend by the model each call asked for, with each model\'s first and last call', () => {
  // sonle5/nexus-compiler#774: a model change during a Ticket shows in its spend, with its time. The meter stamps a record when
  // its response ends, so calls that end close together may be appended out of time order; another Ticket's spend is not this
  // Ticket's, and a call that named no model has its own part, so the parts add up to the totals. The parts are in the order
  // of each model's first call, whatever the order of their first records, and a part with no recorded time is last.
  const state = prepare({ inputTokens: null, outputTokens: null })
  const call = (time: string, model: string | null, inputTokens: number, outputTokens: number, of = ticket) =>
    JSON.stringify({ time, ticket: of, path: '/v1/messages', model, status: 200, inputTokens, outputTokens }) + '\n'
  writeFileSync(join(state, 'usage.jsonl'), [
    JSON.stringify({ ticket, inputTokens: 9, outputTokens: 2, model: 'm' }) + '\n',
    call('2026-12-17T09:00:05Z', 'dsv41f', 100, 10),
    call('2026-12-17T09:00:03Z', 'dsv41f', 200, 20),
    call('2026-12-17T10:30:00Z', 'claude-opus-5-5', 1000, 7),
    call('2026-12-17T10:29:58Z', null, 0, 0),
    call('2026-12-17T10:31:00Z', 'claude-opus-5-5', 99_999, 9_999, 'b'.repeat(32)),
    call('2026-12-17T11:58:41Z', 'claude-opus-5-5', 3000, 30),
    call('2026-12-17T11:58:40Z', 'claude-opus-5-5', 5, 1),
    call('2026-12-17T14:00:12Z', 'dsv41f', 50, 5),
  ].join(''))
  const usage = JSON.parse(execFileSync('python3', [meter, 'usage', '--state-dir', state, '--ticket', ticket], { encoding: 'utf8' }))
  expect(usage).toEqual({ ticket, state: 'active', inputTokens: 4364, outputTokens: 75, requests: 8, models: [
    { model: 'dsv41f', inputTokens: 350, outputTokens: 35, requests: 3, firstCallAt: '2026-12-17T09:00:03Z', lastCallAt: '2026-12-17T14:00:12Z' },
    { model: null, inputTokens: 0, outputTokens: 0, requests: 1, firstCallAt: '2026-12-17T10:29:58Z', lastCallAt: '2026-12-17T10:29:58Z' },
    { model: 'claude-opus-5-5', inputTokens: 4005, outputTokens: 38, requests: 3, firstCallAt: '2026-12-17T10:30:00Z',
      lastCallAt: '2026-12-17T11:58:41Z' },
    { model: 'm', inputTokens: 9, outputTokens: 2, requests: 1, firstCallAt: null, lastCallAt: null },
  ], limit: { inputTokens: null, outputTokens: null }, asOf: usage.asOf })
  // The gateway and the deployment take the spend as the meter gave it.
  expect(TicketUsage.parse(usage)).toEqual(usage)
})

it('refuses unknown and revoked keys without forwarding', () => {
  const state = prepare({ inputTokens: 1000, outputTokens: 1000 }, true)
  const result = python(state, `
server = start()
print(json.dumps({"revoked": call(server, "ticket-key", {})["status"],
                  "unknown": call(server, "other-key", {})["status"], "upstream": len(seen)}))
`)
  expect(result).toEqual({ revoked: 401, unknown: 401, upstream: 0 })
  const usage = JSON.parse(execFileSync('python3', [meter, 'usage', '--state-dir', state, '--ticket', ticket],
    { encoding: 'utf8' }))
  expect(usage).toMatchObject({ state: 'revoked', inputTokens: 0, limit: { inputTokens: 1000 } })
})

it('mints a Ticket key with a limit, revokes it, keeps the limit for the reader, and re-keys a resumed Ticket', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-meter-helper-'))
  const result = JSON.parse(execFileSync('python3', ['-c', [
    'import hashlib, json, runpy, sys',
    'from pathlib import Path',
    'module = runpy.run_path(sys.argv[1])',
    'for name in ("ticket_key_create", "ticket_key_revoke", "update_tickets"):',
    '    module[name].__globals__["write"] = lambda path, content, **_: Path(path).write_text(content)',
    'commands = []',
    'real_run = module["subprocess"].run',
    'def run(command, **kwargs):',
    '    # Run the reader without runuser here, but record that the helper asked for it.',
    '    commands.append(command)',
    '    assert command[:4] == ["runuser", "-u", "dsh-alice-models", "--"]',
    '    return real_run([sys.executable, command[5], sys.argv[4], *command[7:]], **kwargs)',
    'module["subprocess"].run = run',
    'state = Path(sys.argv[2], "model-proxies", "alice")',
    'state.mkdir(parents=True)',
    'request = {"login": "alice", "ticket": sys.argv[3], "gatewayUser": "gateway", "gatewayGroup": "gateway",',
    '           "checkout": "/opt/dsh-superagent", "baseDir": sys.argv[2]}',
    'try:',
    '    module["ticket_key_create"]({**request, "limit": {"inputTokens": 5, "outputTokens": 6}}, False)',
    'except module["OnboardingError"] as error:',
    '    unset = str(error)',
    '(state / "meter.json").write_text(json.dumps({"port": 8411}))',
    'created = module["ticket_key_create"]({**request, "limit": {"inputTokens": 5, "outputTokens": 6}}, False)',
    'stored = json.loads((state / "tickets.json").read_text())[sys.argv[3]]',
    'try:',
    '    module["ticket_key_create"]({**request, "limit": {"inputTokens": 5, "outputTokens": 6}}, False)',
    'except module["OnboardingError"] as error:',
    '    twice = str(error)',
    '(state / "usage.jsonl").write_text(json.dumps({"ticket": sys.argv[3], "inputTokens": 3, "outputTokens": 1}) + "\\n")',
    'revoked = module["ticket_key_revoke"](request, False)',
    'usage = module["ticket_usage"](request, False)',
    'again = module["ticket_key_create"]({**request, "limit": {"inputTokens": 5, "outputTokens": 6}}, False)',
    'rekeyed = json.loads((state / "tickets.json").read_text())[sys.argv[3]]',
    'print(json.dumps({"unset": unset, "prefix": created["value"].startswith("dsh-t-" + sys.argv[3] + "-"),',
    '    "plain": created["value"] in json.dumps(stored), "limit": created["limit"], "baseURL": created["ticketBaseURL"],',
    '    "twice": twice, "revoked": revoked, "usage": usage, "reader": commands[0][4:7],',
    '    "again": again["value"] != created["value"] and "revoked" not in rekeyed',
    '        and rekeyed["keyHash"] == hashlib.sha256(again["value"].encode()).hexdigest(),',
    '    "resumed": module["ticket_usage"](request, False)}))',
  ].join('\n'), onboard, baseDir, ticket, meter], { encoding: 'utf8' }))

  expect(result).toEqual({
    unset: 'Ticket meter is not set up; run meter-ensure first',
    prefix: true, plain: false, limit: { inputTokens: 5, outputTokens: 6 },
    // The gateway points the Ticket's provider here; the port is the one meter-ensure gave the meter.
    baseURL: 'http://127.0.0.1:8411/v1',
    twice: 'Ticket already has a key',
    revoked: { ticket, revoked: true },
    // A ledger record with no model or time has a part of its own, with no first or last call.
    usage: { ticket, state: 'revoked', inputTokens: 3, outputTokens: 1, requests: 1,
      models: [{ model: null, inputTokens: 3, outputTokens: 1, requests: 1, firstCallAt: null, lastCallAt: null }],
      limit: { inputTokens: 5, outputTokens: 6 }, asOf: expect.stringMatching(ISO_SECOND) },
    // The root helper never loads the checkout's meter; the models user runs it in an isolated interpreter.
    reader: ['/usr/bin/python3', '-I', '/opt/dsh-superagent/scripts/dsh-superagent-model-meter'],
    // A resumed Ticket gets a new key in place of the revoked one, and its earlier spend still counts against the limit.
    again: true,
    resumed: { ticket, state: 'active', inputTokens: 3, outputTokens: 1, requests: 1,
      models: [{ model: null, inputTokens: 3, outputTokens: 1, requests: 1, firstCallAt: null, lastCallAt: null }],
      limit: { inputTokens: 5, outputTokens: 6 }, asOf: expect.stringMatching(ISO_SECOND) },
  })
})

it('keeps a stopped meter\'s port away from a new model proxy', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-meter-port-'))
  const result = execFileSync('python3', ['-c', [
    'import json, runpy, socket, sys',
    'from pathlib import Path',
    'module = runpy.run_path(sys.argv[1])',
    'with socket.socket() as probe:',
    '    probe.bind(("127.0.0.1", 0))',
    '    port = probe.getsockname()[1]',
    'root = Path(sys.argv[2], "model-proxies")',
    '(root / "bob").mkdir(parents=True)',
    '(root / "bob" / "meter.json").write_text(json.dumps({"port": port}))',
    'try:',
    '    print(module["allocate_model_proxy_port"]("alice", root / "alice", port, port))',
    'except module["OnboardingError"] as error:',
    '    print(error)',
  ].join('\n'), onboard, baseDir], { encoding: 'utf8' }).trim()
  expect(result).toBe('no protected model-proxy port is available')
})

it('plans the meter unit and validates Ticket requests in dry runs', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-model-meter-plan-'))
  const common = { operation: 'model-proxy', login: 'alice', gatewayUser: 'gateway', gatewayGroup: 'gateway',
    checkout: '/opt/dsh-superagent', baseDir,
    modelProxy: { binary: '/opt/cliproxyapi/cli-proxy-api', portRange: { start: 8317, end: 9316 } } }
  const dry = (request: object) => execFileSync(onboard, ['--dry-run'],
    { input: JSON.stringify({ ...common, ...request }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })

  const plan = JSON.parse(dry({ action: 'meter-ensure' })) as Record<string, string>
  expect(plan.unit).toBe('dsh-superagent-person-alice-model-meter.service')
  expect(plan.ticketBaseURL).toBe(`http://127.0.0.1:${plan.port}/v1`)
  expect(plan.unitContent).toContain('User=dsh-alice-models')
  expect(plan.unitContent).toContain(`ExecStart=/usr/bin/python3 -I /opt/dsh-superagent/scripts/dsh-superagent-model-meter serve --state-dir ${baseDir}/model-proxies/alice`)
  expect(plan.unitContent).toContain(`ReadWritePaths=${baseDir}/model-proxies/alice`)
  expect(plan.unitContent).toContain('ProtectSystem=strict')

  expect(JSON.parse(dry({ action: 'ticket-key-create', ticket, limit: { inputTokens: 1, outputTokens: 2 } })))
    .toEqual({ ticket, value: 'dsh-t-dry-run', limit: { inputTokens: 1, outputTokens: 2 } })
  expect(() => dry({ action: 'ticket-key-create', ticket, limit: { inputTokens: 0, outputTokens: 2 } }))
    .toThrow(/limit.inputTokens must be a positive integer or null/)
  // A side may have no limit (sonle5/nexus-compiler#482, ruling 6); a side left out is refused.
  for (const limit of [{ inputTokens: null, outputTokens: null }, { inputTokens: 1, outputTokens: null }]) {
    expect(JSON.parse(dry({ action: 'ticket-key-create', ticket, limit }))).toEqual({ ticket, value: 'dsh-t-dry-run', limit })
  }
  expect(() => dry({ action: 'ticket-key-create', ticket, limit: { outputTokens: 2 } })).toThrow(/limit.inputTokens must be a positive integer or null/)
  expect(() => dry({ action: 'ticket-usage', ticket: '../x' })).toThrow(/invalid ticket/)
})
