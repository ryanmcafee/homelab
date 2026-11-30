<p align="center">
  <img src=".github/homelab.svg" alt="task setup → homelab is online. systems nominal." width="100%">
</p>

<h1 align="center">homelab</h1>

<div align="center">

<!-- docs-check:begin badges -->
[![Talos](https://img.shields.io/badge/Talos-v1.14.7-FF6C2C?logo=talos&logoColor=white)](https://www.talos.dev/)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-v1.37.3-326CE5?logo=kubernetes&logoColor=white)](https://kubernetes.io/)
[![ArgoCD](https://img.shields.io/badge/ArgoCD-v3.6.3-EF7B4D?logo=argo&logoColor=white)](https://argoproj.github.io/cd/)
[![Cilium](https://img.shields.io/badge/Cilium-1.20.5-F8C517?logo=cilium&logoColor=white)](https://cilium.io/)
[![Terraform](https://img.shields.io/badge/Terraform-1.17.2-7B42BC?logo=terraform&logoColor=white)](https://developer.hashicorp.com/terraform)
[![Helm](https://img.shields.io/badge/Helm-4.3.2-0F1689?logo=helm&logoColor=white)](https://helm.sh/)
<!-- docs-check:end badges -->
[![Verify](https://github.com/ryanmcafee/homelab/actions/workflows/verify.yml/badge.svg)](https://github.com/ryanmcafee/homelab/actions/workflows/verify.yml)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

</div>

<p align="center">A Kubernetes homelab built on Talos and Proxmox, managed with GitOps,<br>
and ready to explore locally with Kind.</p>

This repository brings the whole lab together: host configuration, infrastructure,
cluster services, applications, and the checks that keep them working. ArgoCD manages
cluster changes, Cilium connects the network to a UniFi gateway over BGP, and
configuration keeps personal details out of Git.

## Get started locally

Install [mise](https://mise.jdx.dev/getting-started.html), then run these commands from
your clone:

```bash
mise trust
mise install
mise exec -- task install-tools
```

Docker is required for the local Kind cluster. The local environment runs the same
charts as production, using fakes for 1Password, TrueNAS, and the UniFi gateway. It
syncs the Applications that do not require real hardware, so its count is smaller than
the production total below.

```bash
task localdev:up        # Kind → ArgoCD → 68 Applications synced from your working tree
task localdev:report    # Show health and differences from main
task localdev:down      # Delete the cluster; keep the registry caches
```

Open ArgoCD at [localhost:8080](http://localhost:8080) with the `admin` account. The
password is in `argocd-initial-admin-secret`. On macOS, run `task localdev:ui` first.
Run `task verify LEVEL=2` to execute the 26 chainsaw suites against the cluster.

To check that the toolchain can be installed from committed HEAD in a clean Linux
container, run `task toolchain:check`.

## Set up on real hardware

Production setup requires:

- A **Proxmox VE** host with SSH key authentication.
- A **1Password** vault named `homelab`; sign in with `op signin`.
- A **UniFi** gateway that supports BGP.

Copy `configuration/environments/homelab.yaml.example` to `homelab.yaml` and fill in
your settings. The resulting file is gitignored and protected by the configuration
privacy guard.

```bash
task validate -- --environment homelab  # Check prerequisites and suggested fixes
task setup -- --environment homelab     # Walk through Ansible, Terragrunt, and GitOps
```

Setup asks for confirmation at each phase. Without the production environment flag,
`task setup` defaults to the local Kind loop and does not reach `terragrunt apply`.

## How it fits together

| Layer | Responsibility | Location |
| --- | --- | --- |
| Host | Ansible prepares Proxmox networking, repositories, storage tools, fans, and log retention. | [`ansible/`](ansible/) |
| Infrastructure | Terragrunt provisions ZFS pools, TrueNAS, Talos images and nodes, cluster configuration, and UniFi FRR. | [`terragrunt/`](terragrunt/) |
| Bootstrap | `gitops-bootstrap` installs ArgoCD, its `homelab-cmp` sidecar, the SOPS age key, and the root Application. | [`gitops-bootstrap/`](terragrunt/modules/gitops-bootstrap/) |
| GitOps | The app-of-apps hierarchy runs from `gitops` through `bootstrap` to addons and applications, with per-PR previews. | [`charts/`](charts/) |
| Secrets | SOPS and ksops protect bootstrap credentials; the 1Password operator supplies the rest. | [Secrets](docs/secrets.md) |
| Configuration | A schema-driven configuration is rendered by the CMP at sync time, keeping personal details out of Git. | [`configuration/`](configuration/) |
| Networking | Cilium provides load balancer IPs and BGP; Envoy Gateway, external-dns, Tailscale, and port forwarding handle access. | [Networking](docs/networking.md) |
| Verification | Static checks, a Kind and ArgoCD test loop, and production PostSync smoke jobs cover changes. | [`tests/`](tests/) |

## What's running

The lab has 41 addons and 17 applications, with 95 ArgoCD Applications in all.
A few examples:

- **Media:** Plex, Sonarr, Radarr, Prowlarr, NZBGet, Tautulli, LazyLibrarian, and FlareSolverr.
- **Platform:** ArgoCD, Grafana, Argo Workflows, Paperclip, CloudNativePG, Mosquitto, and Renovate.

See the generated [application inventory](docs/applications.md) for chart versions,
Gateway configuration, and test coverage.

## Checks and guardrails

- Every pull request runs level 0 checks for rendering, schemas, policies, and snapshots,
  followed by the Kind loop. A PR with the `preview` label can get its own production
  namespace; see the [preview runbook](docs/runbooks/previews.md).
- Renovate automerges non-major updates only when the upstream chart diff passes the
  same gates (ADR-014).
- `task config:guard` blocks real IP addresses, hostnames, and email addresses from
  being committed.
- `task docs:check` checks the versions and counts on this page against the repository.
- CloudNativePG has a weekly restore drill. Agents access production read-only over
  Tailscale.
- etcd has its own NVMe pool after shared worker I/O caused API server failures. The
  [storage runbook](docs/runbooks/control-plane-storage.md) explains why.

## Repository layout

```text
ansible/         Proxmox host roles and playbooks
terragrunt/      Modules and homelab/localdev environments
talos/ packer/   Machine configuration and images
charts/          GitOps, bootstrap, addons, applications, and child charts
configuration/   Schema, environments, versions, and export templates
cmd/ internal/   The homelab CLI (Go)
scripts/         Bun (TypeScript) automation used by Task
localdev/        Kind values and fakes
tests/           End-to-end tests, snapshots, policies, and drills
docs/            Architecture, networking, runbooks, and decisions
```

## Documentation

- [Architecture](docs/architecture.md) and [hardware](docs/hardware.md)
- [Networking](docs/networking.md), [applications](docs/applications.md), and [secrets](docs/secrets.md)
- [Local development](docs/local-development.md) and [tooling](docs/tooling.md)
- [Runbooks](docs/runbooks/) and [architecture decisions](docs/project_notes/decisions.md)
