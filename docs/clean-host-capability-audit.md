# Clean-host capability audit

Connect is a plugin product. Its acceptance boundary is the public plugin API of an unchanged host;
changes made directly in ZNet Sink or ZBoard are not Connect deliverables and cannot be used as
release evidence.

The installed-package tests used Connect `d253ffade31297a65b0d646b410b8d667f144a61` and clean, detached host worktrees
on darwin-amd64. The package probes and tests ran without patches to either host.

| Host | Accepted commit | Local verification |
| --- | --- | --- |
| ZNet Sink | `7a32111f5ecb4a83fdd9e2ff92739e82f641ee4b` | SDK probe, package import, management page and signed VM |
| ZBoard | `8f573571b66f80b4af2525519b66aa4a1ba3bf99` | Package probe, provider installation and local TLS exchange |

## ZNet Sink

| Connect requirement | Public capability | Result |
| --- | --- | --- |
| Per-source requests to a configured provider | `network.configured.request` | passed |
| Persistent credentials | `secrets.persistent.read` / `secrets.persistent.write` | passed |
| Atomic credential replacement | `persistent_secret_compare_exchange` with both vault grants | passed |
| Conditional binding and sync state | `storage_compare_exchange` with both storage grants | passed |
| Recovery and identity lookup | `crypto_random`, `crypto_key_generate(existingOnly)` | passed |
| Response key lifetime | `crypto_hpke_key_generate(lifetimeMs)`, `crypto_hpke_open(releaseOnSuccess)` | passed |
| Large scheduled inputs | native `hostBase64`, updated runtime and vault limits | passed |
| Non-exported device identity and protocol crypto | `crypto.device.use` | passed |
| Stable plugin-owned subscription delivery | `subscriptions.manage` | passed |
| Plugin state and notification | plugin storage and `notifications.post` | passed |
| Scheduled action | `tasks.schedule` | passed |

The signed component never writes application configuration directly. Managed subscription identity
is host-owned and scoped by plugin, provider, and remote subscription.

## ZBoard

| Connect requirement | Public capability | Result |
| --- | --- | --- |
| Public discovery/exchange endpoints | `zboard.http.route.v1` | passed |
| Bounded password verification | `zboard.account.assertion.v1` | passed |
| Entitled subscription projection | `zboard.subscription.projection.v1` | passed |
| Read-only account message projection | `zboard.message.projection.v1` | passed |
| Account/admin UI contribution | `zboard.ui.page.v1` plus generic page actions | passed |
| Plugin configuration and private storage | `zboard.config.v1` / `zboard.storage.v1` | passed |

Routes are exact signed-manifest declarations. The host rejects conflicts while enabling a plugin,
resolves requests only to the active isolated runtime, and removes reachability when the plugin is
disabled or uninstalled. Business projections go through ZBoard application services; Connect has
no database handle or private host endpoint.

## Release decision

The signed cross-host test covers a lost reply after renewal, repeated delivery of the same
request, a large subscription, unchanged content, usage and two sources of messages. The
management test runs the signed page code in Chrome with an SDK fixture. The cross-host test
uses real host runtimes with local business fixtures. These checks do not publish a release.
See [the recorded evidence](../zboard/release-readiness.json) for commands and revisions.
