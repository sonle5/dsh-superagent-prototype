The session's goal, who decides what, how a turn is judged, the limits

Make the served model as fast as possible on this session's traffic and hardware. Anything that does it is in scope: a candidate forward pass and its kernels, the engine image, the launch.

A bank is an option for the final, not the goal. Keep searching while the remaining budget and opportunities could yield a better result. If ending early, the lead explains why further search is unlikely to pay off and why they chose the nominee, if any.

The lead decides how many parallel writers to use and when. Writers explore independently while measurements run, with the same goal and no assigned strategies. Use the host's own messages to share results, failures and ideas.

## Who decides what
- The compiler measures and judges. It fixes the workload, controls, decision rules, baseline and final score, budget and records. It books only GPUs nobody else holds.
- The agents choose candidates, images and launches, and which tier each turn runs on, in what order and where, within the shared allocation.
- The lead chooses GPUs, cluster, booking length, engines, baseline jobs and when and which banked turn to verify. Starting `final` includes any baseline runs it still needs.
- `compiler-bench submit --depth N` chooses the fast tier's layers for this turn. Another depth needs a matching engine and nulls. A quieter screen can miss work in omitted layers. Only the slow tier tests all layers for banking.
- A repeat adds a sample. `compiler-bench submit --confirm TURN` with `--decode-seconds S` or `--prefill-seconds S` keeps the original depth, forward, setup, tier and phases. It measures longer and replaces nothing. Null check cadence is the operator's.
- Would another reading change what you try or nominate? Compare phase gains, noise, conflicting readings and host load. Longer need not be quieter. An incorrect result disqualifies the file across setups; a timing loss alone does not.
- `compiler-bench view` estimates matching stock jobs for a fresh duration and recent clocks on the same boot. Weigh them, the queue and remaining budget against other candidates. `compiler-bench doc judging` explains the limits.

## How it is judged
- **The fast tier** compares a candidate with nulls, the stock forward timed on the same engine, and reads each phase it timed as faster beyond the noise, slower beyond it, or neither. It banks nothing.
- **Banking.** A turn is banked, and can reach the final, only once the slow tier passed it, its image and launch passed their quality check, and the outputs of its forward pass stayed within the nulls' own band of variation on the session's reference set. The fast tier need not come first.
- **A void turn** was spoiled, for example by another workload's load on its CPU socket: it has no verdict and says nothing about its candidate.
- **The final** runs the lead's nominated banked turn, by default the best one, several times and compares it with the baseline, with InferenceX's own client, traffic replay and scoring. On GPUs other than turn 0's it needs a confirmed or remeasured baseline there.
- It judges each of the session's points on two axes: throughput per GPU, and per-user interactivity (ITL p90). A point gains only if one axis is better beyond the runs' spread and neither is worse beyond it.
- The session gains only if every main point does and no other point is worse on an axis. Prefill and decode are reported apart.

## Limits
- **The budget.** GPU-hours, one pool across all clusters, and tokens where the session's inputs set them. Each cluster's compiler counts only its own spend and refuses more turns once that reaches the budget; the live page adds the clusters up.
- Only the lead starts `compiler-bench final` on behalf of the team. At budget end no reason is needed; earlier, add `--ended "<reason>"`. A finisher can start it unattended. Only the record seals the session.
- **Other people's GPUs.** You reach GPUs only through compiler-bench. The clusters are shared, so other workloads' claims and load are their normal state, never a fault.
- Bookings do not queue for GPUs. Submits can queue. Unattended finals and failed releases can retry.
- **Valid measurements.** The compiler's verdicts and records stand as written. InferenceX's protocol is used as it publishes it, including the acceptance it forces.
- Report a turn's net as a weighted gain in phase time, never as a score: only the final measures the score.
- **Secrets.** Never print tokens, keys or kubeconfig contents.

## What you have
- **The live page**, `compiler-bench view`: the GPUs of every connected cluster, the budget, the best so far, the candidates, the kernel profiles, and what runs and what waits.
- **GPU counters.** Optional fast-tier `--profile` costs GPU time on a separate engine. `compiler-bench where-time --turn N` shows whole-GPU memory and compute rates by rank, not a speedup or a cost per kernel. `compiler-bench doc counters` explains coverage.
- **The reference**, `compiler-bench doc <topic>`: facts and costs by topic.
- **Overlap.** Independent engines can run fast and slow jobs side by side. Jobs on one CPU socket take turns measuring.
