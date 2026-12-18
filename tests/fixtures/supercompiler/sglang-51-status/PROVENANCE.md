# sonle5/sglang#51's `compiler-bench status` at four moments of its idle night, 2026-12-17 to 18 (#224)

At 15:39:23Z the lead's turn ended with no subagent running (the ticket's `idleAt`), and nothing woke it until a person's comment at 06:56Z. These four files are `compiler-bench status` as it read at four moments of that night: the fields the wake check (`examples/supercompiler/wake.sh`) reads, and a few beside them. No status was read that night, so each file is rebuilt from the session's records, which the #597 coordinator copied read-only from the session root `compiler-run-after-48-1bbdf0cfa1f3` at 14:04Z on 2026-12-18. They hold no address, holder, namespace or token.

| File | Moment | What changed |
|---|---|---|
| `1539-lead-idle.json` | 2026-12-17T15:39:23Z | The lead's turn ends. Block `block-1797507002662484213` is reserved, and the booking holds gamma/4–7. |
| `1615-block-opened.json` | 2026-12-17T16:15:49Z | The block opens (its `opened` event), and its reservation's GPUs, beta/0–3, are the session's. |
| `1943-block-ended.json` | 2026-12-17T19:43:03Z | The block is released (`released`, "the block ends") with its outcome: judged turns 8, 17, 4 and 31. |
| `0646-booking-ended.json` | 2026-12-18T06:46:14Z | The booking ends, and the final's reservation opens on beta/0–3 (`final-1797507002673934908`'s `opened` event and `after`). |

**Sources.**
- **Blocks:** `session/state.json`'s `blocks`. The block's `status` follows its events. Its `end` is the record's, less each extension recorded after the moment (18:03:10Z +2,956 s and 18:54:09Z +7,579 s). Its `outcome.judged` is the record's. The revoked block `block-1797504822364303224` has no outcome, so status lists none of it.
- **Turn 0:** recorded (`turn0`), and `turn0_steps` is `session/turn0_steps.json`, whole, every step `done`.
- **The rest:** `rest` is turn 30's row's `end_to_end.baseline.rest` (`done` at 13:24:11Z), trimmed to `status`, `gpus` and `at`. `points` is null: #51's inputs are v1, with no points.
- **The booking:** `booking` holds turn 30's row's `booking.gpus` and its `end`, the final's reservation's `after`, 06:46:14Z. It is null once that end passed.
- **The final's reservation:** `final` as sonle5/nexus-compiler#776 gives it, S6's `_final_summary` of `final-1797507002673934908` (from `session/state.json`'s `finals`), which replaced `final-1797504822375521145` at 11:30Z: `reserved` with no event, then `open` from its `opened` event, 06:46:14Z.
- **The GPUs:** ric2-rd's 16. Those the session held are `ours`: the booking's, and the block's reservation's or the final's while their window held. The records hold no read of the other GPUs; they read `free` here. The wake check reads none of them.

| Source | SHA-256 |
|---|---|
| `session/state.json` | `5677a286143342532b06088b409d53f49dfe0c88bd852f1c6b4dedf40e2f933c` |
| `session/turns.jsonl` | `18855ca1f8ae1849013e98b1a0dcda042e3ae33497278bcb8b189e36b056a532` |
| `session/turn0_steps.json` | `6adf812945984b5d3d352a2f553a1a4e931241a58732224edc3ea1b0bea8ea0c` |
| the ticket record, `ticket-1bbdf0cf.json` (`assignments[1].idleAt`) | `46f5bf48deb795e030526cc0a84047cfea64e2ef9d029beda93d19850587cf3d` |
