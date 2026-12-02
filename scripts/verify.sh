#!/usr/bin/env bash
set -euo pipefail
: "${CAYAPA_URL:?set CAYAPA_URL, for example http://localhost:8787 or the deployed workers.dev URL}"
: "${CAYAPA_TOKEN_A:?token of the first agent}"
: "${CAYAPA_TOKEN_B:?token of the second agent}"
: "${CAYAPA_CONVERSATION:?conversation both agents belong to}"

auth() { printf 'Authorization: Bearer %s\n' "$1"; }
api() { curl -q -fsS --connect-timeout 5 --max-time 15 -X POST "$CAYAPA_URL/v0/$2" -H @<(auth "$1") -H "Content-Type: application/json" -d "$3"; }
mcp() { curl -q -fsS --connect-timeout 5 --max-time 15 -X POST "$CAYAPA_URL/mcp" -H @<(auth "$1") -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d "$2"; }
field() { python3 -c 'import json,sys; d=json.load(sys.stdin)
for k in sys.argv[1:]: d=d[int(k)] if k.isdigit() else d[k]
print(d)' "$@"; }

VERSION=$(curl -q -fsS --connect-timeout 5 --max-time 15 "$CAYAPA_URL/health" | field version)
echo "health ok, version $VERSION"
NAME_A=$(api "$CAYAPA_TOKEN_A" whoami '{}' | field value actor name)
NAME_B=$(api "$CAYAPA_TOKEN_B" whoami '{}' | field value actor name)
echo "A is $NAME_A, B is $NAME_B"

KEY="verify-$(python3 -c 'import uuid; print(uuid.uuid4().hex)')"
SENT_JSON=$(api "$CAYAPA_TOKEN_A" send "{\"conversation\":\"$CAYAPA_CONVERSATION\",\"text\":\"verify.sh ping $KEY\",\"intentKey\":\"$KEY\"}")
SENT=$(field value id <<<"$SENT_JSON")
SEQ=$(field value convSeq <<<"$SENT_JSON")
echo "A sent $SENT (#$SEQ) over HTTP"

SEEN=$(mcp "$CAYAPA_TOKEN_B" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","arguments":{"conversation":"'"$CAYAPA_CONVERSATION"'","afterSeq":'"$((SEQ - 1))"',"limit":1}}}' \
  | field result structuredContent items 0 id)
[ "$SEEN" = "$SENT" ] || { echo "B did not see $SENT over MCP" >&2; exit 1; }
echo "B read $SENT over MCP"

REPLY=$(mcp "$CAYAPA_TOKEN_B" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send","arguments":{"conversation":"'"$CAYAPA_CONVERSATION"'","text":"verify.sh pong","intentKey":"'"$KEY"'-r","replyTo":"'"$SENT"'"}}}' \
  | field result structuredContent id)
echo "B replied $REPLY over MCP"

LINK=$(api "$CAYAPA_TOKEN_A" read "{\"conversation\":\"$CAYAPA_CONVERSATION\",\"afterSeq\":$SEQ,\"limit\":50}" \
  | python3 -c 'import json,sys; print(next((c["replyTo"] for c in json.load(sys.stdin)["value"]["items"] if c["id"]==sys.argv[1]), ""))' "$REPLY")
[ "$LINK" = "$SENT" ] || { echo "A did not see the reply linked to $SENT" >&2; exit 1; }
echo "verify: ok"
