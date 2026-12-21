{{- define "mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "mcp.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else if contains (include "mcp.name" .) .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "mcp.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "mcp.labels" -}}
{{ include "mcp.selectorLabels" . }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: openg2p
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{/* Keycloak issuer: explicit, else <global.keycloakBaseUrl>/realms/<realm>. */}}
{{- define "mcp.keycloakIssuer" -}}
{{- if .Values.auth.keycloak.issuer -}}
{{- tpl .Values.auth.keycloak.issuer . | trimSuffix "/" -}}
{{- else -}}
{{- printf "%s/realms/%s" (required "Set global.keycloakBaseUrl (or auth.keycloak.issuer) when auth.keycloak.enabled" .Values.global.keycloakBaseUrl | trimSuffix "/") .Values.auth.keycloak.realm -}}
{{- end -}}
{{- end -}}

{{- define "mcp.hostname" -}}
{{- tpl .Values.hostname . -}}
{{- end -}}
