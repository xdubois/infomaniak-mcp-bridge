# Infomaniak MCP Bridge

This chart runs the bridge with shared Redis. It creates a Deployment, a
ClusterIP Service, a ConfigMap and, optionally, a TLS Ingress.

Set `host` to the public DNS name without a scheme or path. Register
`https://<host>/auth/infomaniak/callback` with Infomaniak. Route the entire
hostname to the Service on port 80, including the OAuth discovery routes.

Before installing, create a Secret named `<release>-secrets` in the release
namespace or set `existingSecret` to its name. The four required keys are
`INFOMANIAK_CLIENT_ID`, `INFOMANIAK_CLIENT_SECRET`, `BRIDGE_ENCRYPTION_KEY`
and `REDIS_URL`. Use a dedicated Redis database with `GETDEL` support.
Keep the same encryption key across upgrades and replicas.

Use `helm show values` on the chart for service, ingress and resource options.
For upgrades from the original Kubernetes manifests, use the release name
`bridge` and review the migration guide in `deploy/README.md` before installing.
