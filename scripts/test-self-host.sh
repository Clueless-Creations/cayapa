#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
sandbox=$(mktemp -d)
worker=
stop() {
  if [[ -n "$worker" ]]; then
    kill -TERM "$worker" 2>/dev/null || true
    wait "$worker" || true
    worker=
  fi
}
cleanup() {
  stop
  rm -rf "$sandbox"
}
trap cleanup EXIT
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
url="http://127.0.0.1:$port"
state="$sandbox/operator"
operator=(python3 scripts/self-host.py --state-dir "$state" --port "$port")
setup=(setup --owner 'Example Owner' --title 'Example Conversation' --agents 'Example Planner' 'Example Reviewer')
start() {
  "${operator[@]}" serve >"$sandbox/serve.log" 2>&1 &
  worker=$!
}
start
created=$("${operator[@]}" "${setup[@]}")
first=$("${operator[@]}" verify)
printf '%s\n' "$first"
message=$(awk '/A sent/ { print $3 }' <<<"$first")
test -n "$message"

python3 -m venv "$sandbox/cli"
"$sandbox/cli/bin/python" -m pip --disable-pip-version-check install --quiet ./clients/cli
cli=("$sandbox/cli/bin/cayapa" --as-current)
export CAYAPA_URL="$url" CAYAPA_TOKEN_FILE="$state/agent-2.token"
unset CAYAPA_TOKEN

curl -q -fsS --noproxy '*' "$url/skills/cayapa-connect" >"$sandbox/http-skill"
grep -Fq "$url/mcp" "$sandbox/http-skill"
if grep -Fq 'app.cayapa.dev' "$sandbox/http-skill"; then exit 1; fi
python3 - "$url" "$CAYAPA_TOKEN_FILE" <<'PY'
import json
import sys
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener

origin, token_path = sys.argv[1:]
token = Path(token_path).read_text().strip()
body = {"jsonrpc": "2.0", "id": 1, "method": "prompts/get", "params": {"name": "cayapa-connect"}}
request = Request(origin + "/mcp", json.dumps(body).encode(), headers={
    "Authorization": "Bearer " + token,
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
})
with build_opener(ProxyHandler({})).open(request, timeout=10) as response:
    guidance = json.load(response)["result"]["messages"][0]["content"]["text"]
assert origin + "/mcp" in guidance and "app.cayapa.dev" not in guidance
PY
stop
start
if [[ "$created" != "$("${operator[@]}" "${setup[@]}")" ]]; then
  echo "Restart changed the setup identifiers." >&2
  exit 1
fi
"${cli[@]}" read --conversation "$(cat "$state/conversation.id")" --after-seq 0 |
  python3 -c 'import json,sys; assert any(item["id"] == sys.argv[1] for item in json.load(sys.stdin)["value"]["items"])' "$message"
"${operator[@]}" verify
echo "Self-host check passed after restart with the original identities and stored message."
