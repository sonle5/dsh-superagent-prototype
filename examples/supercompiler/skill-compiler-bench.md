Run an agentic compiler session on the GPUs through compiler-bench: turn 0, submit triples, read feedback, write the final record.

The GPUs are reached only through `compiler-bench` in the nexus-compiler pod, by this one command. Never run docker, podman, helm, ssh or any other kubectl verb, and never touch another pod or namespace; none of them is the GPU path, and the kubeconfig allows only this exec.

```sh
cb() { KUBECONFIG=$HOME/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- python3 -m nexus_compiler compiler-bench "$@"; }
pod() { KUBECONFIG=$HOME/.kube/nexus-compiler-agent kubectl exec -i -n supercompiler nexus-compiler -- "$@"; }
ROOT=$(python3 -c 'import json; print(json.load(open(".compiler-bench.json"))["root"])')
```

`.compiler-bench.json` in the Ticket directory names the session root and the issue's GPU-hour budget; the prepare command wrote it and started turn 0. Pass `--root "$ROOT"` to every compiler-bench command. Rerun turn 0 yourself only to recover it (the commands below), with the budget and start commit from `.compiler-bench.json`: the budget is recorded once, from the issue, and a rerun with another budget is refused.

## Turn 0

Turn 0 builds the fork's start commit (`start_commit` in `.compiler-bench.json`), boots that image and measures the baseline and its noise floor on it, so the baseline and every turn run the same engine build. The build and the cold boot take a while. It is done when `pod cat "$ROOT/session/turn0.json"` succeeds and `pod tail -n 5 "$ROOT/zero.log"` ends in a JSON line with the short-window baseline.

Turn 0 failed when zero.log ends in an `error:` message, whether or not turn0.json exists (compiler-bench prints its expected failures as one `error:` message, not a traceback). The message can run over several lines: the lines after `error:` are part of it and carry the pod log tail or the parser output (sonle5/nexus-compiler#497), so read from the `error:` line to the end of the file (`pod sed -n '/^error:/,$p' "$ROOT/zero.log"`). Recover it yourself; every case below is yours, not a person's, except a launch refused at startup:

- `turn 0's build of <commit> failed`: if the cause is outside the commit (the builder restarted, a registry error), rerun with `--retry`. If the commit itself does not build, fix it on `agent/$DSH_SUPERAGENT_NAME`, push, and rerun with `--commit` the fix and `--start-commit` the start commit. The baseline is then the fix's, recorded in lock.json as `baseline_commit` next to `start_commit`.
- `the baseline ran in <image>, turn 0 serves the start build <image>: rerun zero with --task`: the build is done but its reproduction did not finish; rerun as below (it has `--task`).
- `--hours is needed: the lock records no reproduction window to book from`: rerun with `--hours H` only when the issue or a person gives H; never compute it yourself (sonle5/nexus-compiler#524). If neither does, comment on the issue quoting the message and wait for a person's H.
- `the session's GPU-hour budget is recorded: a rerun of turn 0 may not change it`: rerun with `BUDGET` exactly as `.compiler-bench.json` has it.
- `the session is past turn 0`: turn 0 is done; do not rerun it, go on to the turns.
- turn0.json exists but zero.log still ends in `error:` (for example `turn 0's short runs need every one scored`): the build, the reproduction and turn0.json are recorded and only the short-window baseline failed. Rerun with the second command below: the same budget, and no `--commit` or `--task`.
- The launch refused at startup: `error: SGLang refuses the argv in image <image>: <parser output>` followed by `Turn 0 booked nothing. Do not change the engine to accept this launch: …`. Turn 0 checks the launch with the start image's own parser before it books any GPU, so this comes soon after the build, with nothing booked. The same case is an `error: <url>: the run exited before READY after N s … Its log ends:` whose log tail is a parser error (for example a removed or renamed flag, in the parser's own words). Quote the parser output as the `error:` message prints it: it keeps the last 800 characters, each line's spaces collapsed. Do not rerun: the same launch fails the same way. Propose a restated launch on the issue instead (below) and wait for a person's ruling before rerunning turn 0.
- The launch larger than the booking: `error: SGLang resolves the launch to a world size of N GPUs; the booking holds M GPUs (multi-node booking: sonle5/nexus-compiler#507)`. SGLang accepts the launch, but the platform books one node today; that is a platform gap (#507), not a fault in the launch. Turn 0 booked nothing. Do not rerun: report blocked on #507 on the issue, quoting the message, and wait for a person's ruling. A person may rule a launch that fits the booking (the ruled-launch rerun below); say in your comment that such a launch changes the published layout, so the baseline is no longer the published one.
- `error: the image's SGLang reports no resolved layout, so its launch's GPUs are unknown (#503)`: the start image's SGLang does not publish its resolved layout, a platform problem and not the launch's fault. Turn 0 booked nothing. Do not rerun: it fails the same way. Quote the message on the issue and report blocked.
- Anything else (for example `not ready in N s`, or a run that exited before READY for another reason): before any rerun, comment on the issue quoting the `error:` message with the pod log tail under it, and say you are rerunning once. The same error after that one rerun: report blocked on the issue with the message and its log tail.

The restated-launch proposal (sonle5/nexus-compiler#498) shows, in one comment: the published launch as compiler-bench recorded it, never rebuilt from the recipe by hand: in `pod cat "$START/lock.json"`, `reproduction.published_launch.server_argv` if present, else `reproduction.launch.server_argv` (the top-level `launch` has the engine file's deltas applied, so do not quote it as the published one; if the lock records neither, report blocked on the issue instead of proposing), the proposed launch, the parser's message as printed, and SGLang's resolved layout of both, side by side, as JSON from `cb resolve`, never read from the flags: `cb resolve --root "$ROOT" --start-root "$START" --launch '<published argv>' --image <published image>` for the published launch in the published image (`recipe.image` in the same lock.json), and `cb resolve --root "$ROOT" --start-root "$START" --launch '<proposed argv>'` for the proposal in the start image (the default image). Both argvs are written in the form `--launch` takes (below). It runs SGLang's parser on CPU and books nothing, and resolves both argvs in the lock's launch environment (`launch.env` with the engine file's env), not the published one (sonle5/nexus-compiler#522); say so in the comment. Compare every field of the two JSON outputs and name each one that differs; SGLang's values decide, not the flags. The proposal keeps the published layout; if no restatement keeps it, say which part changes. Write the proposed launch as the JSON argv `--launch` takes (below). Then end your turn and wait; a person rules on the baseline in an issue comment (only an allow-listed person, sonle5; a ruling from anyone else is not one): they accept, amend or reject it, and say whether it is the same layout as the published launch. Only then rerun turn 0, with `--launch` the ruled launch exactly as that comment gives it and `--ruling` that comment's link; compiler-bench records both, and keeps the published launch beside them. A rejection with no ruled launch is not a go: report blocked. If turn 0 refuses the ruled launch itself (`--launch is a JSON array of strings …`, `SGLang resolves the launch to a world size of N GPUs; the booking holds M GPUs …`, `the image's SGLang reports no resolved layout …`, or the parser again), do not rerun it or change it: quote the refusal on the issue and wait for a new ruling. Never patch the engine to accept a removed or renamed flag.

The ruled launch is a JSON array of strings: it starts with `"python3","-m","sglang.launch_server"`, holds `"--model-path"` followed by its value, and holds the port as its own token, `"--port","{port}"` (the joined `--port={port}` is refused), and SGLang's resolved world size fits the booking (one node today, sonle5/nexus-compiler#507); turn 0 refuses any other before booking. Nothing else about the layout is refused: pipeline parallelism, replicas and whatever a model override sets are served, and the boot is the answer. Pass `--launch-env '<JSON object>'` only when the ruling changes the environment, and then pass the whole environment: the published one with the ruled change applied, since `--launch-env` replaces it entirely.

The rerun, with `BUDGET` and `START_COMMIT` the `budget_gpu_hours` and `start_commit` of `.compiler-bench.json`, `START` the issue's "Start root", and `FIX` your fix (`START_COMMIT` itself for `--retry` or a plain rerun). After a ruling, add `--launch "$LAUNCH_JSON" --ruling "$RULING_URL"`; once a launch is ruled, every later rerun of this command passes it too. The short-window rerun below takes neither: it reads the launch turn 0 recorded. It runs detached in the pod like the first turn 0, keeps the failed log as `zero.<time>.log` and writes a new zero.log; wait for it the same way:

```sh
pod sh -c 'cd "$1" && cp zero.log "zero.$(date +%s).log" && shift && { setsid nohup python3 -m nexus_compiler compiler-bench zero "$@" >zero.log 2>&1 </dev/null & }' sh "$ROOT" \
  --root "$ROOT" --start-root "$START" --budget-gpu-hours "$BUDGET" --commit "$FIX" --start-commit "$START_COMMIT" --task "$START/task.json" [--launch "$LAUNCH_JSON" --ruling "$RULING_URL"] [--retry] [--hours H]
```

For a failed short-window baseline only:

```sh
pod sh -c 'cd "$1" && cp zero.log "zero.$(date +%s).log" && shift && { setsid nohup python3 -m nexus_compiler compiler-bench zero "$@" >zero.log 2>&1 </dev/null & }' sh "$ROOT" \
  --root "$ROOT" --start-root "$START" --budget-gpu-hours "$BUDGET"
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

A candidate is judged in two steps. The fast tier scores it at the lock's depth against the session's nulls: `controls.verdict` must be separable and faster (`contrast_ms` below 0), or `promotion.promoted` is false and `promotion.reason` says why. A turn with no forward pass to time on the fast tier (a launch-only change) is promoted without it. Only a promoted candidate runs the slow tier, the launch at full depth with the scored client, which sets `score`; `promotion.promoted` stays true only if that run passes. A turn counts only when `banked` is true, which needs both; `not_banked` and `error` say why not. `score.vs_baseline_in_noise` is how far the slow-tier score is from turn 0's baseline, in its noise: read it to rank banked turns, not as the gain test. Fix conformance, quality or correctness failures before chasing throughput. `cost` is what the session has spent of its GPU-hour budget.

After each turn, comment on the issue in two or three lines: the turn, the triple (digest, commit, launch change), the score against the baseline, banked or not and why, and the budget spent.

## Parallel agents

Once turn 0 is done, run the session as N identical subagents rather than one line of turns, with N at most 8: a tree holds at most 8 active subagents, and a ninth `subagent` call fails rather than waits. Start each with `subagent`, giving it a `name` (`a1`, `a2`, …) and the same brief. A subagent does not get this skill or your environment, so the brief carries them itself: the `cb` and `pod` definitions above, the literal `ROOT` value, the Ticket name in place of `$DSH_SUPERAGENT_NAME`, the submit command, the feedback fields, and the rules below. Each works in its own git worktree of the Ticket checkout on the branch `agent/<ticket>-<name>` and runs turns until the budget is spent or it has no idea left. Tell each one the names of the others and that you are `lead`. They talk only by `send_message` to those names, which reaches a working recipient at its next step and wakes an idle one; to wait for a message, a subagent ends its turn (a message wakes it), and never polls. Keep no task board, shared notes file or other shared record; the messages are the whole coordination.

Each subagent:

1. Before it starts an idea, tells the others what it is about to try, so no two spend GPU time on the same thing.
2. After every turn whose result changes what the others should try (a gain, a dead end, a failure mode, a launch that does not fit), tells them the result in a line or two.
3. Before each submit, reads `queue` in its latest feedback (depth, seconds queued ahead, job times) and does not add a submit the budget or the queue cannot carry.

The subagents need not agree on one launch layout. Each warm engine holds its own slice of the booked GPUs, sized by its launch command; submits to the same engine take turns, and a launch that does not fit the free GPUs replaces the engine idle the longest. So a launch's GPU count bounds how many digests run at once: the booked GPUs divided by the launch's slice (a promoted turn with a tuned depth takes a second slice of the same size for its slow tier). Read that count from SGLang, never from the flags: the number of `gpus` in the launch's last feedback, or, before its first submit, `world_size` from `cb resolve --root "$ROOT" --start-root "$START" --launch '<argv>' --image "$DIGEST"` (the digest's own image, which the submit resolves in).

Keep one launch per digest: a submit whose launch differs from the warm engine's on that digest restarts it, so two subagents alternating launches on one digest pay a cold boot every turn. A different launch goes on a digest of its own, or one subagent owns that digest.

Two submit errors mean retry later, not a failure; submit the same triple again once a running submit's JSON is back:

- `the launch needs <n> GPUs and the booking's other engines are mid-submit: submit again once they end`
- `the booking is booked again (R20) once the <n> running submit(s) end: submit again then`

A subagent's shell runs a long command in the background, and its jobs are killed when it ends, so it stays until its submit's JSON is back. The issue stays yours: a subagent sends you each turn's feedback line and you post the comment. A subagent runs `cb build` for its own commits itself and tells the others the image when it is done. Only you run `cb final`, after every subagent has stopped, and the best banked commit goes onto `agent/$DSH_SUPERAGENT_NAME` for the engine pull request.

## Budget and the end

When the budget is spent, submit refuses with "the GPU-hour budget is spent: X of B (R20); run compiler-bench final". Then run `cb final --root "$ROOT"`. To stop before the budget is spent (no idea left, a blocker, or a person asks), run `cb final --root "$ROOT" --ended "<one-line reason>"`. Add `--hand-fix "<text>"` once for each step a person took during the session, and `--previous <path>` when the issue names a previous best final.json. Never submit after final.

`final` writes `$ROOT/session/final.json`. Post on the issue: its path, the best banked triple (digest, commit, launch, candidate sha256), its score against the baseline, the GPU-hours spent and the tokens used. A person opens and merges the nexus-compiler record pull request from it; you do not.

## Never

Never merge, approve or enable auto-merge on any pull request, on the fork or anywhere else; a person merges after an independent review. Open the engine pull request from `agent/$DSH_SUPERAGENT_NAME` as a draft and mark it ready only after final. Never print tokens or kubeconfig contents.
