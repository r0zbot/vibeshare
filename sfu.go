package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"time"
)

type sfuConfig struct {
	url    string
	origin string
	key    string
	secret string
}

type sfuAccess struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func readSFUConfig() (sfuConfig, error) {
	endpoint := os.Getenv("LIVEKIT_URL")
	key, secret := os.Getenv("LIVEKIT_API_KEY"), os.Getenv("LIVEKIT_API_SECRET")
	if endpoint == "" && key == "" && secret == "" {
		return sfuConfig{}, nil
	}
	wsURL, err := url.Parse(endpoint)
	if err != nil || wsURL.Host == "" || (wsURL.Scheme != "wss" && wsURL.Scheme != "ws") ||
		wsURL.User != nil || (wsURL.Path != "" && wsURL.Path != "/") || wsURL.RawQuery != "" || wsURL.Fragment != "" ||
		key == "" || len(secret) < 32 {
		return sfuConfig{}, errors.New("set LIVEKIT_URL to a WebSocket origin and provide LIVEKIT_API_KEY and LIVEKIT_API_SECRET")
	}
	httpScheme := "https"
	if wsURL.Scheme == "ws" {
		httpScheme = "http"
	}
	return sfuConfig{
		url: wsURL.Scheme + "://" + wsURL.Host, key: key, secret: secret,
		origin: httpScheme + "://" + wsURL.Host,
	}, nil
}

func (c sfuConfig) access(room, identity string, publish bool) sfuAccess {
	token := c.signToken(identity, map[string]any{
		"room": room, "roomJoin": true, "canPublish": publish,
		"canSubscribe": !publish, "canPublishData": false,
	})
	return sfuAccess{URL: c.url, Token: token}
}

func (c sfuConfig) signToken(identity string, grants map[string]any) string {
	now := time.Now()
	claims, err := json.Marshal(struct {
		Issuer  string         `json:"iss"`
		Subject string         `json:"sub"`
		Before  int64          `json:"nbf"`
		Expiry  int64          `json:"exp"`
		Video   map[string]any `json:"video"`
	}{
		Issuer: c.key, Subject: identity,
		Before: now.Add(-time.Minute).Unix(), Expiry: now.Add(5 * time.Minute).Unix(),
		Video: grants,
	})
	if err != nil {
		panic(err)
	}
	base64url := base64.RawURLEncoding
	payload := base64url.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`)) + "." + base64url.EncodeToString(claims)
	signature := hmac.New(sha256.New, []byte(c.secret))
	signature.Write([]byte(payload))
	return payload + "." + base64url.EncodeToString(signature.Sum(nil))
}

// The caller has authenticated the viewer and holds s.mu.
func (s *signalingServer) requestSFU(w http.ResponseWriter, current *room, id string, viewer *subscriber) {
	if s.sfu.url == "" {
		http.Error(w, "Media fallback is unavailable.", http.StatusNotFound)
		return
	}
	if current.sfuRoom == "" {
		current.sfuRoom = randomToken(18)
	}
	if !viewer.usingSFU {
		presenter := s.sfu.access(current.sfuRoom, "presenter", true)
		if !s.sendHost(current, event{Type: "fallback", Peer: id, SFU: &presenter}) {
			http.Error(w, "The presenter is reconnecting.", http.StatusServiceUnavailable)
			return
		}
		viewer.usingSFU = true
		s.metrics.fallbacks++
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(s.sfu.access(current.sfuRoom, id, false))
}
