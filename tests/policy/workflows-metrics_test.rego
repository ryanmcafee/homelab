package homelab.workflows_metrics

app(controller) := {
	"apiVersion": "argoproj.io/v1alpha1",
	"kind": "Application",
	"metadata": {"name": "renamed-workflows"},
	"spec": {"source": {"chart": "argo-workflows", "helm": {"valuesObject": {"controller": controller}}}},
}

good := {
	"metricsConfig": {"enabled": true, "secure": false, "scheme": "http"},
	"serviceMonitor": {"enabled": true},
	"configMap": {"restartOnChange": true},
}

test_plain_http_with_restart_allowed if {
	count(deny) == 0 with input as app(good)
}

test_yaml_values_allowed if {
	obj := app(good)
	inline := {
		"apiVersion": obj.apiVersion, "kind": obj.kind, "metadata": obj.metadata,
		"spec": {"source": {"chart": "argo-workflows", "helm": {"values": yaml.marshal({"controller": good})}}},
	}
	count(deny) == 0 with input as inline
}

# The 2026-11-30 TargetDown: only enabled flags, secure and scheme unset.
test_unset_transport_denied if {
	controller := {"metricsConfig": {"enabled": true}, "serviceMonitor": {"enabled": true}, "configMap": {"restartOnChange": true}}
	count(deny) == 1 with input as app(controller)
}

test_mismatched_transport_denied if {
	every mc in [
		{"enabled": true, "secure": true, "scheme": "http"},
		{"enabled": true, "secure": true, "scheme": "https"},
		{"enabled": true, "secure": false, "scheme": "https"},
		{"enabled": true, "secure": "false", "scheme": "http"},
		{"enabled": true, "secure": false},
	] {
		count(deny) == 1 with input as app(object.union(object.remove(good, ["metricsConfig"]), {"metricsConfig": mc}))
	}
}

test_missing_restart_denied if {
	every cm in [{}, {"restartOnChange": false}, {"restartOnChange": "true"}] {
		count(deny) == 1 with input as app(object.union(object.remove(good, ["configMap"]), {"configMap": cm}))
	}
}

test_unscraped_controller_ignored if {
	count(deny) == 0 with input as app({"metricsConfig": {"enabled": true}})
	count(deny) == 0 with input as app({"serviceMonitor": {"enabled": false}})
}

test_multisource_checked if {
	obj := app({"serviceMonitor": {"enabled": true}})
	multi := object.union(obj, {"spec": {"source": null, "sources": [obj.spec.source]}})
	count(deny) == 2 with input as multi
}

test_unrelated_chart_ignored if {
	obj := object.union(app({"serviceMonitor": {"enabled": true}}), {"spec": {"source": {"chart": "other"}}})
	count(deny) == 0 with input as obj
}
