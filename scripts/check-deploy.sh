#!/usr/bin/env bash
# Render both deployment options without a Docker daemon, cluster or real credentials.
set -euo pipefail
cd "$(dirname "$0")/.."

compose_config() {
  env -i PATH="$PATH" HOME="$HOME" PUBLIC_URL=https://mcp.example.com \
    INFOMANIAK_CLIENT_ID=test INFOMANIAK_CLIENT_SECRET=test \
    BRIDGE_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    docker compose --env-file /dev/null -f deploy/compose.yaml "$@" config --format json
}

for profile in default caddy; do
  flags=()
  if [[ $profile == caddy ]]; then flags=(--profile caddy); fi
  compose_config "${flags[@]}" | node -e '
    const assert = require("node:assert/strict");
    const {services, volumes} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    assert.equal(volumes["bridge-data"].name, "infomaniak-mcp-bridge_bridge-data");
    assert.equal(services.bridge.ports[0].host_ip, "127.0.0.1");
    assert.equal(services.bridge.environment.SQLITE_PATH, "/data/bridge.sqlite");
    assert.equal(Boolean(services.caddy), process.argv[1] === "caddy");
    if (services.caddy) {
      assert(services.caddy.command.includes(services.bridge.environment.PUBLIC_URL));
      assert(!services.caddy.environment?.BRIDGE_ENCRYPTION_KEY);
    }
  ' "$profile"
done

chart=deploy/helm
host=mcp.example.com
helm lint --strict "$chart" --set host="$host"
# Preserve the original Service selector, immutable Deployment selector and pod label.
legacy=$(helm template bridge "$chart" --set host="$host")
[[ $(grep -cE '^ +app: infomaniak-mcp-bridge$' <<< "$legacy") == 3 ]]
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
