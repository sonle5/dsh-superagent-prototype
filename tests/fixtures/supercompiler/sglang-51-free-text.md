### Launch command

Start from InferenceX's SGLang 1.0 recipe for DeepSeek-V4.1-Flash on mi350x, the c64 point with tensor parallelism 2 and attention DP 2. As a command line:

python3 -m sglang.launch_server --model-path deepseek-ai/DeepSeek-V4.1-Flash-1017 --host '{host}' --port '{port}' --served-model-name deepseek-ai/DeepSeek-V4.1-Flash --trust-remote-code --tensor-parallel-size 2 --speculative-algorithm DSPARK --speculative-dspark-block-size 5 --enforce-shared-experts-fusion --fp8-gemm-backend aiter --cuda-graph-max-bs-decode 64 --enable-decoder-swa-bounded-replay --cuda-graph-backend-prefill disabled --reasoning-parser auto --tool-call-parser auto --watchdog-timeout 3600 --enable-metrics --engram-config '{"placement": "cpu"}' --tokenizer-backend fastokens --attn-dp-size 2 --enable-dp-lm-head --enable-prefill-delayer --enable-dp-attention-local-control-broadcast --tokenizer-worker-num 2 --prefill-delayer-token-usage-low-watermark 0.7 --load-balance-method total_requests --mem-fraction-static 0.85 --chunked-prefill-size 32768 --prefill-decode-interval 16 --swa-prefix-tails 4096 --max-running-requests 64

### Traffic

The Weka agentic-coding traces, revision 23f152f6 of the cc-traces-weka-062126 dataset: https://huggingface.co/datasets/semianalysisai/cc-traces-weka-062126/resolve/23f152f6f0f9399a85901b89a6458def0ef16729/traces.jsonl. Its sha256 is 29b6a19e751ff5230771519aab755f80a0f43a4ba9cf96b72d3a6a437ec99276.

### Concurrency

Measure at 64 concurrent requests, the main point.

### Hardware

MI350X.

### Cluster

Run it on ric2-rd.

### GPUs

Eight GPUs.

### GPU-hour budget

160 GPU-hours.

### Token budget

_No response_

### Engine commit

Build the fork at 099e58b9447744779be7f786ee052654c3259399, so the fork sync can't move the engine under test.

### Lock

_No response_

### Previous best triple

sonle5/sglang#48 banked turn 10's forward, and its final judged a gain (S6 passed): total 159,942 vs 142,553 tok/s/GPU (+12.2%), ITL p90 15.25 vs 17.59 ms.
- Setup image: `ghcr.io/sonle5/sglang-compiler@sha256:a30500ebe054fae6cfe16b2fed0687afe5a67afdf22c6e97ecdbcba29d1c60be` (fork `490b8e92`).
- Launch: #48's restated launch, the InferenceX `f305b0d` c64 DP point with `--attn-dp-size 2` in place of `--data-parallel-size 2 --enable-dp-attention`.
- Candidate: sha256 `bab5e2da1f7f2233001cee09484a36188bf432530cb43973273fe154552ae495`. The file is `compiler_forwards/p5_fp4_packed.py` in sonle5/sglang#50, which is open. The PR's bytes differ from the judged file only in the order of two imports inside one `try:` block.
- final.json: `/data/sc-run/supercompiler/compiler-run-after-45-809f99c4aaf6/session/final.json` on ric2-rd.
