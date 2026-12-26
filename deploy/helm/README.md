# Infomaniak MCP Bridge

Run the bridge with one replica and persistent SQLite, or share an external
Redis database across multiple replicas. The chart creates a Deployment,
a ClusterIP Service and a ConfigMap. SQLite requests a 128 MiB volume by default.

## Quick start

Set `host` to the public DNS name without a scheme or path. Register
`https://<host>/auth/infomaniak/callback` with Infomaniak. Route the entire
hostname to the Service on port 80, including the OAuth discovery routes.

Before installing, create a Secret named `<release>-secrets` in the release
namespace or set `existingSecret` to its name. Include `INFOMANIAK_CLIENT_ID`,
`INFOMANIAK_CLIENT_SECRET` and `BRIDGE_ENCRYPTION_KEY`. Keep the same encryption
key across upgrades and replicas.

```sh
helm repo add xdubois https://xdubois.github.io/infomaniak-mcp-bridge/
helm install infomaniak-mcp-bridge xdubois/infomaniak-mcp-bridge \
  --namespace infomaniak-mcp-bridge --set host=mcp.example.com
```

Here `xdubois` is the local repository alias. The release name determines
the Service and Deployment names. This example expects the Secret
`infomaniak-mcp-bridge-secrets` in the `infomaniak-mcp-bridge` namespace.
See the [deployment guide](../README.md#kubernetes-with-helm) for setup.

## Values

`host` is the only required value for a default install. Use `--set` for a
single override or `-f my-values.yaml` for a file. To inspect the defaults for
the chart in your Helm repository, run `helm show values xdubois/infomaniak-mcp-bridge`.

### Deployment and storage

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `host` | string | `""` | **Required.** Public DNS name for OAuth, MCP discovery and optional Ingress, e.g. `mcp.example.com`. |
| `replicaCount` | int | `1` | Number of bridge pods. SQLite requires exactly one. |
| `existingSecret` | string | `""` | Name of the credentials Secret in the release namespace. Empty selects `<release>-secrets`. |
| `store` | string | `""` | Choose `sqlite` or `redis`. Empty selects SQLite on install and reads the current store from the ConfigMap on a live Helm upgrade. |
| `persistence.size` | string | `"128Mi"` | Storage request for a new SQLite claim. The default preserves the current request on live upgrades. |
| `persistence.storageClassName` | string | `""` | Storage class for a new claim. Empty uses the cluster default. |
| `persistence.existingClaim` | string | `""` | Mount an existing PVC instead of creating `<release>-data`. The chart then ignores size and storage class. |

SQLite uses a single writer and the `Recreate` deployment strategy. Use a
volume supporting file locks and SQLite WAL, writable by group 1000. Helm
keeps the claim on uninstall. Redis ignores all `persistence.*` settings and
requires `REDIS_URL` in the Secret for a dedicated database supporting `GETDEL`.

### Services and access

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabledServices` | list | `["mail","calendar"]` | Enable one or more of `mail`, `calendar`, `contact`, `kchat` and `kdrive`. |
| `kchatTeamName` | string | `""` | Required for `kchat`. Team subdomain shared by all users. |
| `kdriveId` | string | `""` | Required for `kdrive`. Positive numeric drive ID shared by all users, e.g. `"123456"`. |
| `allowedEmailDomains` | list | `[]` | Exact email domains allowed to sign in. Empty adds no domain restriction. |
| `trustProxy` | string | `"1"` | Trusted proxy hop count or comma-separated CIDRs for client IP detection. Use `"false"` for direct connections. |

### HTTPS and Ingress

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `ingress.enabled` | bool | `false` | Create a TLS Ingress for `host`. When disabled, route HTTPS through your own proxy. |
| `ingress.className` | string | `""` | Ingress class name, e.g. `traefik`. Empty omits the field. |
| `ingress.annotations` | object | `{}` | Annotations for the Ingress controller or certificate manager. |
| `ingress.tlsSecretName` | string | `""` | Required when Ingress is enabled. Name of the TLS Secret for `host`. |

### Image and resources

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `image.repository` | string | `"ghcr.io/xdubois/infomaniak-mcp-bridge"` | Bridge container image repository. |
| `image.tag` | string | `""` | Image tag override. Empty uses the chart's `appVersion`. |
| `image.pullPolicy` | string | `"IfNotPresent"` | Image pull policy. Also accepts `Always` or `Never`. |
| `imagePullSecrets` | list | `[]` | Registry credential references, e.g. `[{name: registry-auth}]`. |
| `resources.requests.cpu` | string | `"100m"` | CPU request for each bridge container. |
| `resources.requests.memory` | string | `"256Mi"` | Memory request for each bridge container. |
| `resources.limits.memory` | string | `"2Gi"` | Memory limit including all child server processes in the container. |
| `maxProcesses` | int | `20` | Maximum number of pooled upstream server processes per replica. |
| `processIdleTtl` | int | `600` | Seconds before an idle upstream process is stopped (10 minutes). |

### OAuth lifetimes

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `accessTokenTtl` | int | `3600` | Access token lifetime in seconds (1 hour). |
| `refreshTokenTtl` | int | `2592000` | Refresh token lifetime in seconds (30 days). |
| `clientTtl` | int | `7776000` | Client registration lifetime in seconds (90 days), renewed on token issuance. The bridge enforces a minimum of `refreshTokenTtl`. |

## Example with Redis and TLS

Add `REDIS_URL` to the credentials Secret. Save the following as
`my-values.yaml` and replace `--set host=mcp.example.com` in the install
command with `-f my-values.yaml`.

```yaml
host: mcp.example.com
store: redis
replicaCount: 2
enabledServices: [mail, calendar, contact]
ingress:
  enabled: true
  className: traefik
  tlsSecretName: infomaniak-mcp-bridge-tls
```

## Upgrades

Live Helm upgrades preserve the current store and default to the existing
SQLite claim's requested size. For GitOps or offline rendering, set `store`
explicitly and keep `persistence.size` equal to the existing SQLite request.
Chart 0.1.0 used Redis exclusively. Chart 0.2.0 requested `1Gi` for SQLite.
Kubernetes cannot shrink an existing volume. Changing stores does not migrate data.

If you used the original manifests or installed an earlier chart with the
release name `bridge`, read the [migration guide](../README.md#migrating-existing-installations)
before upgrading. The old Deployment selector cannot be changed in place.
