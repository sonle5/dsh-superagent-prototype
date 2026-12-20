# 010 Cloud deployment

This guide installs a self-service cloud fleet on a Linux server. The gateway uses one HTTPS address, and each person who onboards from Desktop receives one Linux user, profile and systemd deployment.

## 1. Create the Droplet

Use a General Purpose Droplet with at least 2 dedicated vCPUs and 8 GB RAM. Attach a 50 GB volume for `/var/lib/dsh-superagent`, enable weekly backups, and reserve a public IP. The examples assume Ubuntu or another Linux distribution with systemd.

SSH in, add a non-root gateway user, and install Node.js 22.19+ or 24, pnpm, Python 3.8+ with PyYAML (`python3-yaml`), tmux, git, `gh`, `sudo`, and the `dsh` command.
Install `gh` from GitHub's official package repository and verify `gh --version` reports 2.48 or later; the version packaged by older Ubuntu releases cannot read paginated API responses as DSH requires.

```sh
sudo mkdir -p /opt/dsh-superagent /etc/dsh-superagent /var/lib/dsh-superagent/gateway
sudo chown -R <gateway-user>:<gateway-group> /var/lib/dsh-superagent/gateway
git clone <this-repository> /opt/dsh-superagent
cd /opt/dsh-superagent
pnpm install && pnpm build
dsh --version
```

`/opt/dsh-superagent` may be owned by an administrator and readable by the gateway user. The gateway never writes to the checkout; the onboarding helper and generated services only read it and run its fixed scripts.

`dsh` must be on the path named by the gateway unit, for example `/usr/local/bin/dsh`.

## 2. Configure the gateway

Create a GitHub OAuth app with device flow enabled. It needs no client secret on the server. Request only the `read:org` scope.

Merge [examples/cloud/gateway.cordis.patch.yml](../examples/cloud/gateway.cordis.patch.yml) into the gateway profile's `cordis.patch.yml`, then set the concrete server address, certificate paths, profile name, and gateway state directory. DSH supports TLS directly, but it does not redirect HTTP or renew certificates. Use a certificate valid for the address the Desktop client will use.

For Let's Encrypt, select the certificate source in `/etc/dsh-superagent/tls.env`, then install the renewal hook so a renewed certificate is copied into the gateway’s TLS directory and the gateway restarts:

```sh
sudo install -o root -g root -m 0600 \
  /opt/dsh-superagent/examples/cloud/letsencrypt/tls.env.example \
  /etc/dsh-superagent/tls.env
# Edit /etc/dsh-superagent/tls.env and replace the placeholders.
sudo install -o root -g root -m 0755 \
  /opt/dsh-superagent/examples/cloud/letsencrypt/reload-gateway.sh \
  /etc/letsencrypt/renewal-hooks/deploy/dsh-superagent-gateway
```

Verify renewal, including the hook, with:

```sh
sudo certbot renew --dry-run --no-random-sleep-on-renew
```

Copy [examples/cloud/gateway.env.example](../examples/cloud/gateway.env.example) to `/etc/dsh-superagent/gateway.env`, and install the certificate and key under `/etc/dsh-superagent/tls/` so the fleet user can read them but other users cannot.

Install the bundle into the gateway profile:

```sh
DSH_HOME=/var/lib/dsh-superagent/dsh-home \
  dsh plugin --profile superagent-gateway add "link:/opt/dsh-superagent"
```

Create `/var/lib/dsh-superagent/gateway/gateway.json` from [examples/cloud/registry.example.json](../examples/cloud/registry.example.json). The `url`, `stateDir`, and `workspace` values must be absolute server paths. Set `onboarding.modelProxy.binary` to the CLIProxyAPI executable and `onboarding.modelProxy.portRange` to a private loopback range of at most 1,000 ports. The helper assigns one stable port per person and serializes allocation, so two protected people on one Droplet cannot share a proxy port. Each repository deployment is bound to loopback; the gateway is the only public listener.

For a fresh self-service fleet, use an empty `deployments` list and fill in `people`/`onboarding` only. A shared entry in `deployments` is a migration record and must name `ownerLogin`; it is visible only to that GitHub login.

## 3. Install the fixed privileged helper

The helper is a fixed Python program, not a generic shell entry point:

```sh
sudo chown root:root /opt/dsh-superagent/scripts/dsh-superagent-onboard
sudo chmod 0755 /opt/dsh-superagent/scripts/dsh-superagent-onboard
```

Allow only the gateway user to run exactly that file as root:

```text
<gateway-user> ALL=(root) NOPASSWD: /opt/dsh-superagent/scripts/dsh-superagent-onboard
```

The helper accepts only ten JSON operations on standard input: `person`, `deployment`, `deployment-remove`, `credentials`, `status`, `lifecycle`, `logs`, `model-proxy`, `worker`, and `cluster`. It never accepts a shell command, profile name from the request, arbitrary path, unit name, or arbitrary command. It creates `dsh-<github-login>`, derives a safe Linux username when GitHub’s login is long, creates that person’s directories, initializes the deployment profile from DSH's shipped `web` template, installs the Superagent bundle, writes a root-owned environment file, enables a per-person unit, waits for the deployment native token, and copies that token into a gateway-readable directory owned by the gateway user.

The `worker` operation prepares, but does not yet use, a less-privileged worker user `dsh-<login>-w` (a short derived name when GitHub's login is long). It creates that user with a `0700` home under `/var/lib/dsh-superagent/workers/<login>` and gives it POSIX ACLs: traverse on the person's home, `deployments/` and each `deployments/<id>`; read and write, with default entries so later files stay writable by both users, on `worktrees/` and each `deployments/<id>/work` (the default ticket execution root); and read, with default entries, on `bin/agent-*`, `.kube/`, and each `deployments/<id>/worker-bin`. `worker-gitconfig` is already `0644`. The helper runs every `find` and `setfacl` as the person through `runuser` with `-P`, so it never follows a symbolic link and can change only files that user owns. `credentials` grants the worker the rewritten `bin/agent-<id>` again. `dsh-home`, the deployment databases and `native-proxy-token` get no entry, so the DSH session store, transcripts and deployment token stay the person's only. Run `worker` again after adding a deployment or refreshing a kubeconfig: a file written with mode `0600`, as kubeconfigs are, gets an ACL mask of `---`, so its inherited worker entry grants nothing until `worker` sets it again. It then installs `/etc/sudoers.d/dsh-superagent-worker-<login>` after `visudo -c` accepts it: `dsh-<login> ALL=(dsh-<login>-w) NOPASSWD:SETENV: ALL`. It needs `setfacl` (the `acl` package). Workers keep running as `dsh-<login>` until DSH can spawn tool commands as another user; see 009 Cloud fleet.

The `model-proxy` operation has a fixed action allowlist: `ensure`, `status`, `claude-start`, `claude-callback`, `claude-status`, `claude-cancel`, `claude-remove`, `codex-start`, `codex-callback`, `codex-status`, `codex-cancel`, `codex-remove`, `deployment-key-create`, `deployment-key-prune`, `deployment-key-revoke`, `provider-key-set`, `meter-ensure`, `ticket-key-create`, `ticket-key-revoke`, and `ticket-usage`. It migrates the legacy proxy directory with a root-owned backup before changing ownership, installs a hardened systemd unit as `dsh-<login>-models`, writes the management secret as root-only `0600`, keeps the management API loopback-only, and never returns provider credentials or active client keys. A config it creates forces model prefixes (`force-model-prefix: true`, which CLIProxyAPI v8 saves as `routing.force-model-prefix`), so a prefixed subscription account serves only its `<prefix>/<model>` names; an existing config keeps its setting. The `claude-*` actions run CLIProxyAPI's Anthropic login and the `codex-*` actions its Codex login, the ChatGPT sign-in of an OpenAI subscription; both need CLIProxyAPI v8, whose `/v8/management/oauth/*` routes take either provider. `status` lists `anthropicAccounts` and `openaiAccounts` (`auth/claude-*.json` and `auth/codex-*.json` credentials, an OpenAI account with its ChatGPT plan) and gives each account without a prefix one through `PATCH /credentials/fields`; a prefix is unique among the accounts of its provider. Each prefixed OpenAI account also lists `models`, the chat models `GET /credentials/models` reports for its credential, sized and given reasoning efforts by `GET /routing/model-definitions/codex`, without Codex's approval-review model or the image models. Those definitions are the Pro plan's, so an account on another plan gets that plan's smaller context window, 372,000 tokens, for the GPT 5.6 models. `codex-remove` removes only a `codex` credential, as `claude-remove` removes only a `claude` one.

The `cluster` operation has a fixed action allowlist: `connect`, `status`, `renew`, and `remove`. It takes no shell, path or unit from the request; the cluster name is `[a-z0-9-]{1,32}` and every other field is checked against a fixed pattern. Every cluster is reached through a bastion: the form names its ssh host and user, the API address (`host:port`), the minter token, and optionally a namespace and chips. `connect` creates the person's tunnel user `dsh-<login>-tunnel` and a per-cluster ed25519 key it owns, and returns the far end's `authorized_keys` line, `restrict,port-forwarding,permitopen="<apiHostPort>",permitlisten="127.0.0.1:1",from="<gateway public IP>",command="/bin/false" ssh-ed25519 …`, with the host key fingerprint (`ssh-keyscan`). Until that is confirmed the form shows the line as a command for a bastion set up with sonle5/nexus-compiler `platform/bastion.md`, `printf '%s\n' '<line>' | ssh root@<bastion host> nexus-bastion add-key`, with a copy button, next to the fingerprint; it is gone once the cluster connects. Only a resubmit carrying that fingerprint records it in `known_hosts` and installs `dsh-superagent-person-<login>-cluster-<name>.service` (`Restart=always`), which runs `ssh -N -L 127.0.0.1:<port>:<apiHostPort>` with `StrictHostKeyChecking=yes`, on a port from the person's range. The `from=` address is this server's source address toward the bastion (a UDP `connect`, which sends nothing); the registry's optional `onboarding.clusters.publicAddress` overrides it for a server behind NAT. Without a `caData` the helper reads the cluster CA from the anonymous `kube-public/cluster-info` ConfigMap (kubeadm publishes it) through the tunnel, once, and verifies every later call against it: trust rests on the bastion host key the person confirmed. The minter token (ServiceAccount `nexus-compiler-minter`, which may only create `serviceaccounts/token` for `nexus-compiler-agent`; see sonle5/nexus-compiler#541), the agent token and the cluster settings are root-only `0600` under `/var/lib/dsh-superagent/clusters/<login>/<name>/`. The helper mints the agent token with `POST /api/v1/namespaces/<ns>/serviceaccounts/nexus-compiler-agent/token` and `expirationSeconds` 86400 and writes `<person home>/.kube/clusters` (one context per cluster: `<name>`, or `<name>/<namespace>` outside `supercompiler`; server `https://127.0.0.1:<port>`; `tls-server-name` is the given name or the API host) and `.kube/clusters.json` (name, context, namespace, chips, state, expiresAt; no secret), both `0640` with a worker read ACL. `dsh-superagent-person-<login>-cluster-renew.timer` runs `renew` hourly and re-mints any token with less than a third of its lifetime left. `status` with a name checks `/readyz` through the tunnel and then mints, reporting `connected`, `tunnel-down`, `auth-failed` or `minter-expired`. Without a name it lists the recorded entries, each with its tunnel unit as it is now, read from `systemctl show`, the unit's journal and the kernel's socket table, so no cluster is contacted: while ssh does not listen on the tunnel port, the entry reads `host-key-changed`, with the fingerprint ssh was shown, if the far end's host key is not the confirmed one, else `tunnel-down`, with the last line of ssh's latest run since `connect` last wrote the confirmed key and systemd's restart count. The index keeps the recorded state, and nothing accepts a new key but a `connect` carrying its fingerprint. It probes without the helper's lock, so a slow cluster does not hold up a `connect`, `renew` or model proxy change, and drops the result if the cluster was reconnected, renewed or removed meanwhile. `remove` stops the unit, deletes the key, tokens and context, and returns the key line to delete on the far end. Executors see the two paths as `DSH_SUPERAGENT_KUBECONFIG` and `DSH_SUPERAGENT_CLUSTERS`.

The per-Ticket token limit is enforced by `scripts/dsh-superagent-model-meter`, a small standard-library Python front proxy that runs as `dsh-<login>-models` in its own hardened unit, `dsh-superagent-person-<login>-model-meter.service`, on a second loopback port from the same range. `meter-ensure` writes its settings and installs the unit; it reports `ticketBaseURL`. The gateway runs it when a person's first Ticket key finds no meter. The meter forwards to the person's CLIProxyAPI with its own client key (`dsh_meter_…`), so a Ticket key works only through the meter. `ticket-key-create` takes a 32-hex Ticket id and `limit: {inputTokens, outputTokens}`, each a whole number or null for no limit on that side, returns a `dsh-t-<ticket>-…` key once with the meter's `ticketBaseURL`, and stores only its SHA-256 with the limit in `tickets.json`; it replaces a revoked key, so a resumed Ticket is keyed again, and refuses while the Ticket has a live one. `ticket-key-revoke` disables the key at Ticket end and keeps the limit. Before forwarding, the meter answers HTTP 403 `insufficient_quota` once either total has reached its limit, where a side whose limit is null has none and any other value refuses every call; it is not 429, which DSH retries. After each response it appends the provider-reported `usage` (from the JSON body, or the final stream chunk; it sets `stream_options.include_usage`) to `usage.jsonl`. The ledger and `tickets.json` are `0600` in the `0700` state directory, so neither the gateway nor a worker can write them. `ticket-usage`, and `dsh-superagent-model-meter usage --state-dir <dir> --ticket <id>`, print `{ticket, state, inputTokens, outputTokens, requests, models, limit, asOf}`, `asOf` being the UTC time of the read. `models` splits the same spend by the model each call asked for, null for a call that named none, in the order of each model's first call: `{model, inputTokens, outputTokens, requests, firstCallAt, lastCallAt}`, the last two being the UTC seconds at which the meter recorded that model's first and last call, so a model change during the Ticket shows with its time (sonle5/nexus-compiler#774). A Ticket can overshoot its limit by the requests already in flight when it is reached.

Every 5 seconds the gateway asks each person's deployment, with its native capability, which Tickets want a key, their spend so far or have ended (`GET /orchestrator/api/meter`; see Token budget in [003 Execution](003-execution.md)). For a key it runs `ticket-key-create` with the Ticket's budget (`meter-ensure` first when needed), stores the key in the deployment as the credential `DSH_TICKET_KEY_<TICKET ID>`, and sets the provider profile `dsh-ticket-<ticket id>`: a copy of the Executor's provider, which must call the person's model proxy, with the meter's base URL and that credential. A key no profile can use is revoked again. For the spend so far it runs `ticket-usage` alone and answers it. For an ended Ticket it runs `ticket-key-revoke`, then `ticket-usage`, removes the profile and the credential, and answers the spend (`PUT /orchestrator/api/meter/<ticket id>`). Neither route answers without the native capability, and the key reaches neither an answer nor the registry.

The generated unit name is:

```text
dsh-superagent-person-<github-login>-<deployment-id>.service
```

The helper starts and enables it directly. Do not enable a generic `dsh-superagent@` unit for a self-service deployment.
The generated unit treats launcher statuses 2 and 3 as successful startup because the process is running and waiting for operator action; those component/setup states remain visible through health checks.

The same sudoers rule also supplies deployment-scoped lifecycle control and bounded logs. For those requests the helper derives the unit name from the already validated GitHub login and deployment id; the gateway never sends a unit name. `status` runs `systemctl is-active`, `lifecycle` accepts only `start`, `stop`, or `restart`, and `logs` accepts 1–80 lines from that unit's journal. The helper has no generic shell or arbitrary `systemctl` entry point.

`deployment-remove` takes the same login and deployment id. Under the model-proxy lock it first revokes the deployment's `dsh-<id>-` client keys, and fails before any other change when the person's proxy does not answer. It then disables and stops the deployment's service, health timer and recovery units, deletes their unit files, the tmpfiles entry, the environment file, the `bin/agent-<id>` wrapper and the gateway token directory, and moves the deployment state directory (databases and backups), its worktree and its DSH profile into `deployments/.removed/<id>-<UTC timestamp>/` with mode `0700`. It never deletes that archive; restore by moving the directories back and creating the deployment again, or delete the archive by hand.

## 4. Onboard from Desktop

Start Desktop with the controller profile, then use the Cloud Fleet card:

1. Sign in with GitHub device flow.
2. Select **Create my cloud account**. This creates the person entry and Linux user.
3. Enter a lowercase deployment id and `owner/repository`, then create the deployment. The gateway calls the fixed helper and returns only non-secret metadata. A repository you or another person already deploy on is accepted: you may run several deployments on one repository, such as a reviewer and a compiler, each with its own id and agent account.
4. Open **Settings → Access** and select **Connect agent account** under **Agent GitHub identity**, then authorize the shown code on GitHub as the deployment's agent account. This device flow requests the `repo` scope and accepts the agent's pending invitation to the repository; **Paste an existing token instead** takes a PAT instead. The gateway refuses an account that is already another deployment's agent there, the signed-in person's own account on a shared repository, or an account that cannot push to the repository, and names the account to invite as a collaborator. The helper writes a `0700` `gh` wrapper owned by that person and saves it in the GitHub Source. The same token replaces the wrapper token of the person's other deployments recorded with that agent account when it can push to their repositories, so reconnecting one deployment renews them all. The token is not written to the gateway registry or returned by the API. For a pasted PAT, grant Contents, Issues and Pull requests read/write; Actions and Commit statuses read-only; and Metadata read. Turn off **Read the account notification inbox**, and enable repository Issue/comment polling; fine-grained PATs can read neither the notification inbox nor the Checks API. DSH falls back to repository Actions workflow runs and Commit statuses for CI. On a repository shared with another deployment, leave repository polling to one deployment; the others turn on **Treat review requests as addressed** and **Treat assignments as addressed**, which also find open requests without notifications once per sweep interval; a token that reads the notification inbox delivers them sooner. The gateway stores the device flow's refresh token and renews an expiring agent token every `agentTokenRefreshMinutes`; a refused refresh requires **Reconnect**.
5. In the same **Access** page, configure the protected model gateway. **Sign in with Anthropic** opens the provider page in a new tab while the Mac listens only on `127.0.0.1:54545` for the one-time callback; **Sign in with ChatGPT** does the same for an OpenAI subscription on `127.0.0.1:1455`. Write OneNexus or OpenAI API keys through the write-only forms.
6. Signing in or saving the OneNexus key adds that provider to the deployment and moves every direct-key provider profile behind the protected loopback proxy in the same step. Verify **Models** and the Eval/Executor routes shown on the Access page before retiring the legacy shared proxy key.

The generated deployment card also exposes Start, Stop, Restart, and a journal tail. These calls remain HTTPS requests to the same gateway. The gateway checks ownership, rejects overlapping lifecycle actions for that deployment with HTTP `409`, and writes attempt/result records to `/var/lib/dsh-superagent/gateway/audit.jsonl` with mode `0600`. The journal tail is limited to 80 lines and 64 KiB and redacts authorization headers, bearer tokens, API keys, and URL query tokens.

`DELETE /gateway/api/deployment/<id>` removes a generated deployment its owner owns: the gateway returns `404` for another person's or an unknown deployment, `501` for a deployment the registry lists without onboarding, and `409` while an onboarding or lifecycle request is running. It audits the attempt, runs `deployment-remove`, then drops the deployment from the registry and closes its native route, and returns `{id, removed: true, archive}`. A failed helper call leaves the registry unchanged. The deployment card's **Remove** button sends this request after confirmation and shows the archive path.

Stopping preserves the deployment database, Session history, repository grouping, model selections, and worktrees. The
launcher gets 300 seconds to finish active-task teardown, systemd allows 330 seconds for that operation, the helper allows
340 seconds, and the gateway allows 350 seconds. These nested limits ensure systemd does not apply its 90-second default or
an outer watchdog does not kill the request before the launcher can finish. A stopped deployment is reported as `stopped`
from its systemd state even though its loopback management API is intentionally unavailable; Start remains available.

The self-service deployment’s state paths are:

```text
/var/lib/dsh-superagent/people/<login>/deployments/<deployment-id>
/var/lib/dsh-superagent/people/<login>/worktrees/<deployment-id>
/var/lib/dsh-superagent/people/<login>/artifacts
/var/lib/dsh-superagent/model-proxies/<login>
/var/lib/dsh-superagent/gateway/tokens/<deployment-id>
```

The gateway can read the copied native token but cannot read the person’s home state, protected proxy state, or OS keychain. The repository worker runs as `dsh-<login>` and cannot read the `0700` protected-proxy directory owned by `dsh-<login>-models`.

## 5. Optional: migrate an existing deployment

The generic units and this section are for one-time migration of an existing Mac deployment, not for adding future people or repositories.

For each repository, create a separate DSH profile, state directory, loopback port, and clean checkout or worktree root:

```sh
DSH_HOME=/var/lib/dsh-superagent/dsh-home \
  dsh --profile superagent-<deployment-id> --from-default-profile web --dump-config >/dev/null
DSH_HOME=/var/lib/dsh-superagent/dsh-home \
  dsh plugin --profile superagent-<deployment-id> add "link:/opt/dsh-superagent"
sudo -u <fleet-user> mkdir -p \
  /var/lib/dsh-superagent/deployments/<deployment-id> \
  /var/lib/dsh-superagent/worktrees/<deployment-id>
```

Merge [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) into that profile. Keep its `webserver.host` on `127.0.0.1`, choose a unique port, and set the `stateDir` to the deployment directory. Configure the model provider, agent GitHub CLI, repository, policy, and execution prepare command through the profile's normal setup flow or documented settings API.

Copy [examples/cloud/deployment.env.example](../examples/cloud/deployment.env.example) to `/etc/dsh-superagent/deployments/<deployment-id>.env` with the same values used in the gateway registry.

Put that deployment in the gateway registry’s `deployments` list and set `ownerLogin` to the GitHub login of its operator. Without `ownerLogin`, it is hidden from every signed-in person.

## 6. Install systemd supervision for the gateway and a migrated deployment

Copy the four unit files from `examples/cloud/systemd/` to `/etc/systemd/system/`, replacing `<fleet-user>` and `<fleet-group>` in each file.
Keep the gateway unit's `StandardOutput=null` and `StandardError=journal`: DSH prints its one-time web login URL to standard output, so journaling standard output would expose the login token to every user who can read the journal.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-superagent-gateway.service
sudo systemctl enable --now dsh-superagent@<deployment-id>.service
sudo systemctl enable --now dsh-superagent-health@<deployment-id>.timer
```

The deployment unit starts the existing `scripts/dsh-superagent` launcher, which starts `dsh --profile ... --no-open` in tmux and records the process. The health timer runs every five minutes. The recovery unit runs `scripts/dsh-superagent-recover` as its `ExecCondition`, which allows a restart when status exits 1 and no intentional stop is active, or when status exits 3 (waiting for setup) and the deployment's agent GitHub CLI wrapper changed after the service last started, as a reconnected token does; intentional stops, component errors and other setup waits are not restarted automatically. The unit then runs `systemctl restart` on the deployment unit as root (`ExecStart=+`), so the service starts in the deployment unit's cgroup rather than the recovery unit's, and the deployment user needs no permission to manage units. The health unit records those operator-action failures, while the recovery unit finishes successfully because declining an unsafe restart is its expected outcome.

Self-service deployments use the helper-generated per-person unit and health units, not `dsh-superagent@`. Their environment file sets `TMPDIR` and `NODE_COMPILE_CACHE` to the deployment's `tmp` directory under its state directory, so the service and its workers write temporary files there instead of `/tmp` on the root disk. The helper's `/etc/tmpfiles.d/dsh-superagent-person-<login>-<id>.conf` rule has `systemd-tmpfiles` remove entries in that directory that have gone unused for a day. A deployment onboarded before this change keeps writing to `/tmp` until the helper runs its `deployment` operation again and the deployment restarts.

Gateway logs are available with:

```sh
journalctl -u dsh-superagent-gateway.service -f
```

## 7. Connect Desktop

On the operator's Mac, create the controller profile from [examples/control.cordis.patch.yml](../examples/control.cordis.patch.yml). Start Desktop, open **Settings → Fleet**, enter `https://<gateway-address>` as the **Gateway address**, choose **Sign in with GitHub**, and complete GitHub device sign-in. To prefill the address on every Mac, set the optional `gatewayUrl` in that profile's `dsh-superagent` entry. Before sign-in starts, the controller checks that the address answers `GET /gateway/api/health`, and it refuses an address where no gateway answers. Sign-in writes the controller's `<stateDir>/gateway.json` with the address and the resulting gateway session token. Desktop never stores the GitHub OAuth token or a deployment native token.

Every Mac joins the same way. A second Mac signed in as the same person reads the same deployments and Access state from the gateway; nothing is copied from the first Mac.

A headless controller, with no Desktop to show Fleet, is still set up by writing `<stateDir>/gateway.json` by hand. Use `{"version": 1, "url": "https://<gateway-address>"}`, then sign in through the controller's `gateway/device` and `gateway/session` routes.

The acceptance test is:

1. Comment on a GitHub Issue or pull request in the deployment repository.
2. Quit Desktop and shut the Mac.
3. Wait for a new Ticket, worker Session, or GitHub reply from the server.
4. Reboot the Droplet, then confirm the deployment unit, health timer, and gateway return to service.

Also repeat the Droplet reboot while a Ticket is mid-turn and while its Session history is open in Desktop. The turn must finish and publish once, the history must reconnect without a red load failure, the Session must remain grouped under its repository, and the configured Eval and Executor models must remain unchanged.

Check each deployment’s management health directly from the server:

```sh
sudo systemctl start dsh-superagent-<deployment-health-unit>.service
sudo journalctl -u dsh-superagent-<deployment-health-unit>.service -n 80 --no-pager
sudo systemctl is-active dsh-superagent-<deployment-health-timer>.timer
```

The status output must report `runtime`, `relay`, `github`, `models`, `evals`, `delivery`, and `reply` as `ready`, with an empty `errors` object. The timer must be `active`.

### Acceptance record

The current single-operator fleet was accepted against commit `3721da1f7ffa0b863dfc5fe6c271dc9011ffc2b1` on 2026-11-12:

- Both repository deployments ran while the Mac-local deployment was stopped.
- A GitHub Issue trigger published exactly one acknowledgement and one final reply.
- A reboot during an active Ticket recovered the turn and published the final reply once.
- A reboot with Session history open restored the stream without a red load error and preserved repository grouping.
- Each deployment had a distinct systemd cgroup and tmux server (`dsh-superagent-0f7069013d78a64a` and `dsh-superagent-6f95e55831dcd2ba`).
- Eval and Executor settings survived restart: `one-nexus / glm-5.3-sontinh` and `claude / claude-opus-5-5(auto)`. A real worker turn also succeeded through `nexus13 / nexus13/claude-opus-5-5(auto)` before the Executor was restored to Claude.
- Both health timers stayed active and every health component returned `ready` with no errors.
- A forced certificate renewal and `certbot renew --dry-run --no-random-sleep-on-renew` both succeeded.
- A second organization identity, `hdt98`, completed normal device sign-in and account provisioning as `dsh-hdt98`. Desktop showed only its deployment, access to `sonle5`'s deployments returned `404`, and the `sonle5` home directory was unreadable to it.
- The `hdt98` deployment used a clean detached worktree, became ready with repository polling, and completed a mid-Ticket Droplet-reboot test with exactly one acknowledgement and one final reply.
- The `hdt98` persisted Session selected Eval `openai / gpt-6.1-terra` and Executor `openai / gpt-6.1-sol`, and the same values remained after reboot.
- `sonle5` now uses separate repository-scoped fine-grained PATs for `inference-support-loop` and `sglang`. Each wrapper authenticates as `sonle5`, can read only its configured repository, and receives `404` for the other repository. All three deployment wrapper hashes are distinct.
- All three deployments report every health component as `ready`, with no component errors, and the public gateway rejects unauthenticated fleet requests with HTTP `401`.

The current verified public endpoint is `https://dsh-superagent.201-79-39-167.sslip.io`. The reserved address and canonical organization hostname remain pending because external TCP routing on the reserved address and Cloudflare access are not available yet.

The `hdt98` account now has its own private `hdt98/dsh-superagent-onboarding-smoke` deployment, fine-grained repository PAT, and OpenAI provider. Its prepared-worktree, polling, reboot, model-attestation, normal sign-in, Session-history, and blast-radius checks have passed. The account-onboarding test also exposed a partial-provisioning recovery bug. Existing Linux users are now required to have their directories and `0700` home permission repaired before onboarding returns successfully, with regression coverage in `tests/onboarding-helper.spec.ts`.

Remote lifecycle and log controls were accepted on 2026-11-13 against deployed commit `700b823a34c43d26c43e2ed8552b6ceff38af670`:

- Desktop Restart completed in about five seconds and returned `active`.
- Desktop Stop changed the card to `Stopped intentionally` and the service to `inactive`; the bounded journal remained visible.
- Desktop Start returned the service to `active`, and all ten management-health components returned to `ready`.
- A second live run stopped the deployment while a code-writing Ticket was working. Systemd completed the Stop in two seconds with `Result=success`, no timeout, and no signal. After Start, the Ticket used the same Session and worktree, recorded the first Assignment as `hostRestarted`, delivered the recovery note to a second Assignment, and asked the worker to reconcile remote state before continuing.
- The recovered worker found the existing branch, commit and PR, did not create duplicates, and finished in `person / review`. The source Issue and PR remained grouped under one Ticket. The branch contains one commit, the PR is mergeable, the only changed paths are `acceptance/code_writing_probe.py` and `acceptance/test_code_writing_probe.py`, and the required three-test `unittest` run passed.
- The persisted worker Session retained Eval `openai / gpt-6.1-terra / high` and Executor `openai / gpt-6.1-sol / xhigh` after Stop/Start. Exactly one acknowledgement and one final result were posted to the source Issue.
- The hdt98 Session ID, Eval `openai / gpt-6.1-terra / high`, Executor `openai / gpt-6.1-sol / xhigh`, and recent history remained unchanged.
- The live gateway returned `401` unauthenticated, `404` for another person's deployment, `400` for an invalid action, and `409` for an overlapping action. Audit records were mode `0600` and contained no credentials or command environment.
- `pnpm check` passed with 71 test files, 1,332 tests, and the production build. The Fleet-page regression also verifies that an intentional selected-deployment poll failure does not produce a redundant global error banner.
- The final least-privilege CI polling deployment uses commit `74ea8f8c83c9fa0f2f5ed46db37cbde101edcdf3`. The `hdt98` wrapper returned `200` for Actions workflow runs and commit statuses; its expected Checks API `403` is covered by the Actions fallback. After restarting the gateway and all deployments, each of the three deployments reported all ten health components as `ready`.

Protected model credentials were live-validated on 2026-11-13:

- Both `sonle5` deployments now use distinct deployment-scoped keys and point every model provider at the per-person loopback proxy. No worker-visible provider profile contains a direct Claude, Nexus13, OneNexus or OpenAI credential.
- The proxy configuration is mode `0600` under a `0700` state directory owned by `dsh-sonle5-models`; its management secret is mode `0600` and root-owned. The worker cannot read either protected file, and the proxy identity cannot read the worker credential store.
- The current CLIProxyAPI v8 layout is read from `server.port`, while legacy configurations using top-level `port` remain supported.
- GLM 5.3, Claude Opus 5.5, and Nexus13 Opus 5.5 returned HTTP `200` through both deployment keys with `max_tokens: 65000`. Invalid proxy keys returned HTTP `401`.
- Eval remained `one-nexus / glm-5.3-sontinh` and Executor remained `claude / claude-opus-5-5(auto)` on both deployments.
- OpenAI `gpt-6.1-terra` and `gpt-6.1-sol` resolve through both deployments with the exact configured key, but generation is currently blocked by the OpenAI organization's `429 insufficient_quota` balance. A replay run must not be recorded as passed until the organization has API credit.
- The full local gate passed after the compatibility changes: typecheck, 72 test files, 1,350 tests, and the production build.

## Profile: agentic compiler runs

[examples/supercompiler](../examples/supercompiler/) holds the settings of a deployment that runs nexus-compiler agentic compiler sessions from issues on a fork: the Executor, Policy, GitHub Source and prompt blocks, the Ticket prepare command, the `compiler-bench` skill, and the steps that apply it on this Droplet, with the steps only a person takes marked.

## Migration and upgrades

- Stop the Mac-local deployment before starting its server copy; two running deployments polling one GitHub account duplicate work.
- Copy each deployment's database, lock files, Session catalog, worktrees, and `native-proxy-token` while it is stopped, keeping absolute paths unchanged.
- Recreate model access in **Settings → Access → Model gateway**. Complete the provider sign-in or write the API key on the Droplet-side proxy. For agent GitHub credentials, use **Settings → Access → Agent GitHub identity**; OS keychain credentials do not migrate.
- Before upgrading, stop the deployment unit, snapshot `/var/lib/dsh-superagent`, pull this repository, run `pnpm install && pnpm build`, and restart the gateway and deployments.
