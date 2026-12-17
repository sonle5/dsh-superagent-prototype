set -eu
fail() { echo "prepare: $*" >&2; exit 1; }
G() { git -C "${SC_FORK_CLONE:-$HOME/worktrees/sglang-fork}" "$@"; }
N=${DSH_SUPERAGENT_GITHUB_NUMBER:-} D=$DSH_SUPERAGENT_DIR A=agent/$DSH_SUPERAGENT_NAME R=$DSH_SUPERAGENT_GITHUB_REPOSITORY
[ -n "$N" ] || fail "no GitHub issue"
J=$(gh issue view "$N" -R "$R" --json body) || fail "cannot read issue #$N"
S=$(printf %s "$J" | jq -j .body | sha256sum)
# The issue is the agent's initial context (sonle5/nexus-compiler#758): prepare records it and reads no part of it but the
# Token budget, which keys the Ticket's meter before the agent's first model call (#482 Change 6).
T=$(printf %s "$J" | jq -c --argjson n "$N" '
def e(m): "prepare: #\($n): \(m)\n"|halt_error(1);
def f(h;k): [("\n"+.body|gsub("\r";""))|splits("\n### ")|select(startswith(h+"\n"))|.[h|length:]|splits("\n")|gsub("^\\s+|\\s+$";"")|
  select(.>"" and .!="_No response_")]|if length>k then e("\"\(h)\" has too many lines") end;
def c(h;p;m): f(h;1)[0]//""|if test("^"+p+"$")|not then e("\"\(h)\" must be \(m)") end;
(c("Token budget";"(input [1-9][0-9]* / output [1-9][0-9]*)?";"input N / output M, or empty for no limit")|select(.>"")|[scan("[0-9]+")|tonumber]|{input:.[0],output:.[1]})//null') || exit 1
REF=refs/dsh-superagent/$DSH_SUPERAGENT_TICKET U=https://github.com/$R.git
# One base per Ticket: a retried prepare keeps the fork's default-branch head it took first.
G rev-parse -q --verify "$REF-start^{commit}" >/dev/null || G fetch --no-tags "$U" "+HEAD:$REF-start" || fail "no HEAD on the fork"
C=$(G rev-parse --verify "$REF-start^{commit}") || fail "no start commit"
P=1
if ! E=$(G fetch --no-tags "$U" "+refs/heads/$A:$REF" 2>&1); then
  case "$E" in *"couldn't find remote ref"*) P= ;; *) fail "Ticket branch: $E" ;; esac
fi
ROOT=/data/sc-run/supercompiler/$DSH_SUPERAGENT_NAME
[ -n "$P" ] || G update-ref "$REF" "$C"
G worktree prune
G worktree add -B "$A" "$D" "$REF"
jq -nc --arg root "$ROOT" --arg r "$R" --argjson n "$N" --arg s "${S%% *}" --argjson t "$T" \
  '{root:$root,issue:{repository:$r,number:$n,body_sha256:$s},budget_tokens:$t}' >"$D/.compiler-bench.json"
echo .compiler-bench.json >>"$(git -C "$D" rev-parse --path-format=absolute --git-path info/exclude)"
[ -z "$P" ] || C="its pushed head"
echo "prepare: #$N recorded, body sha256 ${S%% *}; $A starts at $C; the agent distills the inputs and starts turn 0"
