# Clean-host capability audit

Connect is a plugin product. Its acceptance boundary is the public plugin API of an unchanged host;
changes made directly in ZNet Sink or ZBoard are not Connect deliverables and cannot be used as
release evidence.

The following historical host versions were tested before atomic credential replacement was required.

| Host | Frozen commit | Published identity |
| --- | --- | --- |
| ZNet Sink | `8e1972cbfe15579dee631caa607f0a2c4d1fff25` | sealed development baseline |
| ZBoard | `0bb6a355fc89fb643419cea8944c7eb1ae463431` | `v0.0.2-rc.202609201158` |

## ZNet Sink

| Connect requirement | Public capability | Result |
| --- | --- | --- |
| Per-source requests to a configured provider | `network.configured.request` | passed |
| Persistent credentials | `secrets.persistent.read` / `secrets.persistent.write` | passed |
| Atomic credential replacement | `persistent_secret_compare_exchange` with both vault grants | pending clean-host acceptance |
| Conditional binding and sync state | `storage_compare_exchange` with both storage grants | pending clean-host acceptance |
| Recovery and identity lookup | `crypto_random`, `crypto_key_generate(existingOnly)` | pending clean-host acceptance |
| Response key lifetime | `crypto_hpke_key_generate(lifetimeMs)`, `crypto_hpke_open(releaseOnSuccess)` | pending clean-host acceptance |
| Large scheduled inputs | native `hostBase64`, updated runtime and vault limits | pending clean-host acceptance |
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

The recorded baselines predate the current client method requirements. Rerun both clean-host
probes and installed-package tests, including cross-host renewal recovery, before updating
`zboard/release-readiness.json` with the new committed host revisions.
