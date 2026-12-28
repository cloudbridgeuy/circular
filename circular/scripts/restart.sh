#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$PATH"
export WRANGLER_SEND_METRICS=false CLOUDFLARE_CF_FETCH_ENABLED=false

port=${PORT:-8791}
url="http://127.0.0.1:$port/mcp"
work=$(mktemp -d)
server=""

stop() {
  [ -n "$server" ] || return 0
  kill -TERM -- "-$server" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  for _ in $(seq 50); do
    kill -0 -- "-$server" 2>/dev/null || break
    sleep 0.1
  done
  server=""
}
trap 'stop; rm -rf "$work"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

listening() {
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$port/"
}

start() {
  listening && fail "port $port is already in use; set PORT"
  set -m
  node_modules/.bin/wrangler dev --local --var LOCAL_ACCESS_BYPASS:1 --port "$port" --persist-to "$work/state" >"$work/server.log" 2>&1 &
  server=$!
  set +m
  for _ in $(seq 150); do
    listening && return 0
    kill -0 "$server" 2>/dev/null || break
    sleep 0.2
  done
  cat "$work/server.log" >&2
  fail "wrangler dev did not start"
}

call() {
  curl -sS --max-time 10 -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}" "$url"
}

expect() {
  case "$2" in
    *"$1"*) ;;
    *) fail "expected $1 in: $2" ;;
  esac
}

team='{"key":"BLD","name":"Builders"}'

npm run --silent build

start
created=$(call create_team "$team")
echo "create_team: $created"
expect "\"structuredContent\":$team" "$created"
stop
listening && fail "the server is still running after stop"

start
listed=$(call list_teams '{}')
echo "list_teams after restart: $listed"
expect "\"structuredContent\":{\"teams\":[$team]}" "$listed"
echo "PASS: the team survived a restart"
