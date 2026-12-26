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
    const service = "infomaniak-mcp-bridge";
    assert.deepEqual(Object.keys(services), [service]);
    assert.deepEqual(Object.keys(volumes), ["bridge-data"]);
    assert.equal(volumes["bridge-data"].name, "infomaniak-mcp-bridge_bridge-data");
    assert.equal(services[service].ports[0].host_ip, "127.0.0.1");
    assert.equal(services[service].environment.SQLITE_PATH, "/data/bridge.sqlite");
  '

chart=deploy/helm
release=infomaniak-mcp-bridge
host=mcp.example.com
helm lint --strict "$chart" --set host="$host"
out=$(mktemp -d)
trap 'rm -f "$out"/*.tgz && rmdir "$out"' EXIT
helm package "$chart" --destination "$out"
if ! python3 deploy/helm-repo/render.py "$out"/*.tgz | diff -u deploy/helm-repo/index.html -; then
  echo "Check the chart README and run python3 deploy/helm-repo/render.py to refresh the values table." >&2
  exit 1
fi
sqlite=$(helm template "$release" "$chart" --set host="$host")
[[ $(helm template "$release" "$out"/*.tgz --set host="$host") == "$sqlite" ]]
[[ $(grep -Fxc '  name: "infomaniak-mcp-bridge"' <<< "$sqlite") == 2 ]]
[[ $(grep -Fc 'name: "infomaniak-mcp-bridge-secrets"' <<< "$sqlite") == 3 ]]
grep -q 'STORE: "sqlite"' <<< "$sqlite"
grep -q 'SQLITE_PATH: "/data/bridge.sqlite"' <<< "$sqlite"
grep -q 'type: Recreate' <<< "$sqlite"
grep -q 'fsGroup: 1000' <<< "$sqlite"
grep -q 'kind: PersistentVolumeClaim' <<< "$sqlite"
grep -q 'storage: "128Mi"' <<< "$sqlite"
larger=$(helm template "$release" "$chart" --set host="$host" --set persistence.size=1Gi)
grep -q 'storage: "1Gi"' <<< "$larger"
grep -q 'helm.sh/resource-policy: keep' <<< "$sqlite"
grep -q 'claimName: "infomaniak-mcp-bridge-data"' <<< "$sqlite"
[[ "$sqlite" != *REDIS_URL* ]]
custom=$(helm template example "$chart" --set host="$host" \
  --set persistence.existingClaim=saved-data --set existingSecret=credentials)
grep -q 'claimName: "saved-data"' <<< "$custom"
[[ $(grep -c 'name: "credentials"' <<< "$custom") == 3 ]]
[[ "$custom" != *"kind: PersistentVolumeClaim"* ]]

# Every release uses the same label scheme for the Service, Deployment and pods.
redis=$(helm template bridge "$chart" --set host="$host" --set store=redis,replicaCount=2 \
  --set 'enabledServices={mail,calendar,contact,kchat,kdrive}' \
  --set kchatTeamName=example --set kdriveId=12345678 \
  --set ingress.enabled=true --set ingress.tlsSecretName=bridge-tls)
[[ $(grep -Fc 'app.kubernetes.io/name: infomaniak-mcp-bridge' <<< "$redis") == 3 ]]
[[ $(grep -Fc 'app.kubernetes.io/instance: "bridge"' <<< "$redis") == 3 ]]
[[ $(grep -Fc 'app.kubernetes.io/instance: "infomaniak-mcp-bridge"' <<< "$sqlite") == 3 ]]
grep -q 'STORE: "redis"' <<< "$redis"
grep -q 'key: REDIS_URL' <<< "$redis"
[[ "$redis" != *"kind: PersistentVolumeClaim"* && "$redis" != *"claimName:"* && "$redis" != *SQLITE_PATH* ]]

expect_invalid() {
  if helm template "$release" "$chart" "$@" >/dev/null 2>&1; then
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
expect_invalid --set host="$host" --set store=invalid
expect_invalid --set host="$host" --set replicaCount=2
expect_invalid --set host="$host" --set store=sqlite,replicaCount=2
# An offline upgrade can't read the current store and must not guess.
expect_invalid --set host="$host" --is-upgrade
echo "Compose and Helm deployment checks passed."
