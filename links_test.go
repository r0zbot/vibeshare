package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNameClaimAndRelease(t *testing.T) {
	s := &signalingServer{rooms: make(map[string]*room)}
	claim := func(name string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/rooms", nil)
		r.Header.Set("X-VibeShare-Name", name)
		w := httptest.NewRecorder()
		s.createRoom(w, r)
		return w
	}
	for _, invalid := range []string{"bad/name", "name-", "-name", strings.Repeat("a", 24)} {
		if claim(invalid).Code != http.StatusBadRequest {
			t.Fatalf("accepted invalid or reserved name %q", invalid)
		}
	}
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { results <- claim("demo-1") }()
	}
	first, second := <-results, <-results
	if second.Code == http.StatusCreated {
		first, second = second, first
	}
	if first.Code != http.StatusCreated || second.Code != http.StatusConflict {
		t.Fatalf("concurrent claims returned %d and %d", first.Code, second.Code)
	}
	var created struct{ ID, Token string }
	if err := json.Unmarshal(first.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	stop := func() int {
		r := httptest.NewRequest("DELETE", "/", nil)
		r.SetPathValue("room", created.ID)
		r.Header.Set("Authorization", "Bearer "+created.Token)
		w := httptest.NewRecorder()
		s.endRoom(w, r)
		return w.Code
	}
	if stop() != http.StatusNoContent || claim("demo-1").Code != http.StatusCreated {
		t.Fatal("could not reuse a released name")
	}
	stop()
	if claim("demo-1").Code != http.StatusConflict {
		t.Fatal("previous owner's stop released the new claim")
	}
	if claim("").Code != http.StatusCreated {
		t.Fatal("generated room creation failed")
	}
	w := httptest.NewRecorder()
	s.serveMetrics(w, nil)
	body := w.Body.String()
	for _, expected := range []string{
		`url="/watch/demo-1",kind="custom",event="create"} 2`,
		`kind="generated",event="create"} 1`,
		`vibeshare_name_conflicts_total 2`,
	} {
		if !strings.Contains(body, expected) {
			t.Errorf("missing %s", expected)
		}
	}
	if strings.Contains(body, created.Token) {
		t.Fatal("host credential in scrape")
	}
}

func TestOBSNameSurvivesLastViewer(t *testing.T) {
	token := randomToken(32)
	id := roomID(token)
	ingress := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/ListIngress") {
			fmt.Fprint(w, `{"items":[{"ingress_id":"fixture"}]}`)
		}
	}))
	defer ingress.Close()
	s := &signalingServer{rooms: make(map[string]*room), obsEnabled: true, sfu: sfuConfig{origin: ingress.URL}}
	settings := func(method string, expected int) {
		r := httptest.NewRequest(method, "/", nil)
		r.SetPathValue("room", id)
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("X-VibeShare-Name", "studio")
		w := httptest.NewRecorder()
		s.obsSettings(w, r)
		if w.Code != expected {
			t.Fatalf("%s OBS returned %d", method, w.Code)
		}
	}
	settings("POST", http.StatusOK)
	current := s.viewingRoom("studio")
	if current == nil || current.sfuRoom != obsRoomName(id) {
		t.Fatal("the name must point to the owner's ingress")
	}
	current.viewers["peer"] = newSubscriber()
	s.dropViewer(current, "peer")
	if s.viewingRoom("studio") != current {
		t.Fatal("last viewer released the OBS name")
	}
	settings("DELETE", http.StatusNoContent)
	if s.viewingRoom("studio") != nil {
		t.Fatal("OBS name still reserved after stop")
	}
}
