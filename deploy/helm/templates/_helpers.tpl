{{/* The original Deployment's selector is immutable. Other releases need distinct selectors. */}}
{{- define "infomaniak-mcp-bridge.selector" -}}
{{- if eq .Release.Name "bridge" -}}
app: infomaniak-mcp-bridge
{{- else -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
{{- end -}}

{{/* Chart 0.1.0 always used Redis without recording it in the Helm values. */}}
{{- define "infomaniak-mcp-bridge.store" -}}
{{- $store := .Values.store -}}
{{- if not $store -}}
  {{- if .Release.IsUpgrade -}}
    {{- $config := lookup "v1" "ConfigMap" .Release.Namespace (printf "%s-config" .Release.Name) -}}
    {{- $store = required "Cannot determine the current store. Set store=redis or store=sqlite explicitly" (dig "data" "STORE" "" $config) -}}
  {{- else -}}
    {{- $store = "sqlite" -}}
  {{- end -}}
{{- end -}}
{{- if not (has $store (list "sqlite" "redis")) -}}
  {{- fail "store must be sqlite or redis" -}}
{{- end -}}
{{- if and (eq $store "sqlite") (ne (toString .Values.replicaCount) "1") -}}
  {{- fail "SQLite requires one replica. Set store=redis for multiple replicas" -}}
{{- end -}}
{{- $store -}}
{{- end -}}
