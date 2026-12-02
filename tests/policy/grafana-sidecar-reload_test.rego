package homelab.grafana_sidecar_reload

app(grafana) := {
	"apiVersion": "argoproj.io/v1alpha1",
	"kind": "Application",
	"metadata": {"name": "renamed-monitoring"},
	"spec": {"source": {"chart": "kube-prometheus-stack", "helm": {"valuesObject": {"grafana": grafana}}}},
}

good := {"enabled": true, "sidecar": {"dashboards": {"skipReload": true}}}

test_skip_reload_allowed if {
	count(deny) == 0 with input as app(good)
}

test_yaml_values_allowed if {
	obj := app(good)
	inline := {
		"apiVersion": obj.apiVersion, "kind": obj.kind, "metadata": obj.metadata,
		"spec": {"source": {"chart": "kube-prometheus-stack", "helm": {"values": yaml.marshal({"grafana": good})}}},
	}
	count(deny) == 0 with input as inline
}

# The 2026-12-02 CPUThrottlingHigh: the chart default, a reload POST every 30 s.
test_default_reload_denied if {
	count(deny) == 1 with input as app({"enabled": true})
	count(deny) == 1 with input as app({})
}

test_non_true_skip_reload_denied if {
	every v in [false, "true", null] {
		count(deny) == 1 with input as app({"sidecar": {"dashboards": {"skipReload": v}}})
	}
}

test_sidecar_resources_without_skip_reload_denied if {
	count(deny) == 1 with input as app({"sidecar": {"resources": {"limits": {"memory": "192Mi"}}}})
}

test_disabled_grafana_or_sidecar_ignored if {
	count(deny) == 0 with input as app({"enabled": false})
	count(deny) == 0 with input as app({"sidecar": {"dashboards": {"enabled": false}}})
}

test_uninspectable_values_denied if {
	obj := app(good)
	params := object.union(obj, {"spec": {"source": {"helm": {"parameters": [{"name": "x", "value": "y"}]}}}})
	count(deny) == 1 with input as params
}

test_multisource_checked if {
	obj := app({})
	multi := object.union(obj, {"spec": {"source": null, "sources": [obj.spec.source]}})
	count(deny) == 1 with input as multi
}

test_unrelated_chart_ignored if {
	obj := object.union(app({}), {"spec": {"source": {"chart": "other"}}})
	count(deny) == 0 with input as obj
}
