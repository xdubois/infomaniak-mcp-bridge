# Deploy the Infomaniak MCP bridge

Run the examples from the repository root. Both deployments use the published
multi-architecture image. Use a dedicated hostname such as `mcp.example.com`.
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

Choose one way to expose the bridge.

- **Automatic HTTPS** — Point DNS at the host and allow TCP 80 and 443. Caddy
  also publishes UDP 443 for HTTP/3. Set `TRUST_PROXY=1` for Caddy as the only
  proxy. Caddy keeps certificates in the `caddy-data` volume.

  ```sh
  docker compose --env-file .env -f deploy/compose.yaml --profile caddy up -d --wait
  ```

- **Existing proxy or local testing** — The bridge binds to loopback on the
  host. Forward to `127.0.0.1:3000` and set `TRUST_PROXY` to match your proxy
  chain. For direct local testing, use `PUBLIC_URL=http://localhost:3000` and
  `TRUST_PROXY=false`.

  ```sh
  docker compose --env-file .env -f deploy/compose.yaml up -d --wait
  ```

The host port follows `PORT`. The container always listens on 3000 and keeps
SQLite at `/data/bridge.sqlite` on the `bridge-data` volume. Use one bridge
container with SQLite. For external Redis, set `STORE=redis` and `REDIS_URL`.

Set `BRIDGE_IMAGE` in `.env` to override the pinned image. For upgrades, select
the new tag, then run the same command with `--pull always` after `up`.
To run a source build locally, use a separate image name.

```sh
docker build -t infomaniak-mcp-bridge:local .
BRIDGE_IMAGE=infomaniak-mcp-bridge:local docker compose --env-file .env -f deploy/compose.yaml up -d --wait
```

## Kubernetes with Helm

Provide a dedicated Redis database with `GETDEL` support and a Kubernetes
Secret in the release namespace. The chart reads the four keys below from
the Secret. Keep credentials out of Helm values and the chart directory.

For a new installation, prepare a private `.env.helm` file in the repository
root with these entries. Replace the placeholders with unquoted values.

```dotenv
INFOMANIAK_CLIENT_ID=your-client-id
INFOMANIAK_CLIENT_SECRET=your-client-secret
BRIDGE_ENCRYPTION_KEY=your-base64-key
REDIS_URL=redis://:password@redis.example.internal:6379/0
```

```sh
chmod 600 .env.helm
kubectl create namespace infomaniak-mcp-bridge
kubectl -n infomaniak-mcp-bridge create secret generic bridge-secrets --from-env-file=.env.helm
```

Skip creation for existing resources. The default Secret name is
`<release>-secrets`. Set `existingSecret` to use another name.

With your own ingress, route the host to Service `bridge` on port 80.
The release name determines the Service and Deployment names.

```sh
helm upgrade --install bridge deploy/helm --namespace infomaniak-mcp-bridge \
  --set host=mcp.example.com --wait
```

Alternatively, supply a values file with `-f` to create an Ingress. Adapt the
example to your controller and TLS Secret. The Secret must exist or be issued
by your certificate controller.

```yaml
host: mcp.example.com
replicaCount: 2
enabledServices: [mail, calendar, contact, kchat, kdrive]
kchatTeamName: my-team
kdriveId: "123456"
allowedEmailDomains: [example.com]
ingress:
  enabled: true
  className: traefik
  tlsSecretName: bridge-tls
```

See [values.yaml](helm/values.yaml) for image, resource, proxy and token
settings. Configuration changes roll the pods automatically. After updating
the external Secret, run `kubectl -n infomaniak-mcp-bridge rollout restart deployment/bridge`.

## Check the installation

Before deploying, `bash scripts/check-deploy.sh` checks both Compose profiles
and renders the Helm chart using test settings. It needs Node, Docker Compose
and Helm, and runs without a Docker daemon or cluster.

After deployment, check the public endpoints.

```sh
curl -fsS https://mcp.example.com/healthz
curl -fsS https://mcp.example.com/.well-known/oauth-authorization-server
```

Check that health returns `{"ok":true}` and that discovery advertises your
public URL. Connect your client to `https://mcp.example.com/mcp`.

## Migrating existing installations

- **Root Compose file** — Keep your original `.env`, encryption key and project
  name. The new file defaults to `infomaniak-mcp-bridge`, so the standard
  checkout reuses `infomaniak-mcp-bridge_bridge-data`. If your old checkout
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

- **Previous Kubernetes manifests** — Keep the namespace, Redis database,
  `bridge-secrets` Secret and existing ingress. Use release name `bridge` to
  preserve the Service, Deployment, selector and `bridge-config` names. Copy
  your existing host, service list, proxy settings and other overrides into
  a values file. Check the rendered changes before transferring ownership.

  ```sh
  helm template bridge deploy/helm -n infomaniak-mcp-bridge -f my-values.yaml \
    | kubectl -n infomaniak-mcp-bridge diff -f -
  ```

  For resources previously applied by hand, use a Helm version supporting
  `--take-ownership` and add it to the first install only. Verify the three
  resources belong to this bridge and are free of other release or GitOps
  management. Helm will manage their lifecycle, including deletion on uninstall.
  The external Secret and namespace remain outside the chart.

  ```sh
  helm upgrade --install bridge deploy/helm -n infomaniak-mcp-bridge \
    -f my-values.yaml --take-ownership --wait
  ```
