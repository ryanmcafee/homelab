package homelab.workflows_metrics

import data.homelab.lib
import data.homelab.workflows_auth

# The workflow-controller (v4) starts its metrics listener with TLS when
# metricsConfig.secure is unset, and builds that listener only once at
# startup: a later ConfigMap change is hot-reloaded but never reaches it.
# The chart's ServiceMonitor has no tlsConfig, so Prometheus can only scrape
# plain HTTP. A ServiceMonitor without an explicit plain-HTTP pairing and a
# restart on ConfigMap change leaves the target down (TargetDown, HTTP 400).
# Sources whose values cannot be inspected are already denied by
# workflows-auth.

scraped(values) if {
	object.get(values, ["controller", "serviceMonitor", "enabled"], false) == true
}

transport_ok(values) if {
	object.get(values, ["controller", "metricsConfig", "secure"], null) == false
	object.get(values, ["controller", "metricsConfig", "scheme"], null) == "http"
}

restart_ok(values) if {
	object.get(values, ["controller", "configMap", "restartOnChange"], null) == true
}

deny contains msg if {
	some source in workflows_auth.sources
	helm := object.get(source, "helm", {})
	workflows_auth.inspectable(helm)
	values := workflows_auth.values(helm)
	scraped(values)
	not transport_ok(values)
	msg := sprintf("[workflows-metrics] %s: controller.serviceMonitor needs explicit controller.metricsConfig.secure=false and scheme=http; v4 serves TLS when secure is unset and the chart ServiceMonitor cannot carry a tlsConfig", [lib.id(input)])
}

deny contains msg if {
	some source in workflows_auth.sources
	helm := object.get(source, "helm", {})
	workflows_auth.inspectable(helm)
	values := workflows_auth.values(helm)
	scraped(values)
	not restart_ok(values)
	msg := sprintf("[workflows-metrics] %s: controller.serviceMonitor needs controller.configMap.restartOnChange=true; the metrics listener reads metricsConfig only at startup", [lib.id(input)])
}
