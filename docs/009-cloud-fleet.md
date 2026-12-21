# 009 Cloud fleet

> **Status: implemented and accepted for the current single-operator fleet, with one external provider gate.** GitHub device sign-in, organization admission, the per-person server registry, self-service onboarding, repository-scoped credential setup, authenticated deployment management, native Session forwarding, remote lifecycle/log controls, protected model credentials, server installation files, and the Fleet-controller integration are implemented. The current repository deployments, the second identity, credential separation, code writing through a disposable repository, Desktop/history recovery, and mid-Ticket reboot and Stop/Start recovery have passed their acceptance gates. OpenAI request routing is verified, but live OpenAI generation remains blocked until the OpenAI organization has API credit. Canonical DNS, durable operator alerts, and kernel-enforced read-only worker execution remain deployment limitations rather than unverified implementation work.

This document describes a fleet that runs on one always-on Linux server shared by several people, with DeepSeek Harness Desktop as an optional client. It builds on [006 Deployment](006-deployment.md) and [007 Architecture](007-architecture.md).

## Goals

- Deployments keep working while every operator's computer is off.
- Desktop stays the single operator interface and shows local Sessions and server deployments together.
- A person or a deployment is added from Desktop, without shell access to the server.
- One HTTPS address serves the whole fleet, however many deployments it holds.

## Current acceptance record

The `onenexus-team/inference-support-loop` and `onenexus-team/sglang` deployments run as separate DSH profiles on one Ubuntu 24.04 Droplet. On 2026-11-12 they passed:

- A real GitHub Issue run with Desktop and the Mac-local deployment stopped; the worker published one acknowledgement and one final reply.
- A Droplet reboot during an active Ticket, followed by the final reply once after recovery.
- A Droplet reboot with Session history open, followed by reconnection without the stale red load failure and with Inbox grouping preserved.
- Independent tmux servers and systemd cgroups, so restarting or stopping one deployment does not move or stop the other.
- Eval `one-nexus / glm-5.3-sontinh` and Executor `claude / claude-opus-5-5(auto)` on both deployments, including an actual worker turn through the configured `nexus13 / nexus13/claude-opus-5-5(auto)` route during route-acceptance testing.
- Certificate renewal, gateway recovery, both health timers, and every health component returning `ready` with no errors after reboot.
- `hdt98` completed normal GitHub device sign-in, received the isolated `dsh-hdt98` Linux user, and sees only its own deployment in Desktop.
- The `hdt98` deployment prepared and used a clean detached worktree, completed repository polling without the unsupported notification-inbox API, and recovered after a mid-Ticket Droplet reboot.
- The rebooted `hdt98` Ticket completed with exactly one acknowledgement and one final reply, and its persisted Session recorded Eval `openai / gpt-6.1-terra` and Executor `openai / gpt-6.1-sol`.
- A normal operator comment on `hdt98/dsh-superagent-onboarding-smoke#5` ran a code-writing Ticket from start to review. The agent changed only the two requested files, passed three `unittest` cases, committed as `hdt98`, pushed one branch, opened one mergeable PR, and returned one final result to the source Issue. PR #6 contains one commit and no approval or merge.
- A Desktop lifecycle Stop interrupted that Ticket after its first Assignment had reported progress. The stop completed in two seconds with systemd `Result=success` and no timeout; Start restarted the service, created a second Assignment with the recovery note, and the worker reconciled the existing branch, commit and PR without duplicating them. The source Issue and PR stayed grouped under the same Ticket, exactly one final result was posted, and the persisted Session retained Eval `openai / gpt-6.1-terra / high` and Executor `openai / gpt-6.1-sol / xhigh`. The Ticket then waited for human review rather than failing or repeating the external side effects.
- The `sonle5` deployments now use separate repository-scoped PATs. Their wrapper hashes differ from each other and from `hdt98`; each wrapper authenticates as `sonle5`, resolves only its named repository, and receives `404` for the other repository.
- Both `sonle5` deployments were migrated behind the protected proxy on 2026-11-13. Their provider profiles point only to `http://127.0.0.1:8899/v1` and reference distinct deployment-scoped proxy keys. The protected state directory is `0700`, its configuration is `0600`, and the management secret is readable only by root. The worker user cannot read the protected configuration or management secret, and the proxy user cannot read the worker credential store.
- GLM 5.3, Claude Opus 5.5, and Nexus13 Opus 5.5 returned HTTP `200` through each deployment's scoped key with `max_tokens: 65000`. An invalid proxy key returned HTTP `401`. The profiles retain `claude-opus-5-5(auto)` and the `max_tokens` compatibility field.
- The protected OpenAI key exactly matches the operator-supplied Keychain value by length and SHA-256. Both deployments can select `gpt-6.1-terra` and `gpt-6.1-sol`, but OpenAI currently returns HTTP `429 insufficient_quota` with `credit_balance_exhausted`; this is an external billing prerequisite, not a routing or proxy failure.
- On 2026-11-13, an explicit `@sonle5` request on `onenexus-team/inference-support-loop#65` exercised the same-account path end to end. The current Issue event bypassed stale conditional-request caching, was admitted as human-authored, produced one acknowledgement and one final reply, and left files, branches, labels, reviews, approvals, and merges unchanged. The persisted main Session recorded `one-nexus / glm-5.3-sontinh`; the worker Session recorded `claude / claude-opus-5-5(auto)` and successful provider responses through the protected proxy.
- All three deployment health checks report `runtime`, `relay`, `notice`, `launch`, `delivery`, `assessment`, `reply`, `evals`, `models`, and `github` as `ready`, with an empty `errors` object.
- The `hdt98` PAT was then reduced to repository-scoped Contents, Issues and Pull requests read/write plus Actions, Commit statuses, and Metadata read-only. Direct calls from its wrapper returned `200` for Actions workflow runs and commit statuses, while the unsupported Checks API returned its documented PAT `403`. Deployment commit `74ea8f8c83c9fa0f2f5ed46db37cbde101edcdf3` used the Actions fallback, and all three deployments returned all ten health components to `ready`.
- Remote lifecycle and log controls were exercised from DeepSeek Harness Desktop against `hdt98/dsh-superagent-onboarding-smoke`. Restart returned `active`; Stop produced `Stopped intentionally` and `inactive`; Start returned all ten health components to `ready`. The bounded journal remained available while stopped, and the Fleet page did not show the redundant global `Deployment unavailable: fetch failed` error during intentional transitions.
- The live gateway returned `401` without a session, `404` for a cross-person deployment, `400` for an invalid lifecycle action, and `409` for an overlapping lifecycle action. The lifecycle audit remained mode `0600` and contained no command environment or credentials.

The verified external endpoint is currently `https://dsh-superagent.201-79-39-167.sslip.io`; it is intentionally temporary until the canonical hostname is available. The reserved IPv4 remains assigned in DigitalOcean, but the current provider/network path does not complete an external TCP connection on that address. Use the verified `sslip.io` endpoint until the canonical DNS and provider routing check are complete.

`hdt98` is a second organization identity controlled by the same operator. This validates multi-account admission, repository-scoped credentials, Desktop fleet and Session history behavior, reboot recovery, and deployment isolation, but not independent teammate adoption. Its private `hdt98/dsh-superagent-onboarding-smoke` deployment is configured with its own fine-grained PAT and OpenAI provider.

## What runs

```text
Operator's computer (optional)        Server: one HTTPS address
Desktop                               Gateway (always on)
 ├─ local Sessions                     ├─ sign-in
 └─ Fleet controller ── HTTPS ──────▶  ├─ each person's deployment list
    signs in; no fleet file            ├─ forwards by deployment id ─▶ deployments ─▶ GitHub
                                       └─ deployment-scoped control/log routes
                                      privileged helper: Linux users, units, token copies, service control
                                      one Linux user per person: deployments, credentials, worktrees
                                      systemd: start at boot, restart on failure, health check
```

- **Deployment.** Unchanged in shape: one `mode: repository` profile per repository, bound to loopback.
- **Gateway.** New. It is the only listener reachable from outside the server. It signs people in, keeps each person's deployment list, and forwards management and native Session requests to the deployment they name.
- **Fleet controller.** The existing `mode: control` plugin in Desktop. It signs in to one gateway address and reads its fleet from the gateway. A local `fleet.json` keeps working for deployments on the operator's own computer.
- **Privileged helper.** New. The unprivileged gateway calls one fixed root helper through `sudo`. It creates one Linux user for each person and one DSH profile, environment file, systemd unit, state directory, worktree root and token directory for each deployment. The same helper exposes only derived-unit `status`, `start`, `stop`, `restart`, and bounded journal reads; callers cannot supply a unit name or command.
- **systemd.** Starts the gateway and every deployment at boot and restarts them on failure. A timer runs the `status` check of `scripts/dsh-superagent` and restarts a deployment that exits 1.

Desktop stores no Superagent state for server deployments. It loads a snapshot and then follows events while it is open, as it does for local deployments.

## Trust boundaries

- **One Linux user per person.** It owns that person's deployments, agent GitHub login and worktrees. Permissions and isolation in 006 Deployment still apply inside one user: workers run with `danger-full-access` as that user.
- **A separate protected user owns model-provider credentials.** For each person, the helper runs the compatible model proxy as `dsh-<login>-models`, or a short derived name when GitHub's login is long. Its state is under `/var/lib/dsh-superagent/model-proxies/<login>` with mode `0700`; configuration and authentication files are mode `0600`. The repository worker cannot read that directory. The proxy management secret is mode `0600` and readable only by root, while the management API remains bound to a stable per-person loopback port allocated from the configured `portRange`. The helper serializes allocation so protected people on one Droplet receive distinct ports.
- **Loopback is shared by every Linux user on the server.** Each deployment's management API admits the signed DSH panel session or its own native capability. The deployment creates `native-proxy-token`; the controller and service script only read it, and native Session routing uses the same credential. This closes the path where one local worker could call another person's deployment by sending only the request marker.
- **Deployment tokens stay on the server.** Desktop holds only its gateway session.
- **The controller's gateway state is local to the controller profile.** Sign-in writes `<control stateDir>/gateway.json` with the gateway URL entered in Fleet and the gateway's opaque session token; sign-out keeps only the URL. It never contains the GitHub access token.
- **The gateway is unprivileged.** Creating Linux users and services belongs to a separate privileged helper that offers a fixed set of operations.
- **Remote controls are deployment-scoped.** The gateway derives the systemd unit from the authenticated GitHub login and deployment id, serializes lifecycle actions per deployment, and writes attempt/result records to a `0600` audit log. It does not grant Desktop root or generic `systemctl` access.
- **Remote logs are bounded.** Log responses contain at most 80 journal lines and 64 KiB, and both the gateway and controller redact token-like values and authorization headers.
- **Legacy shared deployments are owner-scoped.** An entry in `deployments` is visible only to the `ownerLogin` named on it. New self-service deployments live under `people` and are visible only to that person.
- **Self-service GitHub credentials use one fixed operation.** **Connect agent account** runs a second GitHub device flow with `repo` scope, separate from the person's `read:org` sign-in, and the gateway receives the agent's token directly; a pasted PAT is sent to the gateway once instead. The gateway passes it to the helper, which writes a `0700` wrapper owned by that person’s Linux user and updates the deployment’s GitHub Source. The helper also rewrites the wrappers of that person’s other deployments recorded with the same agent account, when the token can push to their repositories, because GitHub revokes the oldest OAuth tokens of an account that holds too many. The token is not stored in the registry, returned by the API or committed.
- **Repository workers receive only a deployment-scoped proxy key.** The protected proxy owns the Claude and ChatGPT logins, Nexus13 login, OneNexus API key and OpenAI API key. Provider profiles for every deployment point at the loopback model proxy and reference a versioned deployment key. The key can authenticate only through that proxy.

## Sign-in

The gateway uses GitHub device sign-in and runs it itself. Desktop shows a code, the person enters it at GitHub, and the gateway receives the result directly from GitHub. It admits members of the configured organization and people with write access to a public repository that already has a deployment, then issues its own session to Desktop. No GitHub token is stored on the operator's computer.

This needs one OAuth app with device flow enabled. It requests read access to organization membership and nothing else.

### Controller state

The Fleet controller's `<stateDir>/gateway.json` is different from the gateway's server-local registry. On a Mac, nobody writes it by hand. **Settings → Fleet** shows a **Gateway address** field next to **Sign in with GitHub** until someone signs in. The field is prefilled with the address saved in `gateway.json`, or else with the controller's optional `gatewayUrl` configuration, or else left empty.

`POST /orchestrator/api/gateway/device` with `{ url }` first checks that `GET <url>/gateway/api/health` answers `{ "gateway": true }`. A gateway older than that route answers 401 there, and that is accepted too. Any other answer is refused with 400. The controller then starts that gateway's device flow and remembers the address with the device code. After the person finishes the flow at GitHub, `POST /orchestrator/api/gateway/session` with `{ device_code }` completes sign-in at the remembered gateway. It writes `gateway.json` with that address and the gateway token:

```json
{
  "version": 1,
  "url": "https://<gateway-address>",
  "token": "<gateway session>"
}
```

The controller then reads `/gateway/api/fleet` and merges those deployments with its local `fleet.json`. Management requests use `<gateway>/gateway/api/deployment/<id>/<route>` and native Session requests use `<gateway>/gateway/native/<id>/…`; the deployment native tokens stay on the server.

The controller checks `gateway.json` about once a second. When a sign-in or sign-out changes it, the controller closes Desktop's Session connections with code 1012. Desktop reconnects, and the merged Session list then includes the gateway's deployments for the current sign-in, with no app restart.

## People and deployments

- `Create my cloud account` creates the person's Linux user and registry entry.
- Adding a deployment creates its profile and service and starts it.
- A person may run several deployments on one repository, such as a reviewer and a compiler, and several people may each deploy their own Superagent on a shared repository, as human collaborators do. Fleet, the deployment selector and Access name deployments that share a repository `owner/repository · id`. Each deployment on a shared repository needs its own agent GitHub account, so a mention, review request or assignment addresses exactly one Superagent. Turn on the GitHub Source's repository-wide **Receive …** switches on at most one deployment per repository; with them off, a deployment works only on what addresses its own agent account.

### Credentials

Each person brings an agent GitHub account and model-provider access.

1. Invite the agent GitHub account to the repository as a collaborator with write access.
2. In Desktop, sign in to Cloud Fleet and create the cloud account and deployment. Under **Settings → Access → Agent GitHub identity**, select **Connect agent account**, open the shown GitHub page while signed in as the agent account, and enter the code. The gateway refuses the signed-in person's own account on a shared repository and another deployment's agent before it accepts the agent's pending invitation to the repository, then refuses an account that still cannot push. **Paste an existing token instead** accepts a fine-grained PAT instead and does not accept invitations. The helper writes the deployment's `gh` wrapper, writes the same token into the wrappers of the person's other deployments of that agent account that it can push for, and saves the wrapper in the GitHub Source; it never stores the token in the gateway registry. Desktop shows the connected login and offers **Reconnect**; it has no disconnect action. When GitHub issues an expiring token, the gateway stores its refresh token in `agent-tokens.json` (mode `0600`) in its state directory, renews the token before it expires, and rewrites the renewed token into the same deployments. Saving a pasted token or a refused refresh removes the stored refresh token. When GitHub rejects the agent token with HTTP 401, the GitHub Source reports an error that asks you to reconnect the agent account.
3. In **Settings → Access → Model gateway**, write the OneNexus or OpenAI key, or select **Sign in with Anthropic** for the one-click subscription login; **Add another account** adds more Anthropic subscriptions to the same proxy, and **Remove** takes one out after confirmation. Each account gets its own model prefix, and every deployment gets one `claude-<prefix>` provider per connected account so Eval and Executor can pick a specific subscription; when the proxy forces model prefixes, as every proxy the onboarding helper creates does, these replace the pooled `claude` provider. The Mac opens the provider page and runs only a temporary `127.0.0.1:54545` callback listener; the OAuth tokens land in the Droplet's protected proxy user, never in Mac Keychain or browser state.
   **Sign in with ChatGPT** adds an OpenAI subscription (ChatGPT plan) the same way, through CLIProxyAPI's Codex login, with a temporary `127.0.0.1:1455/auth/callback` listener; the OpenAI sign-in page sends the browser back only to that address, the one `codex login` also uses, so the two cannot run at once. The card lists each account with its plan. Once every account expired it offers **Sign in to ChatGPT again**; signing in with the same account renews its credential in place and keeps its prefix. OpenAI accounts form no pool, because their unprefixed model ids (`gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-5.6-sol`) are also the OpenAI API key's: every deployment gets one `codex-<prefix>` provider per connected account, with the chat models the proxy serves that account's plan as `<prefix>/<model>`. The provider follows the proxy's model list as it changes, and keeps its models while the proxy reports none for the account. A newly listed model takes its context window, output limit and reasoning efforts from the proxy's model definitions, which are the Pro plan's; other plans serve GPT 5.6 with a 372,000-token context window. The account stays apart from the API key only while the proxy forces model prefixes (`routing.force-model-prefix: true`); the card marks an account that unprefixed model ids still reach.
4. Signing in to Anthropic or ChatGPT, or saving the OneNexus key, also adds that provider to the selected deployment. An account's provider keeps the entry of each model it already lists, so limits changed under **Settings → Models → Edit provider** stay. The same settings mutation moves every provider profile that still calls its upstream directly behind the person’s loopback proxy. A deployment without a configured proxy credential receives a new deployment key under a fresh credential reference; the old worker-readable upstream credentials are unset only after the transition succeeds, and a failure rolls the new key, credential, and provider configuration back.

The device-flow token carries the OAuth `repo` scope, which covers every repository the agent account can access; keep the agent account's access limited to the deployment's repositories. Grant a pasted PAT Contents, Issues and Pull requests read/write; Actions and Commit statuses read-only; and Metadata read. GitHub does not expose the account notification inbox or the Checks API to fine-grained PATs, so set the GitHub Source's **Read the account notification inbox** off and enable **Receive new Issues** and **Receive comments**. DSH reads check runs when the token supports them and otherwise falls back to repository Actions workflow runs plus Commit statuses. Repository polling therefore remains least-privilege; do not replace the PAT with an over-broad classic token merely to make notification or CI polling succeed.

The PAT may belong to a dedicated agent account or the signed-in operator. Same-account operation requires an explicit mention on a new Issue or PR; comments and reviews are accepted when they do not carry the hidden marker every Superagent reply, and every comment, closing comment or review a worker posts through `gh`, receives. This keeps single-account fleets usable without turning the agent's own replies into new Tickets.

Before the helper writes the wrapper, the gateway asks GitHub which account the token signs in to and records that login on the deployment. It refuses the token, without storing it, when the account cannot push to the repository, when the account is another deployment's agent on the same repository, or when the repository is shared and the account is the signed-in person's own. The error names the account to invite as a collaborator with write access; accept the invitation as that account, then save the token again. Mutual review on a shared repository works because each Superagent is a separate collaborator: GitHub does not let a pull request's author approve it.

Token-based agent credentials are still reachable by that person's worker because the worker runs as that Linux user. That is the intended agent-account boundary, not an isolation boundary against prompt injection; use a dedicated agent GitHub account with least-privilege access.

The `worker` helper operation prepares a separate worker user, `dsh-<login>-w`, that can edit the person's worktrees and ticket directories and read the agent CLIs, worker shims and kubeconfigs, but has no access to `dsh-home` or the deployment databases and tokens. Workers do not run as it yet. DSH runs bash tool commands through `@deepseek-ai/dsh-subprocess-local`, which kills a command's whole process group as the deployment user, and runs file write and edit tools inside the deployment process. A `sudo -u` prefix cannot fix either: the deployment user cannot signal processes owned by the worker user, so stopped commands and background jobs would survive. Switching needs DSH to spawn subprocesses with another uid while keeping a privileged handle that can signal the tree, and to perform fs-tool writes as that uid. The worker's `worker-gitconfig` will also need `safe.directory` entries for the person's repositories, since git refuses repositories that another uid owns.

The protected proxy reduces model-key exposure but does not make workers read-only. Workers can still read the deployment PAT, sibling worktrees under the same person's Linux identity, and any other data that identity can access. Kernel-enforced per-Ticket filesystem and egress isolation remains deferred.

## Address

The fleet has one address. A server can start on its IP address with a short-lived certificate and move to a hostname later. That move changes configuration only: the gateway's address on the server and in Desktop.

## Lifecycle and logs

Generated per-person deployments advertise `lifecycle` and `logs` capabilities in the gateway fleet response. Desktop shows Start, Stop, Restart, and journal-tail controls only for deployments that advertise the relevant capability. Legacy shared deployments remain visible but do not claim control paths that their generic systemd units do not implement. Gateway deployments that the person controls also show **Remove**, which asks for confirmation, then stops the deployment, revokes its model-proxy keys, and archives its state on the server (see 010 Cloud deployment).

- Start and restart first use the deployment management API. If it is unavailable, the controller asks the gateway for the derived systemd state, so an intentionally stopped deployment appears as `stopped` rather than `unreachable`.
- Stop runs `systemctl stop` through the fixed helper. The launcher receives a 300-second graceful-stop budget, systemd allows
  330 seconds for that stop operation, the privileged helper allows 340 seconds for `systemctl`, and the gateway allows 350
  seconds for the helper. Each outer timeout therefore leaves room for the inner operation to finish and report its result.
- Requests for the same deployment are rejected with HTTP `409` while another lifecycle action is running. Actions on different deployments remain independent.
- Lifecycle authorization is checked against the signed-in person before the helper runs. Another person's deployment returns HTTP `404`.
- The gateway appends one attempt and one result record to `<gateway stateDir>/audit.jsonl` with mode `0600`. The log never contains provider credentials, tokens, or command environments.

## Moving a local fleet

- Stop the local deployments first. Two running copies would both poll GitHub as the same account.
- State contains absolute paths: the database, Session files and git worktrees. Keep the same absolute paths on the server.
- Credentials held in an operating-system keychain do not move. Create them again on the server.

## Not in this version

- Alerts when a deployment needs a person.
- Changes to DeepSeek Harness or Desktop themselves.
- Isolated workers per Ticket.

## Open decisions

None. The Linux Droplet, TLS certificate issuance/renewal and Mac-off acceptance test remain operational validation work rather than design decisions.
