package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	protocolv1 "github.com/zerodenet/connect/protocol/v1"
	pluginv1 "github.com/zerodenet/zboard/backend/pkg/pluginapi/v1"
)

type memoryStorageBackend struct {
	mu       sync.Mutex
	revision uint64
	values   map[string]json.RawMessage
}

type memoryStorage struct{ backend *memoryStorageBackend }

func (storage *memoryStorage) Get(_ context.Context, key string) (pluginv1.StoredValue, error) {
	storage.backend.mu.Lock()
	defer storage.backend.mu.Unlock()
	value, found := storage.backend.values[key]
	return pluginv1.StoredValue{Revision: storage.backend.revision, Found: found, Value: append(json.RawMessage(nil), value...)}, nil
}

func (storage *memoryStorage) Put(_ context.Context, key string, revision uint64, value json.RawMessage) (pluginv1.StoredValue, error) {
	storage.backend.mu.Lock()
	defer storage.backend.mu.Unlock()
	if revision != storage.backend.revision {
		return pluginv1.StoredValue{}, errors.New("revision conflict")
	}
	storage.backend.revision++
	storage.backend.values[key] = append(json.RawMessage(nil), value...)
	return pluginv1.StoredValue{Revision: storage.backend.revision, Found: true, Value: value}, nil
}

func (storage *memoryStorage) Delete(_ context.Context, key string, revision uint64) (pluginv1.StoredValue, error) {
	storage.backend.mu.Lock()
	defer storage.backend.mu.Unlock()
	if revision != storage.backend.revision {
		return pluginv1.StoredValue{}, errors.New("revision conflict")
	}
	storage.backend.revision++
	delete(storage.backend.values, key)
	return pluginv1.StoredValue{Revision: storage.backend.revision}, nil
}

func (*memoryStorage) Close() {}

type fakeHost struct {
	mu           sync.Mutex
	accountCalls int
	usageReads   int
}

const testPrincipalID = "p1.NDI.signed-for-connect"

func (*fakeHost) Close() {}

func (host *fakeHost) Call(_ context.Context, capability, operation string, payload any, out any) error {
	host.mu.Lock()
	defer host.mu.Unlock()
	var value any
	switch capability + "/" + operation {
	case pluginv1.AccountAssertionCapability + "/account.assert":
		host.accountCalls++
		request := payload.(pluginv1.AccountAssertionRequest)
		if request.Account != "user@example.com" || request.Password != "correct horse" {
			return &pluginv1.HostCallError{Code: "invalid_credentials"}
		}
		value = pluginv1.Principal{ID: testPrincipalID, Display: "User", Admin: true}
	case accountSelfReadCapability + "/account.self.get":
		request := payload.(map[string]any)
		if request["principal_id"] != testPrincipalID {
			return &pluginv1.HostCallError{Code: "forbidden"}
		}
		value = map[string]any{"email": "user@example.com"}
	case pluginv1.SubscriptionProjectionCapability + "/subscriptions.list":
		value = []pluginv1.ProjectedSubscription{{ID: "7", DisplayName: "Pro", Format: subscriptionFormat, Revision: "r1", ContentSHA256: "abc", UpdatedAt: 1}}
	case pluginv1.SubscriptionProjectionCapability + "/subscriptions.get":
		request := payload.(pluginv1.SubscriptionContentRequest)
		value = pluginv1.ProjectedSubscription{ID: request.SubscriptionID, DisplayName: "Pro", Format: request.Format, Revision: "r1", ContentSHA256: "abc", UpdatedAt: 1, Content: `{"version":1}`, NotModified: request.KnownRevision == "r1"}
	case subscriptionReadCapability + "/subscriptions.owned.get":
		request := payload.(map[string]any)
		host.usageReads++
		if request["principal_id"] != testPrincipalID || request["id"] != uint64(7) {
			return &pluginv1.HostCallError{Code: "forbidden"}
		}
		value = map[string]any{"id": 7, "flow_used": 375, "flow_total": 1000, "end_at": time.UnixMilli(1800000000000).UTC()}
	case pluginv1.MessageProjectionCapability + "/messages.list":
		value = pluginv1.MessagePage{Items: []pluginv1.ProjectedMessage{{ID: "9", Title: "Notice", Severity: "info", Revision: 3, PublishedAt: 2}}, NextCursor: "8"}
	case pluginv1.MessageProjectionCapability + "/messages.get":
		value = pluginv1.ProjectedMessage{ID: "9", Title: "Notice", Body: "Hello", Severity: "info", Revision: 3, PublishedAt: 2}
	case pluginv1.MessageProjectionCapability + "/messages.mark-read":
		request := payload.(pluginv1.MessageMarkReadRequest)
		if request.Revision != 3 {
			return &pluginv1.HostCallError{Code: "conflict"}
		}
		value = map[string]any{"message_id": request.MessageID, "read_at": int64(4)}
	default:
		return &pluginv1.HostCallError{Code: "not_found"}
	}
	raw, _ := json.Marshal(value)
	return json.Unmarshal(raw, out)
}

type testClient struct {
	devicePrivate  ed25519.PrivateKey
	deviceID       string
	sourceID       string
	providerKeyID  string
	providerPublic []byte
}

type sealedCall struct {
	request         *pluginv1.HTTPRequest
	responsePrivate []byte
	operation       string
}

func TestProviderRuntimeAuthorizationProjectionRenewalAndReplay(t *testing.T) {
	backend := &memoryStorageBackend{values: map[string]json.RawMessage{}}
	host := &fakeHost{}
	runtime := newRuntime()
	runtime.openStorage = func() (storageClient, error) { return &memoryStorage{backend: backend}, nil }
	runtime.openHost = func() (hostClient, error) { return host, nil }
	configRaw := []byte(`{"enabled":true,"provider_id":"https://panel.example","display_name":"Example"}`)
	if _, err := runtime.ApplyConfig(context.Background(), &pluginv1.ConfigRequest{ConfigJson: configRaw}); err != nil {
		t.Fatal(err)
	}

	discoveryResponse, err := runtime.HandleHTTP(context.Background(), &pluginv1.HTTPRequest{RouteId: "capabilities", Method: "GET"})
	if err != nil || discoveryResponse.Status != 200 {
		t.Fatalf("discovery: %v %#v", err, discoveryResponse)
	}
	var discovery struct {
		ProviderKey       protocolv1.ProviderKeyStatement `json:"provider_key_statement"`
		IdentityPublicKey string                          `json:"identity_public_key"`
		Operations        []string                        `json:"operations"`
	}
	if err := json.Unmarshal(discoveryResponse.Body, &discovery); err != nil {
		t.Fatal(err)
	}
	if !containsOperation(discovery.Operations, "subscriptions.usage") {
		t.Fatal("usage extension missing from declared provider operations")
	}
	identityPublic, _ := base64.RawURLEncoding.DecodeString(discovery.IdentityPublicKey)
	if err := discovery.ProviderKey.Verify(ed25519.PublicKey(identityPublic), time.Now()); err != nil {
		t.Fatal(err)
	}
	providerPublic, _ := base64.RawURLEncoding.DecodeString(discovery.ProviderKey.HPKEPublicKey)
	_, devicePrivate, _ := ed25519.GenerateKey(rand.Reader)
	client := testClient{devicePrivate: devicePrivate, deviceID: "device-1", sourceID: "source-1", providerKeyID: discovery.ProviderKey.KeyID, providerPublic: providerPublic}

	passwordCall := client.seal(t, "authorization.password", protocolv1.Authorization{Kind: "password", Credential: "correct horse"}, map[string]any{"account": "user@example.com", "device_name": "Laptop"})
	passwordRaw := callHTTP(t, runtime, passwordCall)
	password := openCall(t, client, passwordCall, passwordRaw)
	if password.Status != "ok" {
		t.Fatalf("password response: %#v", password)
	}
	var credentials struct {
		UserID  string `json:"user_id"`
		Access  string `json:"access_credential"`
		Renewal string `json:"renewal_credential"`
	}
	if err := json.Unmarshal(password.Body, &credentials); err != nil {
		t.Fatal(err)
	}
	if credentials.UserID != testPrincipalID || credentials.Access == "" || credentials.Renewal == "" {
		t.Fatal("missing credentials")
	}
	replayedRaw := callHTTP(t, runtime, passwordCall)
	if !bytes.Equal(passwordRaw, replayedRaw) || host.accountCalls != 1 {
		t.Fatal("password replay did not return the exact cached response")
	}
	accountCall := client.seal(t, "account.me", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{})
	account := openCall(t, client, accountCall, callHTTP(t, runtime, accountCall))
	if account.Status != "ok" || !bytes.Contains(account.Body, []byte(`"email":"user@example.com"`)) {
		t.Fatalf("account profile: %#v", account)
	}
	var profile struct {
		UserID string `json:"user_id"`
	}
	if err := json.Unmarshal(account.Body, &profile); err != nil || profile.UserID != credentials.UserID {
		t.Fatalf("account profile identity differs from authorization: %+v, %v", profile, err)
	}

	listCall := client.seal(t, "subscriptions.list", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{})
	listRaw := callHTTP(t, runtime, listCall)
	list := openCall(t, client, listCall, listRaw)
	if list.Status != "ok" || !bytes.Contains(list.Body, []byte(`"subscription_id"`)) && !bytes.Contains(list.Body, []byte(`"subscriptions"`)) {
		t.Fatalf("subscription list: %s", list.Body)
	}
	if !bytes.Equal(listRaw, callHTTP(t, runtime, listCall)) {
		t.Fatal("safe replay was not byte-identical")
	}
	contentCall := client.seal(t, "subscriptions.get-content", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"subscription_id": "7", "known_revision": nil})
	content := openCall(t, client, contentCall, callHTTP(t, runtime, contentCall))
	if content.Status != "ok" || !bytes.Contains(content.Body, []byte(`"subscription_id":"7"`)) || !bytes.Contains(content.Body, []byte(`"content"`)) {
		t.Fatalf("subscription content: %#v", content)
	}
	unchangedCall := client.seal(t, "subscriptions.get-content", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"subscription_id": "7", "known_revision": "r1"})
	unchanged := openCall(t, client, unchangedCall, callHTTP(t, runtime, unchangedCall))
	if unchanged.Status != "ok" || !bytes.Contains(unchanged.Body, []byte(`"not_modified":true`)) {
		t.Fatalf("unchanged subscription: %#v", unchanged)
	}
	usageCall := client.seal(t, "subscriptions.usage", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"subscription_id": "7"})
	usage := openCall(t, client, usageCall, callHTTP(t, runtime, usageCall))
	if usage.Status != "ok" || !bytes.Contains(usage.Body, []byte(`"used_bytes":375`)) || !bytes.Contains(usage.Body, []byte(`"total_bytes":1000`)) || !bytes.Contains(usage.Body, []byte(`"expire_at_unix_ms":1800000000000`)) {
		t.Fatalf("subscription usage after unchanged content: %#v", usage)
	}
	if host.usageReads != 1 {
		t.Fatalf("expected one account-scoped usage read, got %d", host.usageReads)
	}
	foreignUsageCall := client.seal(t, "subscriptions.usage", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"subscription_id": "8"})
	foreignUsage := openCall(t, client, foreignUsageCall, callHTTP(t, runtime, foreignUsageCall))
	if foreignUsage.Status != "error" || foreignUsage.Error == nil || foreignUsage.Error.Code != "not_found" {
		t.Fatalf("foreign subscription should be indistinguishable from missing: %#v", foreignUsage)
	}
	messageListCall := client.seal(t, "messages.list", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"cursor": nil, "limit": 20})
	messageList := openCall(t, client, messageListCall, callHTTP(t, runtime, messageListCall))
	if messageList.Status != "ok" || !bytes.Contains(messageList.Body, []byte(`"message_id":"9"`)) {
		t.Fatalf("message list: %#v", messageList)
	}
	messageGetCall := client.seal(t, "messages.get", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"message_id": "9"})
	messageGet := openCall(t, client, messageGetCall, callHTTP(t, runtime, messageGetCall))
	if messageGet.Status != "ok" || !bytes.Contains(messageGet.Body, []byte(`"body":"Hello"`)) {
		t.Fatalf("message get: %#v", messageGet)
	}
	markReadCall := client.seal(t, "messages.mark-read", protocolv1.Authorization{Kind: "access", Credential: credentials.Access}, map[string]any{"message_id": "9"})
	markRead := openCall(t, client, markReadCall, callHTTP(t, runtime, markReadCall))
	if markRead.Status != "ok" || !bytes.Contains(markRead.Body, []byte(`"read_at":4`)) {
		t.Fatalf("message mark read: %#v", markRead)
	}

	renewCall := client.seal(t, "authorization.renew", protocolv1.Authorization{Kind: "renewal", Credential: credentials.Renewal}, map[string]any{})
	renewRaw := callHTTP(t, runtime, renewCall)
	renew := openCall(t, client, renewCall, renewRaw)
	if renew.Status != "ok" {
		t.Fatalf("renew response: %#v", renew)
	}
	var renewed struct {
		UserID string `json:"user_id"`
		Access string `json:"access_credential"`
	}
	if err := json.Unmarshal(renew.Body, &renewed); err != nil || renewed.UserID != credentials.UserID || renewed.Access == "" {
		t.Fatalf("renewed credentials: %v %#v", err, renewed)
	}
	if !bytes.Equal(renewRaw, callHTTP(t, runtime, renewCall)) {
		t.Fatal("renewal recovery response changed")
	}

	oldRenewalCall := client.seal(t, "authorization.renew", protocolv1.Authorization{Kind: "renewal", Credential: credentials.Renewal}, map[string]any{})
	oldRenewal := openCall(t, client, oldRenewalCall, callHTTP(t, runtime, oldRenewalCall))
	if oldRenewal.Status != "error" || oldRenewal.Error == nil || oldRenewal.Error.Code != "reauthorization_required" {
		t.Fatalf("old renewal credential was accepted: %#v", oldRenewal)
	}
	page, err := runtime.HandlePageAction(context.Background(), &pluginv1.PageActionRequest{
		PageId: "authorized-devices", Surface: "account", ActorId: credentials.UserID, Action: "devices.list", PayloadJson: []byte(`{}`),
	})
	if err != nil || !bytes.Contains(page.ResultJson, []byte(`"device_id":"device-1"`)) {
		t.Fatalf("page device list: %v %s", err, page.ResultJson)
	}
	page, err = runtime.HandlePageAction(context.Background(), &pluginv1.PageActionRequest{
		PageId: "authorized-devices", Surface: "account", ActorId: credentials.UserID, Action: "devices.revoke", PayloadJson: []byte(`{"device_id":"device-1"}`),
	})
	if err != nil || !bytes.Contains(page.ResultJson, []byte(`"revoked":true`)) {
		t.Fatalf("page revoke: %v %s", err, page.ResultJson)
	}
	afterRevokeCall := client.seal(t, "subscriptions.list", protocolv1.Authorization{Kind: "access", Credential: renewed.Access}, map[string]any{})
	afterRevoke := openCall(t, client, afterRevokeCall, callHTTP(t, runtime, afterRevokeCall))
	if afterRevoke.Status != "error" || afterRevoke.Error == nil || afterRevoke.Error.Code != "authorization_revoked" {
		t.Fatalf("revoked device retained access: %#v", afterRevoke)
	}
	safeReplayCount := 0
	for key := range backend.values {
		if strings.HasPrefix(key, "replay-") {
			safeReplayCount++
		}
	}
	if safeReplayCount > maxSafeReplayRecords {
		t.Fatalf("safe replay storage exceeded its bounded window: %d", safeReplayCount)
	}
}

func containsOperation(operations []string, wanted string) bool {
	for _, operation := range operations {
		if operation == wanted {
			return true
		}
	}
	return false
}

func (client testClient) seal(t *testing.T, operation string, authorization protocolv1.Authorization, body any) sealedCall {
	t.Helper()
	responsePublic, responsePrivate, err := protocolv1.GenerateHPKEKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	bodyRaw, _ := json.Marshal(body)
	requestIDBytes := make([]byte, 16)
	if _, err := rand.Read(requestIDBytes); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	message := protocolv1.RequestMessage{
		ProtocolVersion: protocolv1.ProtocolVersion, Operation: operation,
		RequestID: base64.RawURLEncoding.EncodeToString(requestIDBytes), IssuedAt: now.Unix(), ExpiresAt: now.Add(time.Minute).Unix(),
		SourceID: client.sourceID, DeviceID: client.deviceID, ResponsePublicKey: base64.RawURLEncoding.EncodeToString(responsePublic),
		Authorization: authorization, Body: bodyRaw,
	}
	envelope, err := protocolv1.SealRequestMessage(client.providerPublic, client.providerKeyID, message, client.devicePrivate)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(envelope)
	return sealedCall{request: &pluginv1.HTTPRequest{RouteId: "exchange", Method: "POST", ContentType: "application/json", Body: raw}, responsePrivate: responsePrivate, operation: operation}
}

func callHTTP(t *testing.T, runtime *connectRuntime, call sealedCall) []byte {
	t.Helper()
	response, err := runtime.HandleHTTP(context.Background(), call.request)
	if err != nil || response.Status != 200 {
		t.Fatalf("HTTP exchange: %v %#v", err, response)
	}
	return append([]byte(nil), response.Body...)
}

func openCall(t *testing.T, client testClient, call sealedCall, raw []byte) protocolv1.ResponseMessage {
	t.Helper()
	envelope, err := protocolv1.DecodeResponseEnvelope(raw)
	if err != nil {
		t.Fatal(err)
	}
	message, err := protocolv1.OpenResponseMessage(call.responsePrivate, client.providerPublic, envelope, time.Now(), call.operation)
	if err != nil {
		t.Fatal(err)
	}
	return message
}

func TestConfigRejectsNonOriginAndUnknownFields(t *testing.T) {
	for _, raw := range [][]byte{
		[]byte(`{"enabled":true,"provider_id":"http://panel.example"}`),
		[]byte(`{"enabled":true,"provider_id":"https://panel.example/path"}`),
		[]byte(`{"enabled":true,"provider_id":"https://panel.example","extra":true}`),
	} {
		if _, _, err := normalizeConfig(raw); err == nil {
			t.Fatalf("accepted invalid config %s", raw)
		}
	}
	valid, _, err := normalizeConfig([]byte(`{"enabled":true,"provider_id":"https://panel.example"}`))
	if err != nil || !reflect.DeepEqual(valid, runtimeConfig{Enabled: true, ProviderID: "https://panel.example", DisplayName: "ZBoard"}) {
		t.Fatalf("valid config: %#v %v", valid, err)
	}
}

func TestLostPasswordReplyRecoversAcrossProviderRestartWithoutReusingPassword(t *testing.T) {
	backend := &memoryStorageBackend{values: map[string]json.RawMessage{}}
	host := &fakeHost{}
	runtime := newRuntime()
	runtime.openStorage = func() (storageClient, error) { return &memoryStorage{backend: backend}, nil }
	runtime.openHost = func() (hostClient, error) { return host, nil }
	configRaw := []byte(`{"enabled":true,"provider_id":"https://panel.example","display_name":"Example"}`)
	if _, err := runtime.ApplyConfig(context.Background(), &pluginv1.ConfigRequest{ConfigJson: configRaw}); err != nil {
		t.Fatal(err)
	}

	discoveryResponse, err := runtime.HandleHTTP(context.Background(), &pluginv1.HTTPRequest{RouteId: "capabilities", Method: "GET"})
	if err != nil || discoveryResponse.Status != 200 {
		t.Fatalf("discovery: %v %#v", err, discoveryResponse)
	}
	var discovery struct {
		ProviderKey       protocolv1.ProviderKeyStatement `json:"provider_key_statement"`
		IdentityPublicKey string                          `json:"identity_public_key"`
		Operations        []string                        `json:"operations"`
	}
	if err := json.Unmarshal(discoveryResponse.Body, &discovery); err != nil {
		t.Fatal(err)
	}
	if !containsOperation(discovery.Operations, "subscriptions.usage") {
		t.Fatal("usage extension missing from declared provider operations")
	}
	identityPublic, _ := base64.RawURLEncoding.DecodeString(discovery.IdentityPublicKey)
	if err := discovery.ProviderKey.Verify(ed25519.PublicKey(identityPublic), time.Now()); err != nil {
		t.Fatal(err)
	}
	providerPublic, _ := base64.RawURLEncoding.DecodeString(discovery.ProviderKey.HPKEPublicKey)
	_, devicePrivate, _ := ed25519.GenerateKey(rand.Reader)
	client := testClient{devicePrivate: devicePrivate, deviceID: "device-1", sourceID: "source-1", providerKeyID: discovery.ProviderKey.KeyID, providerPublic: providerPublic}

	ticket, _ := randomSecret()
	next, _ := randomSecret()
	login := client.seal(t, "authorization.password-resumable", protocolv1.Authorization{Kind: "password", Credential: "correct horse"}, map[string]any{"account": "user@example.com", "device_name": "Laptop", "recovery_token": ticket, "expected_user_id": testPrincipalID})
	_ = callHTTP(t, runtime, login)
	if bytes.Contains(backend.values[providerStateKey], []byte(ticket)) {
		t.Fatal("plaintext ticket in provider storage")
	}
	restart := newRuntime()
	restart.openStorage = runtime.openStorage
	restart.openHost = runtime.openHost
	if _, err := restart.ApplyConfig(context.Background(), &pluginv1.ConfigRequest{ConfigJson: configRaw}); err != nil {
		t.Fatal(err)
	}
	resume := func() sealedCall {
		return client.seal(t, "authorization.resume", protocolv1.Authorization{Kind: "recovery", Credential: ticket}, map[string]any{"recovery_token": next})
	}
	recovery := resume()
	raw := callHTTP(t, restart, recovery)
	if !bytes.Equal(raw, callHTTP(t, restart, recovery)) {
		t.Fatal("lost resume reply did not replay exactly")
	}
	response := openCall(t, client, recovery, raw)
	if response.Status != "ok" || host.accountCalls != 1 {
		t.Fatal("device recovery failed or repeated password authentication")
	}
	duplicate := resume()
	result := openCall(t, client, duplicate, callHTTP(t, restart, duplicate))
	if result.Error == nil || result.Error.Code != "not_found" {
		t.Fatal("one-time ticket was reusable")
	}

	changed := client
	_, changed.devicePrivate, _ = ed25519.GenerateKey(rand.Reader)
	for account, want := range map[string]string{testPrincipalID: "reauthorization_required", "wrong": "conflict"} {
		attempt := changed.seal(t, "authorization.password-resumable", protocolv1.Authorization{Kind: "password", Credential: "correct horse"}, map[string]any{"account": "user@example.com", "device_name": "Laptop", "recovery_token": ticket, "expected_user_id": account})
		reply := openCall(t, changed, attempt, callHTTP(t, restart, attempt))
		if reply.Error == nil || reply.Error.Code != want {
			t.Fatalf("unexpected device recovery decision for %s: want %s", account, want)
		}
	}
	original := client.seal(t, "authorization.resume", protocolv1.Authorization{Kind: "recovery", Credential: next}, map[string]any{"recovery_token": ticket})
	if response := openCall(t, client, original, callHTTP(t, restart, original)); response.Status != "ok" {
		t.Fatal("a conflicting login changed the registered device")
	}
}
