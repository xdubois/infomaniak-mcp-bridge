#!/usr/bin/env bash
# Render both deployment options without a Docker daemon, cluster or real credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

env -i PATH="$PATH" HOME="$HOME" PUBLIC_URL=https://mcp.example.com \
  INFOMANIAK_CLIENT_ID=test INFOMANIAK_CLIENT_SECRET=test \
  BRIDGE_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
  docker compose --env-file /dev/null -f deploy/compose.yaml --profile '*' config --format json |
  node -e '
    const assert = require("node:assert/strict");
    const {services, volumes} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    assert.deepEqual(Object.keys(services), ["bridge"]);
    assert.deepEqual(Object.keys(volumes), ["bridge-data"]);
    assert.equal(volumes["bridge-data"].name, "infomaniak-mcp-bridge_bridge-data");
    assert.equal(services.bridge.ports[0].host_ip, "127.0.0.1");
    assert.equal(services.bridge.environment.SQLITE_PATH, "/data/bridge.sqlite");
  '

chart=deploy/helm
host=mcp.example.com
helm lint --strict "$chart" --set host="$host"
out=$(mktemp -d)
trap 'rm -f "$out"/*.tgz && rmdir "$out"' EXIT
helm package "$chart" --destination "$out"
# Preserve the original Service selector, immutable Deployment selector and pod label.
legacy=$(helm template bridge "$chart" --set host="$host")
[[ $(grep -cE '^ +app: infomaniak-mcp-bridge$' <<< "$legacy") == 3 ]]
[[ $(helm template bridge "$out"/*.tgz --set host="$host") == "$legacy" ]]
helm template example "$chart" --set host="$host" --set replicaCount=2 \
  --set 'enabledServices={mail,calendar,contact,kchat,kdrive}' \
  --set kchatTeamName=example --set kdriveId=12345678 \
  --set ingress.enabled=true --set ingress.tlsSecretName=bridge-tls >/dev/null

expect_invalid() {
  if helm template bridge "$chart" "$@" >/dev/null 2>&1; then
    echo "Helm unexpectedly accepted: $*" >&2
    exit 1
  fi
}
expect_invalid
expect_invalid --set host=https://mcp.example.com
expect_invalid --set host="$host" --set 'enabledServices={unknown}'
expect_invalid --set host="$host" --set 'enabledServices={kchat}'
expect_invalid --set host="$host" --set 'enabledServices={kdrive}'
expect_invalid --set host="$host" --set ingress.enabled=true
echo "Compose and Helm deployment checks passed."
