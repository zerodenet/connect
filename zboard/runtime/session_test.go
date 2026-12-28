package main

import (
	"testing"
	"time"

	protocolv1 "github.com/zerodenet/connect/protocol/v1"
	"github.com/zerodenet/connect/zboard/domain"
)

func TestExpiredAccessIsRenewableButRevokedDeviceIsNot(t *testing.T) {
	now := time.Unix(1700000000, 0)
	device := domain.DeviceRecord{ID: "d", SourceID: "s", UserID: "u", PublicKey: "key"}
	state := providerState{Devices: map[string]domain.DeviceRecord{"d": device}, Sessions: map[string]sessionRecord{"sid": {
		ID: "sid", UserID: "u", DeviceID: "d", SourceID: "s", DevicePublicKey: "key",
		AccessHash: hashString("old"), AccessExpiresAt: now.Unix(),
		RenewalHash: hashString("valid"), RenewalExpiresAt: now.Add(time.Hour).Unix(),
	}}}
	req := protocolv1.RequestMessage{SourceID: "s", DeviceID: "d", DevicePublicKey: "key", Authorization: protocolv1.Authorization{Kind: "access", Credential: "old"}, Body: []byte("{}")}
	if _, _, code := authenticateSession(&state, req, now); code != "unauthorized" {
		t.Fatalf("expired access: %q", code)
	}
	req.Authorization = protocolv1.Authorization{Kind: "renewal", Credential: "valid"}
	state.Devices["d"] = device.Revoke(now)
	if _, code := newRuntime().renewAuthorization(&state, req, now); code != "authorization_revoked" {
		t.Fatalf("revoked device: %q", code)
	}
	state.Devices["d"] = device
	if _, code := newRuntime().renewAuthorization(&state, req, now); code != "" {
		t.Fatalf("renew: %q", code)
	}
	if _, code := newRuntime().renewAuthorization(&state, req, now); code != "reauthorization_required" {
		t.Fatalf("reused renewal: %q", code)
	}
}

func TestActiveDeviceRenewsBeyondOriginalLifetimeThenRequiresLoginAfterInactivity(t *testing.T) {
	now := time.Unix(1700000000, 0)
	device := domain.DeviceRecord{ID: "d", SourceID: "s", UserID: "u", PublicKey: "key"}
	state := providerState{Devices: map[string]domain.DeviceRecord{"d": device}, Sessions: map[string]sessionRecord{}}
	rt := newRuntime()
	pair, code := rt.issueSession(&state, device, false, now)
	if code != "" {
		t.Fatal(code)
	}
	req := protocolv1.RequestMessage{SourceID: "s", DeviceID: "d", DevicePublicKey: "key", Body: []byte("{}")}
	for i := 0; i < 31*24*4; i++ {
		now = now.Add(accessLifetime)
		previous := pair.(map[string]any)
		req.Authorization = protocolv1.Authorization{Kind: "renewal", Credential: previous["renewal_credential"].(string)}
		pair, code = rt.renewAuthorization(&state, req, now)
		if code != "" || len(state.Sessions) != 1 {
			t.Fatalf("renewal %d: code %q, sessions %d", i, code, len(state.Sessions))
		}
		current := pair.(map[string]any)
		if current["access_credential"] == previous["access_credential"] || current["renewal_credential"] == previous["renewal_credential"] ||
			current["renewal_expires_at"] != now.Add(renewalLifetime).Unix() {
			t.Fatalf("rotation %d did not advance both credentials and the renewal deadline", i)
		}
	}
	req.Authorization.Credential = pair.(map[string]any)["renewal_credential"].(string)
	if _, code = rt.renewAuthorization(&state, req, now.Add(renewalLifetime)); code != "reauthorization_required" {
		t.Fatalf("inactive device: %q", code)
	}
}

func TestResumeRequiresCommittedTicketAndCurrentDeviceAndRotatesOnce(t *testing.T) {
	now := time.Unix(1700000000, 0)
	device := domain.DeviceRecord{ID: "d", SourceID: "s", UserID: "u", PublicKey: "key"}
	state := providerState{Devices: map[string]domain.DeviceRecord{"d": device}, Sessions: map[string]sessionRecord{}}
	rt := newRuntime()
	pair, _ := rt.issueSession(&state, device, false, now)
	first, _ := randomSecret()
	second, _ := randomSecret()
	body := func(secret string) []byte { return []byte(`{"recovery_token":"` + secret + `"}`) }
	req := protocolv1.RequestMessage{Operation: "authorization.renew-resumable", SourceID: "s", DeviceID: "d", DevicePublicKey: "key", Authorization: protocolv1.Authorization{Kind: "renewal", Credential: pair.(map[string]any)["renewal_credential"].(string)}, Body: body(first)}
	if _, code := rt.renewAuthorization(&state, req, now); code != "" {
		t.Fatal(code)
	}
	if _, code := rt.renewAuthorization(&state, req, now); code != "reauthorization_required" {
		t.Fatal("old renewal reused", code)
	}
	req.Operation = "authorization.resume"
	req.Authorization = protocolv1.Authorization{Kind: "recovery", Credential: first}
	req.Body = body(second)
	req.SourceID = "other"
	if _, code := rt.renewAuthorization(&state, req, now); code != "unauthorized" {
		t.Fatal("source substitution", code)
	}
	req.SourceID = "s"
	state.Devices["d"] = device.Revoke(now)
	if _, code := rt.renewAuthorization(&state, req, now); code != "authorization_revoked" {
		t.Fatal("revoked", code)
	}
	state.Devices["d"] = device
	state.GlobalEpoch++
	if _, code := rt.renewAuthorization(&state, req, now); code != "authorization_revoked" {
		t.Fatal("invalid epoch", code)
	}
	state.GlobalEpoch--
	if _, code := rt.renewAuthorization(&state, req, now.Add(time.Hour)); code != "" {
		t.Fatal("resume", code)
	}
	if _, code := rt.renewAuthorization(&state, req, now.Add(time.Hour)); code != "not_found" {
		t.Fatal("reused ticket", code)
	}
	req.Authorization.Credential = second
	req.Body = body(first)
	if _, code := rt.renewAuthorization(&state, req, now.Add(26*time.Hour)); code != "not_found" {
		t.Fatal("expired ticket", code)
	}
}
