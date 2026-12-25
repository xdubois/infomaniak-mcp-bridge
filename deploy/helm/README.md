# Infomaniak MCP Bridge

This chart runs one bridge replica with persistent SQLite by default.
It creates a Deployment, a ClusterIP Service, a ConfigMap and a 1Gi claim.
Enable `ingress.enabled` and set `ingress.tlsSecretName` for a TLS Ingress.

Set `host` to the public DNS name without a scheme or path. Register
`https://<host>/auth/infomaniak/callback` with Infomaniak. Route the entire
hostname to the Service on port 80, including the OAuth discovery routes.

Before installing, create a Secret named `<release>-secrets` in the release
namespace or set `existingSecret` to its name. Include `INFOMANIAK_CLIENT_ID`,
`INFOMANIAK_CLIENT_SECRET` and `BRIDGE_ENCRYPTION_KEY`. Keep the same encryption
key across upgrades and replicas.

```sh
helm repo add ik https://xdubois.github.io/infomaniak-mcp-bridge/
helm install bridge ik/infomaniak-mcp-bridge --namespace infomaniak-mcp-bridge --set host=mcp.example.com
```

SQLite uses the cluster's default StorageClass unless you set
`persistence.storageClassName`. Helm keeps the PVC on uninstall.
Supply `persistence.existingClaim` to reuse it. For multiple replicas, set
`store: redis` and add `REDIS_URL` to the Secret for a dedicated Redis database
with `GETDEL` support. A live Helm upgrade preserves the current store when
`store` is unset. Set `store: redis` explicitly for GitOps upgrades from 0.1.0.
Changing stores does not migrate data.

Use `helm show values` on the chart for service, ingress and resource options.
For upgrades from the original Kubernetes manifests, use the release name
`bridge` and review the migration guide in `deploy/README.md` before installing.
