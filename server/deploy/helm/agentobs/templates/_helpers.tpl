{{- define "agentobs.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agentobs.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "agentobs.labels" -}}
app.kubernetes.io/name: {{ include "agentobs.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "agentobs.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "agentobs.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "agentobs.components" -}}
{{- $base := . -}}
{{- list
  (dict "name" "ingest" "role" "ingest" "cfg" .Values.ingest "port" .Values.ingest.service.port "kind" "ingest")
  (dict "name" "query" "role" "query" "cfg" .Values.query "port" .Values.query.service.port "kind" "query")
  (dict "name" "writer" "role" "writer" "cfg" .Values.writer "port" 0 "kind" "writer")
-}}
{{- end -}}

{{- define "agentobs.image" -}}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default .Chart.AppVersion) -}}
{{- end -}}
