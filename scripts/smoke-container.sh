#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the image to test}
network=${2:?Pass the disposable database network}
: "${POSTROOM_SMOKE_DATABASE_URL:?Point at the disposable database inside that network}"
name="postroom-smoke-${RANDOM}-${RANDOM}"
directory=$(mktemp -d)
cleanup() {
  status=$?
  if ((status != 0)); then docker logs "$name" || true; fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$directory"
}
trap cleanup EXIT

docker run -d --name "$name" --network "$network" \
  -p 127.0.0.1::3010 \
  -e "DATABASE_URL=$POSTROOM_SMOKE_DATABASE_URL" \
  -e "POSTROOM_MASTER_KEY=$(openssl rand -hex 32)" \
  -e PUBLIC_URL=http://localhost:3010 \
  -e POSTROOM_BACKGROUND_TASKS=false -e SYNC_ON_START=false \
  "$image" >/dev/null
port=$(docker port "$name" 3010/tcp)
base="http://127.0.0.1:${port##*:}"

ready=false
for ((attempt = 0; attempt < 90; attempt++)); do
  if curl --silent --fail --max-time 2 "$base/api/auth/session" >"$directory/session.json"; then
    ready=true
    break
  fi
  sleep 1
done
if [[ $ready != true ]]; then
  echo 'Container did not become ready.' >&2
  exit 1
fi
curl --silent --show-error --fail --max-time 10 "$base/login" >"$directory/login.html"
test -s "$directory/login.html"
mail_status=$(curl --silent --show-error --max-time 10 -o /dev/null -w '%{http_code}' "$base/api/mail")
mcp_status=$(curl --silent --show-error --max-time 10 -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"container-smoke","version":"1"}}}' \
  "$base/mcp")
test "$mail_status" = 401
test "$mcp_status" = 401
echo 'Container passed: database startup, login page, private mail and MCP authentication.'
