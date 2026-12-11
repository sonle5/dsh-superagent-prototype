Run an agentic compiler session on the GPUs through compiler-bench: turn 0, submit triples, read feedback, write the final record.

The GPUs are reached only through `compiler-bench` in the nexus-compiler pod, by this one command. Never run docker, podman, helm, ssh or any other kubectl verb, and never touch another pod, namespace or context; none of them is the GPU path, and the kubeconfig allows only this exec.

```sh
CB=$DSH_SUPERAGENT_DIR/.compiler-bench.json
CTX=$(jq -r .context "$CB") NS=$(jq -r .namespace "$CB") ROOT=$(jq -r .root "$CB")
export KUBECONFIG=${DSH_SUPERAGENT_KUBECONFIG:-$HOME/.kube/clusters}
cb() { kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- python3 -m nexus_compiler compiler-bench "$@"; }
pod() { kubectl exec -i --context "$CTX" -n "$NS" nexus-compiler -- "$@"; }
```

`.compiler-bench.json` in the Ticket directory names the session root, the issue's GPU-hour budget, and the cluster prepare picked for the issue's "Hardware" chip (its kubeconfig context and namespace), so every turn and `final` stay on that cluster; the prepare command wrote it and started turn 0, with `--lock` the issue's "Lock" when the issue names one. Pass `--root "$ROOT"` to every compiler-bench command but `test`, which takes none. Rerun turn 0 yourself only to recover it (the commands below), with the budget and start commit from `.compiler-bench.json`: the budget is recorded once, from the issue, and a rerun with another budget is refused.

## Turn 0

Turn 0 first takes its lock (sonle5/nexus-compiler#525): the session root's `lock.json` when it has one, else the issue's lock (`--lock`) once every input it records is this session's, else the lock CPU pass, run in turn 0 itself; it never overwrites a lock already in the session root. `pod cat "$ROOT/session/lock_source.json"` says which (`how`: `found`, `reused` or `built`), with the lock's `sha256` and `commits`: the nexus-compiler commit that measured the lock beside the session's. Turn 0 then builds the fork's start commit (`start_commit` in `.compiler-bench.json`), boots that image and measures the baseline and its noise floor on it, so the baseline and every turn run the same engine build. The build and the cold boot take a while. It is done when `pod cat "$ROOT/session/turn0.json"` succeeds and `pod tail -n 5 "$ROOT/zero.log"` ends in a JSON line with the short-window baseline.

Wait for it with a watcher subagent, never a background job in your own shell: your shell's jobs are killed 30 minutes after your turn ends (a prototype limit), and a subagent runs on. Start one with `subagent`, telling it to read zero.log every few minutes and to message you once the log ends in that JSON line or an `error:` message, then end your turn. If turn 0 itself is killed (out of memory, a pod restart), it writes neither, and the pod has no `pgrep`, so tell the watcher also to run `pod sh -c 'grep -qs compiler-bench "/proc/$(cat "$1")/cmdline" || echo gone' sh "$ROOT/pid"` before each read, and to message you when it prints `gone` while turn 0 is neither done nor failed. That is a fault outside the commit (below), with the log's last lines in place of the `error:` message.

Turn 0 failed when zero.log ends in an `error:` message, whether or not turn0.json exists (compiler-bench prints its expected failures as one `error:` message, not a traceback). The message can run over several lines: the lines after `error:` are part of it and carry the pod log tail or the parser output (sonle5/nexus-compiler#497), so read from the `error:` line to the end of the file (`pod sed -n '/^error:/,$p' "$ROOT/zero.log"`). Recover it yourself; every case below is yours, not a person's, except a launch refused at startup:

- `turn 0's build of <commit> failed`: if the cause is outside the commit (the builder restarted, a registry error), rerun with `--retry`. If the commit itself does not build, fix it on `agent/$DSH_SUPERAGENT_NAME`, push, and rerun with `--commit` the fix and `--start-commit` the start commit. The baseline is then the fix's, recorded in lock.json as `baseline_commit` next to `start_commit`.
- `the baseline ran in <image>, turn 0 serves the start build <image>: rerun zero with --inputs`: the build is done but its reproduction did not finish; rerun as below (it has `--inputs`).
- `--hours is needed: the lock records no reproduction window to book from`: rerun with `--hours H` only when the issue or a person gives H; never compute it yourself. If neither does, comment on the issue quoting the message and wait for a person's H.
- `the session's GPU-hour budget is recorded: a rerun of turn 0 may not change it`: rerun with `BUDGET` exactly as `.compiler-bench.json` has it.
- `the session is past turn 0`: turn 0 is done; do not rerun it, go on to the turns.
- `the supplied lock's <field> is …, this session's is …: rebuild it with no --lock (#525)`: the issue's lock was recorded for other inputs. Do not edit either lock. Comment on the issue quoting the message and saying turn 0 builds its own lock, then rerun as below; the rerun passes no `--lock`, so turn 0 runs the lock CPU pass (CPU only, nothing booked).
- `<path> is not --lock <lock>: turn 0 never overwrites a lock (#378)`: the session root already has another lock, which is the session's. Comment on the issue quoting the message and saying turn 0 keeps the session root's lock, then rerun as below (no `--lock`).
- turn0.json exists but zero.log still ends in `error:` (for example `turn 0's short runs need every one scored`): the build, the reproduction and turn0.json are recorded and only the short-window baseline failed. Rerun with the second command below: the same budget, and no `--commit` or `--inputs`.
- The launch refused at startup: `error: SGLang refuses the argv in image <image>: <parser output>` followed by `Turn 0 booked nothing. Do not change the engine to accept this launch: …`. Turn 0 checks the launch with the start image's own parser before it books any GPU, so this comes soon after the build, with nothing booked. The same case is an `error: <url>: the run exited before READY after N s … Its log ends:` whose log tail is a parser error (for example a removed or renamed flag, in the parser's own words). Quote the parser output as the `error:` message prints it: it keeps the last 800 characters, each line's spaces collapsed. Do not rerun the same launch: it fails the same way. Turn 0 recorded the refusal in `$ROOT/session/launch_refusal.json` (the refused argv, its environment, the image and the parser's message). Restate the launch yourself and rerun turn 0 with it (the restatement, below); do not ask first. A parser error that only shows in the log tail records no refusal file, so `--launch-source refusal` is refused for it: take the fallback, a person's launch (below), quoting the log tail on the issue.
- The launch larger than the booking: `error: SGLang resolves the launch to a world size of N GPUs; the booking holds M GPUs (multi-node booking: sonle5/nexus-compiler#507)`. SGLang accepts the launch, but the platform books one node today; that is a platform gap (#507), not a fault in the launch. Turn 0 booked nothing. Do not rerun: report blocked on #507 on the issue, quoting the message, and wait for a person's decision. A person may decide a launch that fits the booking (a person's launch, below); say in your comment that such a launch changes the published layout, so the baseline is no longer the published one.
- `error: the image's SGLang reports no resolved layout, so its launch's GPUs are unknown (#503)`: the start image's SGLang does not publish its resolved layout, a platform problem and not the launch's fault. Turn 0 booked nothing. Do not rerun: it fails the same way. Quote the message on the issue and report blocked.
- Anything else (for example `not ready in N s`, a run that exited before READY for another reason, or a failed hot reload or conformance check): read the log tail first. A fault in the engine or the compiler adapter (a traceback in SGLang's or `compiler_adapter`'s code, a control call that gets no answer, a check the adapter fails) is yours, as for a commit that does not build: fix it on `agent/$DSH_SUPERAGENT_NAME`, push, comment on the issue quoting the `error:` message with the log tail and naming your fix, and rerun with `--commit` the fix (below). Do not wait for a person, and never patch nexus-compiler or the platform to get past it. A fault outside the commit (the cluster, the builder, the pod): before any rerun, comment on the issue quoting the `error:` message with the pod log tail under it, and say you are rerunning once. The same error after that one rerun: report blocked on the issue with the message and its log tail.

Turn 0 boots and scores one launch, the baseline: the launch it reproduced, `launch` in turn0.json. Its measure runs at that launch too, and the cost model's pick is its re-rank on the measured inputs, checked by SGLang. Under the `cost_model` start protocol, turn 0 names that pick beside the baseline and does not boot it (sonle5/nexus-compiler#607): `start` in turn0.json holds the pick's `layout` and `launch` (`server_argv` and `gpus`, and `servers` for prefill+decode) and, per phase, its `scheme` and `estimate` beside `baseline_scheme`, the scheme of SGLang's layout of the baseline. `start.differs` is true when a phase's pick is not the baseline's scheme, and null when the reproduction recorded no SGLang layout to compare. A pick that differs is a launch turn for you to try, scored against the same baseline: submit `start.launch.server_argv` as its `--launch` (for prefill+decode, `start.launch.servers` as they are, each server's `role`, `server_argv` and `env` in order). It is a suggestion, not a rule: the turns' scores decide. Under `leading_config`, `start` names the published launch, which is the baseline.

A reused or found lock may have been measured by another nexus-compiler commit than the session's: then turn 0 prints `note: the lock was measured by nexus-compiler <commit>, this session runs <commit>` to zero.log and records `commit_differs: true` in `lock_source.json` (`commits.lock` is `unknown` when the lock records none). Turn 0 does not refuse or rebuild for it, and SGLang's check and the booking check still guard every launch. You decide: once turn 0 is done, run `cb cost-model --root "$ROOT"`, which ranks the layouts with the session's code and the lock's measured inputs and prints the ranking as JSON (CPU only, nothing booked). Compare its `phases.aggregated.chosen`, `phases.prefill.chosen` and `phases.decode.chosen` with turn 0's pick: under `cost_model`, each phase's scheme fields with `start.phases.<phase>.scheme` in turn0.json; under `leading_config`, with the lock's `start.layout` (`pod cat "$ROOT/lock.json"`). If they agree, the start stands; if they differ, the session's code ranks another layout first, and that layout is the launch turn to try, never a change to turn 0's baseline. Say on the issue, in your turn 0 comment, which you chose and why. The ranking is a suggestion, not a rule: the turns' scores decide.

The restatement (sonle5/nexus-compiler#536). Turn 0's baseline is the fork's: the session's start commit, built. The published launch and number are a recorded comparison point, never a gate. Published launches lag the engine, so a launch the start image no longer parses is the normal case. Restate the launch so the start image's SGLang serves what the published launch served: rename or replace the flag or environment variable the parser names, in SGLang's current spelling. Read SGLang's resolved layout of both, as JSON from `cb resolve`, never read from the flags: `cb resolve --root "$ROOT" --published` for the published launch, which prints two sides: `published`, the published launch with its own environment in the published image, and `launch`, the launch turn 0 reproduced, in the image it reran in; and `cb resolve --root "$ROOT" --launch '<restated argv>'` for the restatement in the start image (the default image) and the lock's launch environment; add `--launch-env '<JSON object>'` only when the restatement changes the environment, then the whole environment as for the rerun (below). It runs SGLang's parser on CPU and books nothing. Compare every field of the published layout and the restatement's and name each one that differs; SGLang's values decide, not the flags. Quote the `sources` of each layout as printed: they name where SGLang computed each value, and a value whose source starts with `absent:` is unknown in that image, so name it as not SGLang's own. A published image older than the fork's adapter has no launch layout: then `published` holds `server_args`, SGLang's own resolved ServerArgs as that image printed them, with their `source`, and nothing derived from them. Compare the fields both sides name (for example `tp_size`, `dp_size`, `ep_size`), quote that `source`, and name each layout field the ServerArgs do not hold (for example `world_size`) as having no published value; never compute it from other fields. A side that prints `refused` is SGLang's or the runner's refusal in that image: quote it as printed. Prefer a restatement that keeps the published layout; when none keeps it, take the closest one the parser accepts and say which part changes. Layout is recorded, not enforced: turn 0 records both layouts and the published point in turn0.json. Quote the published launch as compiler-bench recorded it, never rebuilt from the recipe by hand: in `pod cat "$ROOT/lock.json"`, `reproduction.published_launch.server_argv` if present, else `reproduction.launch.server_argv` (the top-level `launch` has the engine file's deltas applied, so do not quote it as the published one). Comment on the issue, in one comment, with the published launch, the parser's message as printed, the restated launch and both layouts side by side, then rerun turn 0 at once with `--launch` the restated launch and `--launch-source refusal`: compiler-bench records the refusal as the restatement's source and keeps the published launch beside it. `--launch-source refusal` needs the refusal file; it is refused when turn 0 recorded none. It is also refused when the refusal was recorded in another image than the one turn 0 now serves (an engine fix since): rerun turn 0 without `--launch`, so the published launch is checked again in the new image.

Never change the engine so it accepts a removed or renamed flag again: that changes what the baseline measures, so restate the launch instead (sonle5/sglang#14 ruling 1). An engine fix that makes the start commit boot at all is allowed: commit it as your fix (`FIX`, below) and rerun with it. If turn 0 refuses the restated launch with the parser again, it records the new refusal: restate again from that message. If it refuses it otherwise (`--launch is a JSON array of strings …`, `SGLang resolves the launch to a world size of N GPUs; the booking holds M GPUs …`, `the image's SGLang reports no resolved layout …`), handle the message as listed above.

A person's launch is the fallback, not the path: ask on the issue only when you cannot reach a launch the start image parses and the booking holds, or for a #507 hit. Then end your turn and wait. Only an allow-listed person, sonle5, decides; a reply from anyone else is not one. A rejection with no launch is not a go: report blocked. Rerun with `--launch` the launch exactly as that comment gives it and `--launch-source` that comment's link; compiler-bench marks the run steered (R12). If turn 0 refuses that launch, do not rerun it or change it: quote the refusal on the issue and wait for a new decision.

The restated launch is a JSON array of strings: it starts with `"python3","-m","sglang.launch_server"`, holds `"--model-path"` followed by its value, and holds the port as its own token, `"--port","{port}"` (the joined `--port={port}` is refused), and SGLang's resolved world size fits the booking (one node today, sonle5/nexus-compiler#507); turn 0 refuses any other before booking. Nothing else about the layout is refused: pipeline parallelism, replicas and whatever a model override sets are served, and the boot is the answer. Pass `--launch-env '<JSON object>'` only when the restatement changes the environment, and then pass the whole environment: the lock's launch environment (`launch.env` in `pod cat "$ROOT/lock.json"`, the one the restatement resolves and boots with in the start image) with the change applied, since `--launch-env` replaces it entirely. Never copy the published environment (`reproduction.published_launch.env`): it belongs to the image the reproduction ran in. In your restatement comment, name each variable the published environment sets that the lock's does not, and whether you carried it over.

The rerun, with `BUDGET` and `START_COMMIT` the `budget_gpu_hours` and `start_commit` of `.compiler-bench.json`, and `FIX` your fix (`START_COMMIT` itself for `--retry` or a plain rerun). A rerun never passes `--lock`: the first turn 0 already put the lock it took in the session root, which every rerun finds. With a restatement, add `--launch "$LAUNCH_JSON" --launch-source "$SOURCE"`, where `SOURCE` is `refusal` or the comment link of a person's launch; once a launch is restated, every later rerun of this command passes both too. The short-window rerun below takes neither: it reads the launch turn 0 recorded. It runs detached in the pod like the first turn 0, keeps the failed log as `zero.<time>.log` and writes a new zero.log; wait for it the same way:

```sh
pod sh -c 'cd "$1" && cp zero.log "zero.$(date +%s).log" && shift && { setsid nohup python3 -m nexus_compiler compiler-bench zero "$@" >zero.log 2>&1 </dev/null & echo $! >pid; }' sh "$ROOT" \
  --root "$ROOT" --budget-gpu-hours "$BUDGET" --commit "$FIX" --start-commit "$START_COMMIT" --inputs "$ROOT/inputs.json" [--launch "$LAUNCH_JSON" --launch-source "$SOURCE"] [--retry] [--hours H]
```

For a failed short-window baseline only:

```sh
pod sh -c 'cd "$1" && cp zero.log "zero.$(date +%s).log" && shift && { setsid nohup python3 -m nexus_compiler compiler-bench zero "$@" >zero.log 2>&1 </dev/null & echo $! >pid; }' sh "$ROOT" \
  --root "$ROOT" --budget-gpu-hours "$BUDGET"
```

## A turn: the triple

Every turn submits exactly three things: the setup image by digest, the launch command, and the candidate.

1. Commit your engine change on the Ticket branch `agent/$DSH_SUPERAGENT_NAME` and push it to the fork.
2. Request its setup image with `cb build --root "$ROOT" "$COMMIT"` (the full 40-hex commit). It returns at once with `state`: `running`, `done` with `image` (`ghcr.io/sonle5/sglang-compiler@sha256:…`, the digest to submit), or `failed` with `log_tail`. Call it again to read the state; a commit already running or done is not built twice. A build takes a while, and its image then pays a cold boot on its first submit: keep submitting launch and candidate turns on the last digest meanwhile. After a failure, fix the cause (a commit not pushed, a compile error in `log_tail`), push a new commit and request that; `--retry` rebuilds the same commit only when the cause was outside it. A turn that only changes the launch or the candidate reuses the last digest. The image is built by the commit's own `compiler_adapter/Containerfile` (with `compiler_adapter/rust_image/`), the recipe nexus-compiler's engine file names (`build.containerfile`); an engine change that needs a different image edits that recipe in place in the same commit, never moving it. The recipe installs only the commit's `python/` and `rust/`, with `pip install --no-deps` over the base image: a dependency bump, a new aiter or any other change to what the base provides is silently not picked up unless the same commit adds an explicit `RUN pip install …` (or a new `BASE`) to the Containerfile. The builder reaches only github.com, ghcr.io, Docker Hub, pypi.org/files.pythonhosted.org, static.rust-lang.org and crates.io, so nothing from repo.radeon.com or download.pytorch.org. Crates come from `cargo fetch --locked`: commit the updated `Cargo.lock` with any `Cargo.toml` change. `MODULES` in `rust_image/build_rust_extensions.py` must equal the `python-module`s the `rust/*/Cargo.toml` files declare. The build ends in `rust_image/check_offline.py`, whose JSON line in `log_tail` names what failed. The builder runs one build at a time, so builds requested by several agents queue. Rebuilding something the base image provides, such as aiter, takes far longer than the usual delta build, and the booked GPUs wait idle through it.
3. Submit, with the launch as a JSON argv array and the candidate forward file on stdin (omit `--forward` for the stock forward):

```sh
cb submit --root "$ROOT" --digest "$DIGEST" --commit "$COMMIT" --launch "$LAUNCH_JSON" --forward - < candidate.py
```

A submit waits in the GPU queue and then runs the scoring window; run it in the background and wait for its JSON.

A submit whose `error` this skill does not explain (for example `not READY within N s`, or `engine serve exited before READY; <log> ends:` with the log's last lines) gets the same treatment as in turn 0: before any rerun, comment on the issue quoting the error with any log tail under it, and say you are resubmitting once. A launch SGLang's parser refuses at a submit is yours to fix, never a ruling: turn 0 already served its launch on the start image, so either your launch change or your commit broke it. Fix the commit or the launch; never propose a restated launch for it. A submit refused with `SGLang resolves the launch to a world size of N GPUs; the booking holds M GPUs (multi-node booking: sonle5/nexus-compiler#507)` is not a fault in your launch but the platform's one-node gap: note it on the issue as a #507 hit, with the launch, and keep exploring launches that run on the booking.

## Reading the feedback

The JSON line has: `turn`, `kind` (hot_reload, restart or build), `digest`, `commit`, `launch`, `candidate`, `gpus`, `conformance`, `quality`, `correctness`, `window` (the fast tier's `period_ms`, `decode_pass_ms` and `periods`), `controls` (its `verdict` against the session's nulls), `promotion`, `baseline`, `kernel_report`, `score` (`total_tok_s_per_gpu`, `vs_baseline_in_noise`, `client_exit`, `errors`, `run_root`, `wall_seconds`), `queue` (depth, tiers, seconds queued ahead, job times), `banked`, `not_banked`, `not_produced` (each field the turn did not produce, and why), `cost`, `error` and `outcome`.

A candidate is judged in two steps. The fast tier scores it at the lock's depth against the session's nulls: `controls.verdict` must be separable and faster (`contrast_ms` below 0), or `promotion.promoted` is false and `promotion.reason` says why. A turn with no forward pass to time on the fast tier (a launch-only change) is promoted without it, so only its slow-tier run scores it (see "Order of turns"). Only a promoted candidate runs the slow tier, the launch at full depth with the scored client, which sets `score`; `promotion.promoted` stays true only if that run passes. A turn counts only when `banked` is true, which needs both; `not_banked` and `error` say why not. `score.vs_baseline_in_noise` is how far the slow-tier score is from turn 0's baseline, in its noise: read it to rank banked turns, not as the gain test. Fix conformance, quality or correctness failures before chasing throughput. `cost` is this turn's own GPU time, not the session's: its `wall_seconds`, `gpu_hours` and `score_gpu_hours` (the scored run's part of `gpu_hours`). The session's spend against its budget, idle GPUs included, is `idle_gpu_hours` plus every kind's `gpu_hours` but turn 0's (`zero_short`, `zero_failed`) in `pod cat "$ROOT/session/cost.json"`.

After each turn, comment on the issue in two or three lines: the turn, the triple (digest, commit, launch change), the score against the baseline, banked or not and why, and the budget spent.

## What a turn costs

Price each idea from this session's own costs before you choose it. Another session's figures don't carry over: the same kind of turn costs differently on another model, chip or launch. Each kind pays for:

- **A forward on a pair with a warm fast-tier engine** (`hot_reload`): two fast-tier jobs on that engine's slice, each a swap, the request window and a restore.
- **A pair's first forward**: the same, after the pair's fast engine boots at the tuned depth and runs its nulls.
- **A promotion** (the fast tier finds the forward separably faster): the slow tier's job on the launch at full depth, then turn 0's client, warm-up included, at the short window. If the pair has no warm full-depth engine, one boots first and runs the pair's quality eval.
- **A setup turn** (no `--forward`): a cold boot at full depth, conformance on a digest's first turn, the pair's quality eval, the slow tier's job, and the scored client with its warm-up.
- **Idle GPUs**: while any engine is up, every booked GPU that no turn is using is charged.
- **Waiting**: a boot waits for the scored windows on its node to end, and a window waits for a boot there. The turn's `cost.gate_wait_seconds` is that wait.

The measured prices are in the session:
- `cost` in each turn's feedback;
- `pod cat "$ROOT/session/cost.json"`, per kind (`turns`, `wall_seconds`, `gpu_hours`), with `idle_gpu_hours`;
- `queue.job_times` per tier, in the latest feedback.

A kind with no turns yet has no price. Price it after its first turn, and price again as the figures change.

## Order of turns

Nothing enforces an order, but this one gets the most out of the budget. Each (setup image, launch command) pair has its own engines. A forward is a hot reload into the warm fast-tier engine of its pair, scored on the fast tier: the cheapest measurement the session has. When the pair has none, the forward is a restart that boots it first. A setup turn (a launch change or a build, with no `--forward`) boots one engine, the launch at full depth, and is scored only by the slow tier.

Split the budget: spend at most a third of it on setup turns, and keep at least half for forwards. Count a turn submitted with no `--forward` as a setup turn, at its feedback's `cost.gpu_hours`. Nothing refuses a turn past these shares. They are there because settling the setup first has used up whole budgets before a single forward ran (sonle5/sglang#26 and #36).

1. Settle a setup: submit launch and build turns until one is banked as best, or until setup turns have spent a third of the budget. Then go to step 2 on the best banked setup, which is the start setup if nothing beat it.
2. Run forward candidates on that setup's warm engine (its digest and launch; see "Writing a forward") until they stop gaining. Don't put forwards on the start setup once a better one is banked.
3. Revisit the setup with what the forwards showed. First stack the setup changes already banked into one triple, for example a build on top of a launch change. Then make the next engine or launch change aimed at what limited the forwards, and go back to step 2 on the new best.
4. Before `final`, submit the stacked triple of your banked wins (setup changes and the best forward), so the final, which runs the best banked triple, can pick their combination rather than a single turn's result.

With several subagents, run the steps side by side: one stays on step 2 on the best setup while another works on step 3.

## Writing a forward

A forward is one Python file that defines a function named `forward`. The adapter runs the file in a namespace of its own and binds `forward` to the served model as its method. So it takes the same arguments as the model class's `forward` and returns what that returns. A file with no `forward` function is refused: "forward file must define a forward function".

- **Start from the stock forward**: the model class's `forward` in the fork at the setup's commit, in its model file under `python/sglang/srt/models/`. The file shares no globals with that module, so import every name it uses.
- **Change what makes the forward slow.** The fast tier's `kernel_report` in the feedback lists each rank's top kernels. The file can call the fork's modules and kernels, as the stock forward does.
- **Submit it on the best setup's digest and launch**, with the commit that built the digest: `cb submit --root "$ROOT" --digest "$DIGEST" --commit "$COMMIT" --launch "$LAUNCH_JSON" --forward - < candidate.py`.
- **How it is judged, in order:**
  1. its outputs against the reference (`correctness`);
  2. the fast tier's window against the session's nulls (`controls.verdict`);
  3. the slow tier, if it is promoted.

  Fix a `correctness` failure before anything else.
- **Why forwards are cheap.** A forward changes neither the launch nor the image. It needs no build, and on a warm pair no boot, so several fit in the price of one setup turn (see "What a turn costs").

## Parallel agents

Once turn 0 is done, run the session as N identical subagents rather than one line of turns, with N at most 8: a tree holds at most 8 active subagents, and a ninth `subagent` call fails rather than waits. Start each with `subagent`, giving it a `name` (`a1`, `a2`, …) and the same brief. A subagent does not get this skill or your environment, so the brief carries them itself: the `cb` and `pod` definitions above with the literal kubeconfig path, `CTX` and `NS` values in place of the variables, the literal `ROOT` value, the Ticket name in place of `$DSH_SUPERAGENT_NAME`, the submit command, the feedback fields, "What a turn costs", the budget split from "Order of turns", "Writing a forward", the stopping rule from "Budget and the end", and the rules below. Each works in its own git worktree of the Ticket checkout on the branch `agent/<ticket>-<name>`. It runs turns, setup or forward, until the budget is spent or until it has priced every idea it has against the session's costs and declined each one.

Start the subagents once, for the whole session: a subagent is a worker, not one idea. Don't tell a subagent to stop while budget remains and it has work. When its setup idea is done, give it forwards on the best setup. Tell each one the names of the others and that you are `lead`. They talk only by `send_message` to those names, which reaches a working recipient at its next step and wakes an idle one; to wait for a message, a subagent ends its turn (a message wakes it), and never polls. Keep no task board, shared notes file or other shared record; the messages are the whole coordination.

Each subagent:

1. Before it starts an idea, tells the others what it is about to try, so no two spend GPU time on the same thing.
2. After every turn whose result changes what the others should try (a gain, a dead end, a failure mode, a launch that does not fit), tells them the result in a line or two.
3. Before each submit, reads `queue` in its latest feedback (depth, seconds queued ahead, job times) and does not add a submit the budget or the queue cannot carry.

The subagents need not agree on one launch layout. Each warm engine holds its own slice of the booked GPUs, sized by its launch command; submits to the same pair take turns, and a launch that does not fit the free GPUs replaces the engine idle the longest. So a launch's GPU count bounds how many pairs run at once: the booked GPUs divided by the launch's slice (with a tuned depth, a pair that runs forwards holds two slices of that size, one per tier). Read that count from SGLang, never from the flags: the number of `gpus` in the launch's last feedback, or, before its first submit, `world_size` from `cb resolve --root "$ROOT" --launch '<argv>' --image "$DIGEST"` (the digest's own image, which the submit resolves in).

Keep one turn in flight per free slice: while the pool holds an engine, every booked GPU no turn is using is charged to the budget as idle (Revision 8 §2). Subagents queued on one pair leave the other slices idle, so give each free slice a turn on another pair.

A submit with a launch new to its digest boots that pair's engine beside the digest's other engines rather than restarting them (sonle5/nexus-compiler#595), so subagents can try different launches on one digest side by side.

Two submit errors mean retry later, not a failure; submit the same triple again once a running submit's JSON is back:

- `the launch needs <n> GPUs and the booking's other engines are mid-submit: submit again once they end`
- `the booking is booked again (R20) once the <n> running submit(s) end: submit again then`

A subagent's shell runs a long command in the background, and its jobs are killed when it ends, so it stays until its submit's JSON is back. The issue stays yours: a subagent sends you each turn's feedback line and you post the comment. A subagent runs `cb build` for its own commits itself and tells the others the image when it is done. Only you run `final`, after every subagent has stopped, and the best banked commit goes onto `agent/$DSH_SUPERAGENT_NAME` for the engine pull request.

## Budget and the end

When the budget is spent, submit refuses with "the GPU-hour budget is spent: X of B (R20); run compiler-bench final". Then run `final` (below). To stop before the budget is spent (no idea left, a blocker, or a person asks), run it with `--ended "<one-line reason>"`. Add `--hand-fix "<text>"` once for each step a person took during the session, and `--previous <path>` when the issue names a previous best final.json. Never submit after final.

"No idea left" includes forwards. Stop early only once one of these holds:
- forwards on the best setup have stopped gaining;
- you have priced every forward you have against the session's costs and declined each one.

The reason says how much of the budget is left. A single disturbed or failed turn doesn't end an idea: submit it again before calling it a dead end.

Run `final` detached in the pod like turn 0, writing `final.log`, never in a pipe nobody reads (sonle5/nexus-compiler#599), with any of those flags after `--root "$ROOT"`. Wait for it the same way: it is done when `pod cat "$ROOT/session/final.json"` succeeds, and failed when final.log ends in an `error:` message. The block below records its pid in the same `$ROOT/pid`, so the watcher runs the same check, and a `gone` while final is neither done nor failed is a fault outside the commit, as in turn 0, with final.log's last lines in place of the `error:` message.

Immediately before final, with nothing in between, call `orchestrator_token_spend`: the deployment writes the model proxy's token spend so far, with the time it read it, where final reads it once, at its start, for S2's tokens, so the record misses only what you spend after final starts. If the call fails, call it once more; if it fails again, run final anyway and quote the error in your final comment.

```sh
pod sh -c 'cd "$1" && shift && { setsid nohup python3 -m nexus_compiler compiler-bench final "$@" >final.log 2>&1 </dev/null & echo $! >pid; }' sh "$ROOT" \
  --root "$ROOT"
```

`final` writes `$ROOT/session/final.json`. Post on the issue: its path, the best banked triple (digest, commit, launch, candidate sha256), its score against the baseline, the GPU-hours spent (its `S2.gpu_hours`) and the tokens used (its `S2.tokens`, as of `S2.tokens_as_of`). A person opens and merges the nexus-compiler record pull request from it; you do not.

Run the engine change's own tests on its digest with `cb test --digest "$DIGEST" <path>...`, pytest's own options after `--`: it runs pytest in that setup image on CPU, books nothing, and prints `exit_code` and `log_tail`, the log's last 20 lines. The paths are relative to `/sgl-workspace/sglang`: `python/` and `rust/` there are your commit's, and `test/` is too when its `compiler_adapter/Containerfile` copies it (`COPY test test`), else the base image's. Tests that need a GPU can't run there. On the engine pull request and in your final comment, give each test's result as `cb test` printed it, name each one that did not run as not run, and never say a test passed that you did not run.

## Never

Never merge, approve or enable auto-merge on any pull request, on the fork or anywhere else; a person merges after an independent review. Open the engine pull request from `agent/$DSH_SUPERAGENT_NAME` as a draft and mark it ready only after final. Never print tokens or kubeconfig contents.
