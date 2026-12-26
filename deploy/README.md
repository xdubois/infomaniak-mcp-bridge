# Deploy the Infomaniak MCP bridge

Run Compose and local development commands from the repository root.
Both deployments use the published multi-architecture image.
Use a dedicated hostname such as `mcp.example.com`.
Register `https://mcp.example.com/auth/infomaniak/callback` in your Infomaniak
OAuth application. Forward the **entire host** so the login, discovery and MCP
routes all reach the bridge.

Keep a backup of the **encryption key** with your database backups, protected
separately. All replicas must use the same key to read enrolled tokens.

## Docker Compose

For a fresh installation, copy [the environment template](../.env.example) to
`.env`, restrict access with `chmod 600 .env`, and fill in the OAuth credentials.
Generate `BRIDGE_ENCRYPTION_KEY` once with `openssl rand -base64 32`. Set
`PUBLIC_URL=https://mcp.example.com` using your hostname, without a path.

The bridge binds to loopback on the host. Configure your HTTPS proxy on the
host to forward the entire hostname to `127.0.0.1:3000`. Set `TRUST_PROXY=1`
for a single trusted proxy, or adjust it to match your proxy chain. For direct
local testing, use `PUBLIC_URL=http://localhost:3000` and `TRUST_PROXY=false`.

```sh
docker compose --env-file .env -f deploy/compose.yaml up -d --wait
```

The Compose service is named `infomaniak-mcp-bridge`. The host port follows
`PORT`. The container listens on 3000 and keeps SQLite at `/data/bridge.sqlite`
on the `bridge-data` volume. Use one bridge container with SQLite.
For external Redis, set `STORE=redis` and `REDIS_URL`.

Set `BRIDGE_IMAGE` in `.env` to override the pinned image. For upgrades, select
the new tag, then run the same command with `--pull always` after `up`.
To run a source build locally, use a separate image name.

```sh
docker build -t infomaniak-mcp-bridge:local .
BRIDGE_IMAGE=infomaniak-mcp-bridge:local docker compose --env-file .env -f deploy/compose.yaml up -d --wait
```

### Optional HTTPS example with Caddy

If your server has no HTTPS proxy, you can run [Caddy](https://caddyserver.com/docs/quick-starts/reverse-proxy)
on the host. Point your domain at the server, open TCP ports 80 and 443,
and set `TRUST_PROXY=1` in `.env`. Add this site to the host's Caddyfile,
substitute your hostname and host port, then reload Caddy.

```caddyfile
mcp.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

Caddy handles HTTPS certificates and forwards all paths, including OAuth discovery.

## Kubernetes with Helm

The default install runs one replica with SQLite and requests 128 MiB of
persistent storage. Use a default StorageClass or [provide a claim](#sqlite-storage).
For multiple replicas, use [external Redis](#external-redis).

### Create the namespace and Secret

Skip this step if you already have both resources. For a new installation,
generate a key once with `openssl rand -base64 32`. Prepare a private
`.env.helm` file outside the chart directory with the three entries below.
Replace the placeholders with unquoted values. Keep credentials out of Helm
values and version control.

```dotenv
INFOMANIAK_CLIENT_ID=your-client-id
INFOMANIAK_CLIENT_SECRET=your-client-secret
BRIDGE_ENCRYPTION_KEY=your-base64-key
```

```sh
chmod 600 .env.helm
kubectl create namespace infomaniak-mcp-bridge
kubectl -n infomaniak-mcp-bridge create secret generic infomaniak-mcp-bridge-secrets --from-env-file=.env.helm
```

The default Secret name is `<release>-secrets`. Set `existingSecret` to use
another name, including a Secret managed by an external controller.

### Install from the Helm repository

The release name determines the Service and Deployment names. With your own
ingress, route the host to Service `infomaniak-mcp-bridge` on port 80.

```sh
helm repo add xdubois https://xdubois.github.io/infomaniak-mcp-bridge/
helm install infomaniak-mcp-bridge xdubois/infomaniak-mcp-bridge \
  --namespace infomaniak-mcp-bridge --set host=mcp.example.com --wait
```

`xdubois` is a local repository alias. If you already added the same URL
under another name, use that name before the slash.
Run `helm repo update xdubois` and `helm search repo xdubois/infomaniak-mcp-bridge --versions`
to see available versions. Add `--version 0.2.1` to pin this chart release.
To test a local checkout, replace `xdubois/infomaniak-mcp-bridge` with `deploy/helm`.

### SQLite storage

The chart creates a ReadWriteOnce claim named `<release>-data`. SQLite stores
OAuth records and encrypted API tokens. The bridge does not archive mail or files in SQLite.
Allow space for the SQLite write-ahead log and monitor free space. For a
larger deployment or a storage provider with a higher minimum, set
`persistence.size` to a larger request such as `1Gi`. Set
`persistence.storageClassName` to choose a storage class.
Use storage that supports SQLite WAL and file locking. The non-root
container needs write access as group 1000. The chart uses `Recreate` so
the old pod stops before its replacement starts. Expect brief downtime during updates.

Helm keeps the claim on uninstall. For a reinstall or a pre-existing PVC, set
`--set persistence.existingClaim=infomaniak-mcp-bridge-data` using the actual
claim name and reuse the original encryption key. Protect the namespace and
back up the data separately.

### External Redis

Add `REDIS_URL` to the Secret **before** installation. For example, add
`REDIS_URL=redis://:password@redis.example.internal:6379/0` to `.env.helm`
before creating it. Use a dedicated database with `GETDEL` support.
Add `--set store=redis` to the install command for one or more replicas.
The chart creates no PVC in this mode.

### Multiple replicas with TLS Ingress

For a Redis deployment with an Ingress, replace `--set host=mcp.example.com`
with `-f my-values.yaml`. Adapt the example to your controller and TLS Secret.
The Secret must exist or be issued by your certificate controller.

```yaml
host: mcp.example.com
store: redis
replicaCount: 2
enabledServices: [mail, calendar, contact, kchat, kdrive]
kchatTeamName: my-team
kdriveId: "123456"
allowedEmailDomains: [example.com]
ingress:
  enabled: true
  className: traefik
  tlsSecretName: infomaniak-mcp-bridge-tls
```

See the [chart values reference](helm/README.md#values) for all settings and
defaults. Configuration changes roll the pods automatically. After updating
the external Secret, run `kubectl -n infomaniak-mcp-bridge rollout restart deployment/infomaniak-mcp-bridge`.

## Check the installation

From a checkout, `bash scripts/check-deploy.sh` checks the Compose configuration
and renders the local and packaged chart using test settings. It needs Node,
Docker Compose and Helm, and runs without a Docker daemon or cluster.

After deployment, check the public endpoints.

```sh
curl -fsS https://mcp.example.com/healthz
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
```

Check that health returns `{"ok":true}` and that discovery advertises your
public URL. Connect your client to `https://mcp.example.com/mcp`.

## Migrating existing installations

- **Kubernetes deployments named `bridge`** — The original manifests and
  Helm releases named `bridge` on charts 0.1.0 and 0.2.0 use an immutable
  selector that differs from the current chart. Install a new release named
  `infomaniak-mcp-bridge` in the same namespace instead of upgrading in place.
  Back up the data and encryption key, carry over the existing host and settings,
  and set `existingSecret: bridge-secrets` to reuse the original Secret.
  For Redis, set `store: redis` and keep the same database. For SQLite, stop
  the previous writer first and set `persistence.existingClaim: bridge-data`
  to reuse the original claim. Point the existing ingress at the new Service
  on port 80 and verify the endpoints before retiring the old deployment.
- **SQLite on chart 0.2.0** — The original default was `1Gi`. A live Helm
  upgrade using the new default keeps the current claim's requested size.
  For GitOps or offline rendering, set `persistence.size` to the existing
  request before syncing. Kubernetes cannot shrink an existing volume.
- **Helm chart 0.1.0** — Keep your existing Secret, Redis database and values.
  Add `store: redis` to your values file. If `store` is omitted during a live
  Helm upgrade, the chart reads the current ConfigMap's `STORE` and stops if
  it cannot determine the backend. GitOps tools that use `helm template` can
  render every sync as a fresh install. Explicitly set `store: redis` before
  syncing to prevent a switch to SQLite.
  Switching backends does not transfer enrolled users, tokens or sessions.
  Back up the store and encryption key before any migration.
- **Compose service named `bridge`** — Run `docker compose down` with the old
  file before starting the renamed service. Keep your original `.env`,
  encryption key and project name. The default project name is
  `infomaniak-mcp-bridge`, so the standard checkout reuses the volume
  `infomaniak-mcp-bridge_bridge-data`. If your old checkout
  used another name, pass `-p <old-project>` to each Compose command. Check
  `docker compose ls` and `docker volume ls` before switching. Review
  `TRUST_PROXY`, which now follows your environment. Avoid `down -v`, which
  deletes the volumes.
- **Standalone Docker** — The previous `docker run` example used a volume named
  `bridge-data`. Stop the old container before switching. To reuse the volume,
  add an override file with the following contents and pass it as a second
  `-f` argument on every Compose command.

  ```yaml
  volumes:
    bridge-data:
      external: true
      name: bridge-data
  ```
