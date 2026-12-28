# ZNet Sink package

Connect now uses the client's signed `.zspkg` application package v1: a ZIP with `plugin.json`,
an isolated `javascript-module-v1` component with a separate scheduled-sync module, and separate management HTML, CSS, and JavaScript files.
The packer signs the root manifest and indexes every file by SHA-256. The previous JSON/Base64
envelope is retained only by the client as a compatibility reader; Connect's build and acceptance
paths no longer produce it. `src/binding.mjs` remains the host-independent source-binding model.
The component's declarative configuration contains only the allowed HTTPS origins. The page
collects the source name and network path and holds account credentials only for the current
authorization attempt. A server-key fingerprint is never a user-editable configuration field.

The signed management page now owns the interactive business flow: configured-origin discovery,
provider identity and signed HPKE-key verification, device-key creation, password authorization,
credential renewal, projected subscription selection, managed-subscription application,
revision-aware manual refresh, and read-only message list/detail viewing. It notifies only for newly
observed unread messages. It performs work only on page load or explicit user actions; there is no
polling loop. Account passwords are held only for the encrypted authorization request and are
cleared from the input immediately afterward.

The proposed client-host contracts are generic: the network grant binds to a manifest-declared
config field, the encrypted vault is publisher/plugin namespaced, crypto methods expose algorithms
rather than Connect operations, and managed subscription identity is `(plugin, provider, remote id)`.
That identity produces a stable `managed-*` subscription and `managed-config-*` configuration, so
it cannot collide with a manually-created URL subscription or imported configuration.

After device authorization the page registers separate host tasks for content, usage and messages
at the source's selected interval (15 minutes by default, or manual mode with no tasks). Reopening the page does not reset an unchanged
task's next run. The signed component's
scheduled action uses the same governed network, vault, crypto, subscription and notification SDK
surface to renew, request content with the saved revision, update only the stable managed binding,
and refresh the message summary. If the provider advertises the optional read-only
`subscriptions.usage` operation, both manual and scheduled sync refresh aggregate used/total bytes
and expiry through the client's owner-checked `subscription_metadata_update` SDK method even when
configuration content is unchanged. When the provider confirms the already-applied revision is
unchanged, the component calls `subscription_sync_complete` to record a successful check with the
host's timestamp, without replacing configuration or quota. Failed content checks never advance
that timestamp. The package declares both methods in `requires_methods`; installing this adapter
requires a host that implements them. Newly projected unread messages can notify from the background
without the management page open; the in-app notification action navigates to the message. Guest CPU/output limits remain separate from bounded host IO, and
failed actions use durable bounded exponential retry checkpoints.

Management results remain visible in a prominent sticky notice while the page scrolls. The page
and scheduled component write outcome events to the client's public Plugin log through
`plugin.logs.write`; log fields contain action/task identifiers and result categories, not account
credentials or raw provider responses. Updating an installed plugin requires authorization for
the newly declared log permission.

The implemented interactive flow is source address -> automatic service identity binding -> account/password
authorization -> entitled subscription list -> user selection -> managed subscription binding ->
the client's existing subscription synchronization and configuration pipeline. The completed page
also provides explicit revision-aware subscription/message synchronization. It also
shows the authenticated account email through the optional `account.me` read capability.
An authorized source can reopen the subscription list and switch its managed subscription;
the previous subscription is removed after the new binding is saved, with retry on a failed removal.

## Session recovery

Update the ZBoard Connect adapter and ZNet Sink before installing this client. The host must
provide `persistent_secret_compare_exchange` and `storage_compare_exchange` with both read and
write grants for the respective stores, `crypto_random` and `crypto_key_generate` with
`existingOnly`. Missing keys require explicit confirmation to register a new device.

The signed page and scheduled component both use `src/session.mjs`. On first use they migrate
the source's old access and renewal secrets to a single encrypted record. Only a writer that
still owns the observed record can replace or invalidate it. The display cache contains no
credentials. Use the staged page for tests because staging embeds the shared module.

Before sending a renewal the client records the sealed request and temporary response-key handle
in the vault. A lost reply can be retried with the exact request within its 120-second lifetime.
With [resumable authorization](../protocol/v1/PROTOCOL.md#optional-device-bound-recovery),
the client can recover a committed login or renewal after restart using a single-use device-bound
ticket for up to 24 hours. The password is never saved. If an older provider cannot recover the
response, or if authorization has expired or been revoked, sign in again on the same source.
The subscription binding is retained.

The client requests 150-second temporary response keys and releases read handles on successful
decryption. The signed VM uses native Base64 conversions within its two-second execution budget. Each source
stores at most 20 unread identifiers in state. Message titles live in cache. Opening the management
page migrates older summaries. The host caps serialized runtime state at 192 KiB.
A conditional binding reservation expires after three minutes. A missing or conflicting managed
revision clears the applied marker so the next pull retrieves content. Manual sync confirms
content, usage and messages independently before resuming each unconfirmed task.

`scripts/prepare_znet_app.py` stages the source tree and fills the component version and entry
digest; the client's `znet-plugin pack` signs it with the local publisher seed. The same staged
structure is used by the installed-host and cross-host acceptance scripts. The package is not
published until those tests and the ZBoard release-readiness gate pass. The legacy Go packer
remains for historical envelope tests but is no longer used for Connect releases.
