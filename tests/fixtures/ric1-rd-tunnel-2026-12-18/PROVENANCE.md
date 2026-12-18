# ric1-rd's tunnel unit, 2026-12-18 07:00–07:18Z

`journal.jsonl` is part of the journal of `dsh-superagent-person-sonle5-cluster-ric1-rd.service` on the Superagent's Droplet. That morning ric1-rd's node -0 was rebuilt and came back with new SSH host keys. The #597 coordinator read the journal for #225 with:

```sh
journalctl -u dsh-superagent-person-sonle5-cluster-ric1-rd.service \
  --since '2026-12-18 07:00:00 UTC' --until '2026-12-18 07:18:00 UTC' \
  -o json --output-fields=MESSAGE,_PID,SYSLOG_IDENTIFIER,N_RESTARTS
```

That gave 2991 rows: 2357 from ssh and 634 from systemd. The ssh rows hold one "Timeout, server … not responding." line, one "connect to host" line, and 157 host key warnings. systemd's restart counter runs from 1 to 158. Every MESSAGE is a string, in the raw output too: the coordinator found no byte arrays and no carriage returns. journald 255 keeps ssh's lines as text, without the `\r` ssh ends them with.

## What is changed

- **The bastion's address:** it reads `192.0.2.10` (TEST-NET-1) wherever it appeared, 12 times in this excerpt. No other address appears.
- **The fingerprint:** it is the one the far end presented, as ssh printed it. The rebuilt node's `ssh-keyscan` read the same `SHA256:KiERivyeMJOAseyE4ftNMlnzmcetU+mpZDrVGNDtVEA` that day.
- **The rows kept:** four windows, the rows the spec's replay moments read, 103 rows in all:
  - 07:00:22–07:01:36: ServerAlive ends the tunnel, the next ssh run spends 68 s connecting to the rebuilt node, and the first host key warning appears;
  - 07:08:45–07:08:50: the run current at the 07:08:49Z renew, which recorded `tunnel-down`;
  - 07:12:48–07:15:15: the node's reboot, a run that spends 136 s connecting and ends "Connection timed out", and the next warning;
  - 07:17:55–07:18:00: the last run of the window, after restart 158.
- **The fields kept:** each row keeps `__REALTIME_TIMESTAMP`, `SYSLOG_IDENTIFIER`, `_PID`, `N_RESTARTS` (on systemd's restart rows) and `MESSAGE`. The cursor, boot and sequence fields are dropped.

The full extract stays in the coordinator's notes (`s51-records/droplet/ric1-rd-tunnel-journal.jsonl`).
