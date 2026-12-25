{{/* The original Deployment's selector is immutable. Other releases need distinct selectors. */}}
{{- define "infomaniak-mcp-bridge.selector" -}}
{{- if eq .Release.Name "bridge" -}}
app: infomaniak-mcp-bridge
{{- else -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
{{- end -}}
