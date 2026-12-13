#!/usr/bin/env bash
set -euo pipefail

runtime=${1:?Specify docker or worker}
scratch=$(mktemp -d)
container=
worker=
cleanup() {
  if [[ -n "$container" ]]; then docker stop "$container" >/dev/null; fi
  if [[ -n "$worker" ]]; then kill -- "-$worker" 2>/dev/null || true; fi
  if [[ -f "$scratch/vars" ]]; then unlink "$scratch/vars"; fi
}
trap cleanup EXIT
export MASTER_ENCRYPTION_KEY=$(openssl rand -hex 32)
export SESSION_SECRET=$(openssl rand -hex 32)
export BOOTSTRAP_TOKEN=$(openssl rand -hex 32)

if [[ "$runtime" == docker ]]; then
  container=$(docker run --rm -d -p 127.0.0.1::8080 -e MASTER_ENCRYPTION_KEY -e SESSION_SECRET -e BOOTSTRAP_TOKEN -e ENABLE_FLYCTL=false "${2:?Specify the image}")
  base=http://$(docker port "$container" 8080/tcp)
elif [[ "$runtime" == worker ]]; then
  export WRANGLER_SEND_METRICS=false
  umask 077
  printf 'MASTER_ENCRYPTION_KEY=%s\nSESSION_SECRET=%s\nBOOTSTRAP_TOKEN=%s\n' "$MASTER_ENCRYPTION_KEY" "$SESSION_SECRET" "$BOOTSTRAP_TOKEN" >"$scratch/vars"
  pnpm exec wrangler d1 migrations apply fly-monitor --local --persist-to "$scratch/d1"
  port=$(node -e 'const server=require("net").createServer().listen(0,"127.0.0.1",()=>{process.stdout.write(String(server.address().port));server.close()})')
  setsid pnpm exec wrangler dev --local --ip 127.0.0.1 --port "$port" --persist-to "$scratch/d1" --env-file "$scratch/vars" --test-scheduled >"$scratch/worker.log" 2>&1 &
  worker=$!
  base=http://127.0.0.1:$port
else
  exit 2
fi

curl --silent --show-error --fail --retry 20 --retry-delay 1 --retry-all-errors "$base/healthz" | jq -e '.status == "ok"'
curl --silent --show-error --fail "$base/readyz" | jq -e '.status == "ready"'
curl --silent --show-error --fail "$base/api/v1/auth/status" | jq -e '.initialized == false'
if [[ "$runtime" == worker ]]; then
  curl --silent --show-error --fail --get --data-urlencode 'cron=*/5 * * * *' "$base/cdn-cgi/local/scheduled" >/dev/null
  pnpm exec wrangler d1 execute fly-monitor --local --persist-to "$scratch/d1" \
    --command "SELECT EXISTS(SELECT 1 FROM jobs WHERE job_type = 'retention_cleanup') AS scheduled" --json |
    jq -e '.[0].results[0].scheduled == 1'
fi
