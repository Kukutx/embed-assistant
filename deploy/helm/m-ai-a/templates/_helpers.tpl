{{- define "ga.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "ga.fullname" -}}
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

{{/*
Stops the upgrade of a release installed before 1.0.45 without nameOverride: embed-assistant, before anything
changes. The chart was named embed-assistant before 1.0.45: without the value its resources would be created again under
new names, or its Deployment would need another selector, which cannot change. Helm's lookup sees the cluster on
install and upgrade only (helm template and a client-side dry run render as for a new release).
*/}}
{{- define "ga.keepInstalledName" -}}
{{- $old := "embed-assistant" -}} {{- /* alias until 1.0.48 */ -}}
{{- if and .Release.IsUpgrade (not .Values.nameOverride) -}}
{{- $full := .Values.fullnameOverride | default (ternary .Release.Name (printf "%s-%s" .Release.Name $old) (contains $old .Release.Name)) | trunc 63 | trimSuffix "-" -}}
{{- $web := lookup "apps/v1" "Deployment" .Release.Namespace $full -}}
{{- if and $web (eq (dig "spec" "selector" "matchLabels" "app.kubernetes.io/name" "" $web) $old) -}}
{{- fail (printf "release %s was installed before 1.0.45, as %s: upgrade it with --set nameOverride=%s and keep that in its values, so that its resources keep their names" .Release.Name $old $old) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "ga.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "ga.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "ga.selectorLabels" -}}
app.kubernetes.io/name: {{ include "ga.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "ga.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "ga.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "ga.secretName" -}}
{{- default (include "ga.fullname" .) .Values.existingSecret -}}
{{- end -}}

{{- define "ga.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{/* Pod spec shared by the web and worker Deployments. Call with (dict "root" $ "component" "web"|"worker"). */}}
{{- define "ga.podSpec" -}}
{{- $root := .root -}}
{{- $v := $root.Values -}}
serviceAccountName: {{ include "ga.serviceAccountName" $root }}
{{- with $v.imagePullSecrets }}
imagePullSecrets: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.priorityClassName }}
priorityClassName: {{ . }}
{{- end }}
securityContext: {{- toYaml $v.podSecurityContext | nindent 2 }}
terminationGracePeriodSeconds: {{ $v.terminationGracePeriodSeconds }}
containers:
  - name: {{ .component }}
    image: {{ include "ga.image" $root }}
    imagePullPolicy: {{ $v.image.pullPolicy }}
    securityContext: {{- toYaml $v.securityContext | nindent 6 }}
    ports:
      - name: http
        containerPort: 8787
        protocol: TCP
    env:
      - name: PORT
        value: "8787"
      - name: PUBLIC_BASE_URL
        value: {{ $v.publicBaseUrl | quote }}
      - name: RUN_WORKER
        value: {{ if eq .component "worker" }}"true"{{ else if $v.worker.separate }}"false"{{ else }}"true"{{ end }}
      {{- if $v.models }}
      - name: MODELS_CONFIG
        value: /etc/m-ai-a/models.json
      {{- end }}
      {{- range $k, $val := $v.env }}
      - name: {{ $k }}
        value: {{ $val | quote }}
      {{- end }}
    envFrom:
      - secretRef:
          name: {{ include "ga.secretName" $root }}
      {{- with $v.extraEnvFrom }}
      {{- toYaml . | nindent 6 }}
      {{- end }}
    startupProbe:
      httpGet: { path: /healthz, port: http }
      periodSeconds: 2
      failureThreshold: 60
    livenessProbe:
      httpGet: { path: /healthz, port: http }
      periodSeconds: 15
      timeoutSeconds: 3
    readinessProbe:
      httpGet: { path: /readyz, port: http }
      periodSeconds: 5
      timeoutSeconds: 3
    lifecycle:
      preStop:
        exec:
          command: ["node", "-e", "setTimeout(() => {}, {{ mul $v.preStopSleepSeconds 1000 }})"]
    resources: {{- toYaml (ternary $v.worker.resources $v.resources (and (eq .component "worker") (not (empty $v.worker.resources)))) | nindent 6 }}
    volumeMounts:
      - name: tmp
        mountPath: /tmp
      {{- if $v.models }}
      - name: models
        mountPath: /etc/m-ai-a
        readOnly: true
      {{- end }}
      {{- with $v.extraVolumeMounts }}
      {{- toYaml . | nindent 6 }}
      {{- end }}
volumes:
  - name: tmp
    emptyDir: {}
  {{- if $v.models }}
  - name: models
    configMap:
      name: {{ include "ga.fullname" $root }}-models
  {{- end }}
  {{- with $v.extraVolumes }}
  {{- toYaml . | nindent 2 }}
  {{- end }}
{{- with $v.nodeSelector }}
nodeSelector: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.affinity }}
affinity: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.tolerations }}
tolerations: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $v.topologySpreadConstraints }}
topologySpreadConstraints: {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}
