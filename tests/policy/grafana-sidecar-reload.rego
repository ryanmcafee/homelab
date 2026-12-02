package homelab.grafana_sidecar_reload

import data.homelab.lib
import data.homelab.workflows_auth

# Grafana 13.3.x leaks a goroutine on every POST
# /api/admin/provisioning/dashboards/reload. The chart's dashboard sidecar sends
# that POST every 30 s unless sidecar.dashboards.skipReload is true; the leaked
# stacks push Go memory past GOMEMLIMIT and the GC loop pins the CPU limit
# (CPUThrottlingHigh 2026-12-02, docs/project_notes/bugs.md). The sidecar's
# provider is type: file, so Grafana rescans the folder on its own.

sources contains source if {
	input.apiVersion == "argoproj.io/v1alpha1"
	input.kind == "Application"
	source := input.spec.source
	source.chart == "kube-prometheus-stack"
}

sources contains source if {
	input.apiVersion == "argoproj.io/v1alpha1"
	input.kind == "Application"
	some source in input.spec.sources
	source.chart == "kube-prometheus-stack"
}

# kube-prometheus-stack enables Grafana and its dashboard sidecar by default.
reloading(values) if {
	object.get(values, ["grafana", "enabled"], true) != false
	object.get(values, ["grafana", "sidecar", "dashboards", "enabled"], true) != false
	object.get(values, ["grafana", "sidecar", "dashboards", "skipReload"], null) != true
}

deny contains msg if {
	some source in sources
	helm := object.get(source, "helm", {})
	not workflows_auth.inspectable(helm)
	msg := sprintf("[grafana-sidecar-reload] %s: cannot verify grafana.sidecar.dashboards.skipReload; use exactly one inline Helm values or valuesObject representation without valueFiles, parameters or fileParameters", [lib.id(input)])
}

deny contains msg if {
	some source in sources
	helm := object.get(source, "helm", {})
	workflows_auth.inspectable(helm)
	reloading(workflows_auth.values(helm))
	msg := sprintf("[grafana-sidecar-reload] %s: the Grafana dashboard sidecar needs grafana.sidecar.dashboards.skipReload=true; Grafana 13.3 leaks a goroutine per provisioning reload POST", [lib.id(input)])
}
