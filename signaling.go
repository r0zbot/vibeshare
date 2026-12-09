package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxRooms     = 128
	maxViewers   = 4
	eventBuffer  = 64
	maxSignal    = 32 << 10
	hostDeadline = 30 * time.Second
)

type signalingServer struct {
	mu          sync.Mutex
	rooms       map[string]*room
	recentStops [maxRooms]string
	nextStop    int
	ice         iceConfig
}

type room struct {
	id      string
	token   string
	host    *subscriber
	viewers map[string]*subscriber
	done    chan struct{}
	ended   bool
}

type subscriber struct {
	token  string
	events chan event
	done   chan struct{}
}

func newSubscriber() *subscriber {
	return &subscriber{token: randomToken(24), events: make(chan event, eventBuffer), done: make(chan struct{})}
}

type event struct {
	Type       string          `json:"type"`
	Peer       string          `json:"peer,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	Token      string          `json:"token,omitempty"`
	ICEServers []iceServer     `json:"iceServers,omitempty"`
}

type iceConfig struct {
	stunURLs []string
	turnURLs []string
	secret   string
}

type iceServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

func (c iceConfig) servers(id string) []iceServer {
	var servers []iceServer
	if len(c.stunURLs) > 0 {
		servers = append(servers, iceServer{URLs: c.stunURLs})
	}
	if len(c.turnURLs) > 0 {
		expiry := strconv.FormatInt(time.Now().Add(24*time.Hour).Unix(), 10)
		username := expiry + ":" + id
		mac := hmac.New(sha1.New, []byte(c.secret)) // coturn's TURN REST authentication uses HMAC-SHA1.
		mac.Write([]byte(username))
		servers = append(servers, iceServer{
			URLs: c.turnURLs, Username: username, Credential: base64.StdEncoding.EncodeToString(mac.Sum(nil)),
		})
	}
	return servers
}

func randomToken(bytes int) string {
	buffer := make([]byte, bytes)
	if _, err := rand.Read(buffer); err != nil {
		panic("could not read system random data: " + err.Error())
	}
	return base64.RawURLEncoding.EncodeToString(buffer)
}

// A room ID is a public fingerprint of its private host token. A presenter can
// prove ownership of the same link even after the server loses its room map.
func roomID(token string) string {
	digest := sha256.Sum256([]byte(token))
	return base64.RawURLEncoding.EncodeToString(digest[:18])
}

func ownsRoom(id, token string) bool {
	return len(token) == 43 && sameToken(id, roomID(token))
}

func newRoom(id, token string) *room {
	return &room{
		id: id, token: token,
		viewers: make(map[string]*subscriber), done: make(chan struct{}),
	}
}

func (s *signalingServer) createRoom(w http.ResponseWriter, r *http.Request) {
	token := randomToken(32)
	current := newRoom(roomID(token), token)
	s.mu.Lock()
	if len(s.rooms) >= maxRooms {
		s.mu.Unlock()
		http.Error(w, "The server is full. Try again shortly.", http.StatusServiceUnavailable)
		return
	}
	s.rooms[current.id] = current
	s.mu.Unlock()

	time.AfterFunc(hostDeadline, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current && current.host == nil {
			s.closeRoom(current, false)
		}
	})

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{"id": current.id, "token": current.token})
}

func (s *signalingServer) hostEvents(w http.ResponseWriter, r *http.Request) {
	if !requireStreamGET(w, r) {
		return
	}
	id, token := r.PathValue("room"), bearerToken(r)
	if !ownsRoom(id, token) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	if r.Context().Err() != nil {
		s.mu.Unlock()
		return
	}
	if slices.Contains(s.recentStops[:], id) {
		s.mu.Unlock()
		http.Error(w, "The presenter ended this share.", http.StatusGone)
		return
	}
	current := s.rooms[id]
	if current == nil && len(s.rooms) >= maxRooms {
		s.mu.Unlock()
		http.Error(w, "The server is full. Try again shortly.", http.StatusServiceUnavailable)
		return
	}
	if current != nil && current.host != nil {
		s.closeRoom(current, false)
		current = nil
	}
	if current == nil {
		current = newRoom(id, token)
		s.rooms[id] = current
	}
	host := newSubscriber()
	current.host = host
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current {
			s.closeRoom(current, false)
		}
	}()
	serveEvents(w, r, current, host, event{Type: "ready", ICEServers: s.ice.servers(current.id)})
}

func (s *signalingServer) viewerEvents(w http.ResponseWriter, r *http.Request) {
	if !requireStreamGET(w, r) {
		return
	}
	s.mu.Lock()
	current := s.rooms[r.PathValue("room")]
	if current == nil || current.host == nil {
		ended := slices.Contains(s.recentStops[:], r.PathValue("room"))
		s.mu.Unlock()
		if ended {
			http.Error(w, "The presenter ended this share.", http.StatusGone)
		} else {
			http.Error(w, "This share is unavailable or the link is invalid.", http.StatusNotFound)
		}
		return
	}
	if len(current.viewers) >= maxViewers {
		s.mu.Unlock()
		http.Error(w, "This share is full. Try again when a viewer leaves.", http.StatusConflict)
		return
	}
	id, viewer := randomToken(18), newSubscriber()
	if !s.sendHost(current, event{Type: "viewer-joined", Peer: id}) {
		s.mu.Unlock()
		http.Error(w, "The presenter is reconnecting.", http.StatusServiceUnavailable)
		return
	}
	current.viewers[id] = viewer
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current && current.viewers[id] == viewer {
			s.dropViewer(current, id)
		}
	}()
	serveEvents(w, r, current, viewer, event{
		Type: "ready", Peer: id, Token: viewer.token, ICEServers: s.ice.servers(id),
	})
}

func (s *signalingServer) endRoom(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("room")
	if !ownsRoom(id, bearerToken(r)) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Reject any in-flight reconnect that reaches us after the stop request.
	if !slices.Contains(s.recentStops[:], id) {
		s.recentStops[s.nextStop] = id
		s.nextStop = (s.nextStop + 1) % len(s.recentStops)
	}
	if current := s.rooms[id]; current != nil {
		s.closeRoom(current, true)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *signalingServer) signal(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxSignal)
	var msg event
	decoder := json.NewDecoder(r.Body)
	if decoder.Decode(&msg) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || len(msg.Data) == 0 || msg.Data[0] != '{' {
		http.Error(w, "Invalid signaling message.", http.StatusBadRequest)
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	current := s.rooms[r.PathValue("room")]
	if current == nil || current.host == nil {
		http.NotFound(w, r)
		return
	}
	viewer := current.viewers[msg.Peer]
	token := bearerToken(r)
	switch {
	case sameToken(token, current.token):
		if msg.Type != "offer" && msg.Type != "candidate" {
			http.Error(w, "Invalid host message.", http.StatusBadRequest)
			return
		}
		if viewer == nil {
			http.NotFound(w, r)
			return
		}
		select {
		case viewer.events <- event{Type: msg.Type, Data: msg.Data}:
		default:
			s.dropViewer(current, msg.Peer)
			http.Error(w, "Viewer disconnected.", http.StatusGone)
			return
		}
	case viewer != nil && sameToken(token, viewer.token):
		if msg.Type != "answer" && msg.Type != "candidate" {
			http.Error(w, "Invalid viewer message.", http.StatusBadRequest)
			return
		}
		if !s.sendHost(current, event{Type: msg.Type, Peer: msg.Peer, Data: msg.Data}) {
			http.Error(w, "Host disconnected.", http.StatusGone)
			return
		}
	default:
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Room and queue mutations require s.mu. Disconnect a slow consumer rather than block the other peers.
func (s *signalingServer) closeRoom(current *room, ended bool) {
	delete(s.rooms, current.id)
	current.ended = ended
	close(current.done)
}

func (s *signalingServer) sendHost(current *room, msg event) bool {
	select {
	case current.host.events <- msg:
		return true
	default:
		s.closeRoom(current, false)
		return false
	}
}

func (s *signalingServer) dropViewer(current *room, id string) {
	close(current.viewers[id].done)
	delete(current.viewers, id)
	s.sendHost(current, event{Type: "viewer-left", Peer: id})
}

func serveEvents(w http.ResponseWriter, r *http.Request, current *room, sub *subscriber, ready event) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	controller := http.NewResponseController(w)
	flush := func(line string) bool {
		controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
		_, err := io.WriteString(w, line)
		if err == nil {
			err = controller.Flush()
		}
		controller.SetWriteDeadline(time.Time{})
		return err == nil
	}
	send := func(msg event) bool {
		data, err := json.Marshal(msg)
		return err == nil && flush(fmt.Sprintf("data: %s\n\n", data))
	}
	if !send(ready) {
		return
	}

	heartbeat := time.NewTicker(10 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-sub.done:
			return
		case <-current.done:
			if current.ended {
				send(event{Type: "ended"})
			}
			return
		case msg := <-sub.events:
			if !send(msg) {
				return
			}
		case <-heartbeat.C:
			if !flush(": heartbeat\n\n") {
				return
			}
		}
	}
}

func bearerToken(r *http.Request) string {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return ""
	}
	return token
}

func requireStreamGET(w http.ResponseWriter, r *http.Request) bool {
	if r.Method == http.MethodGet {
		return true
	}
	w.Header().Set("Allow", http.MethodGet)
	http.Error(w, "Signaling requires GET.", http.StatusMethodNotAllowed)
	return false
}

func sameToken(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
