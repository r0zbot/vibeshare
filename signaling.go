package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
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
	recentStops [maxRooms]stoppedRoom
	nextStop    int
	iceServers  []iceServer
	sfu         sfuConfig
	obsEnabled  bool
	obsMu       sync.Mutex
	metrics     usageMetrics
}

type stoppedRoom struct {
	id        string
	presenter string
}

type room struct {
	id         string
	name       string
	token      string
	presenter  string
	host       *subscriber
	viewers    map[string]*subscriber
	done       chan struct{}
	closeEvent string
	sfuRoom    string
	obs        bool
}

type subscriber struct {
	token    string
	events   chan event
	done     chan struct{}
	usingSFU bool
}

func newSubscriber() *subscriber {
	return &subscriber{token: randomToken(24), events: make(chan event, eventBuffer), done: make(chan struct{})}
}

type event struct {
	Type       string          `json:"type"`
	Owner      string          `json:"owner,omitempty"`
	Peer       string          `json:"peer,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
	Token      string          `json:"token,omitempty"`
	ICEServers []iceServer     `json:"iceServers,omitempty"`
	Fallback   bool            `json:"fallback,omitempty"`
	SFU        *sfuAccess      `json:"sfu,omitempty"`
}

type iceServer struct {
	URLs []string `json:"urls"`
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

// Keep names disjoint from the 24-character generated IDs, including old links.
var customName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,21}[a-z0-9])?$`)
var generatedID = regexp.MustCompile(`^[A-Za-z0-9_-]{24}$`)

func (r *room) watchID() string {
	if r.name != "" {
		return r.name
	}
	return r.id
}

// Names live only on rooms. Lookup and assignment share s.mu, and closing a
// room releases its name without a second registry to keep in sync.
func (s *signalingServer) viewingRoom(id string) *room {
	if len(id) == 24 {
		return s.rooms[id]
	}
	for _, current := range s.rooms {
		if current.name != "" && current.name == id {
			return current
		}
	}
	return nil
}

func (s *signalingServer) nameAvailable(w http.ResponseWriter, id, name string) bool {
	if name == "" {
		return true
	}
	if !customName.MatchString(name) {
		http.Error(w, "Use 1–23 lowercase letters, digits or hyphens, starting and ending with a letter or digit.", http.StatusBadRequest)
		return false
	}
	if other := s.viewingRoom(name); other != nil && other.id != id {
		s.metrics.conflicts++
		http.Error(w, "That name is in use. Choose another name or try again later.", http.StatusConflict)
		return false
	}
	return true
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
	current.name = r.Header.Get("X-VibeShare-Name")
	if !s.nameAvailable(w, current.id, current.name) {
		s.mu.Unlock()
		return
	}
	if len(s.rooms) >= maxRooms {
		s.mu.Unlock()
		http.Error(w, "The server is full. Try again shortly.", http.StatusServiceUnavailable)
		return
	}
	s.rooms[current.id] = current
	s.metrics.record(current.watchID(), "create")
	s.mu.Unlock()

	time.AfterFunc(hostDeadline, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current && current.host == nil && !current.obs {
			s.closeRoom(current, "")
		}
	})

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]string{"id": current.id, "token": current.token})
}

func (s *signalingServer) hostEvents(w http.ResponseWriter, r *http.Request) {
	starting := r.Method == http.MethodPost
	if !starting && !requireStreamGET(w, r) {
		return
	}
	id, token := r.PathValue("room"), bearerToken(r)
	presenter := r.Header.Get("X-VibeShare-Presenter")
	if !ownsRoom(id, token) {
		http.NotFound(w, r)
		return
	}
	if (starting || presenter != "") && len(presenter) != 36 {
		http.Error(w, "Invalid presenter session.", http.StatusBadRequest)
		return
	}
	if starting && s.obsEnabled {
		s.mu.Lock()
		known := s.rooms[id] != nil
		s.mu.Unlock()
		if !known {
			// Existing browser shares can still start while the SFU is offline.
			_ = s.restoreOBSRoom(r.Context(), id)
		}
	}
	s.mu.Lock()
	if r.Context().Err() != nil {
		s.mu.Unlock()
		return
	}
	stoppedAt := s.stoppedRoomIndex(id)
	if stoppedAt >= 0 && (!starting || s.recentStops[stoppedAt].presenter == presenter) {
		s.mu.Unlock()
		http.Error(w, "The presenter ended this share.", http.StatusGone)
		return
	}
	current := s.rooms[id]
	if current != nil && current.obs {
		s.mu.Unlock()
		http.Error(w, "Turn off OBS sharing before switching sources.", http.StatusConflict)
		return
	}
	if current == nil && len(s.rooms) >= maxRooms {
		s.mu.Unlock()
		http.Error(w, "The server is full. Try again shortly.", http.StatusServiceUnavailable)
		return
	}
	name := r.Header.Get("X-VibeShare-Name")
	if !s.nameAvailable(w, id, name) {
		s.mu.Unlock()
		return
	}
	if current != nil && current.host != nil {
		if !starting && current.presenter != "" && current.presenter != presenter {
			s.mu.Unlock()
			http.Error(w, "This share was resumed in another tab.", http.StatusConflict)
			return
		}
		s.closeRoom(current, "replaced")
		current = nil
	}
	if current == nil {
		current = newRoom(id, token)
		s.rooms[id] = current
	}
	if stoppedAt >= 0 {
		s.recentStops[stoppedAt] = stoppedRoom{}
	}
	host := newSubscriber()
	current.name = name
	current.presenter = presenter
	current.host = host
	s.metrics.record(current.watchID(), "host")
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current {
			s.closeRoom(current, "")
		}
	}()
	serveEvents(w, r, current, host, event{Type: "ready", ICEServers: s.iceServers})
}

func (s *signalingServer) viewerEvents(w http.ResponseWriter, r *http.Request) {
	if !requireStreamGET(w, r) {
		return
	}
	s.mu.Lock()
	id := r.PathValue("room")
	current := s.viewingRoom(id)
	if s.obsEnabled && len(id) == 24 && (current == nil || (current.host == nil && !current.obs)) && s.stoppedRoomIndex(id) < 0 {
		s.mu.Unlock()
		if err := s.restoreOBSRoom(r.Context(), id); err != nil {
			http.Error(w, "The OBS media server is unavailable. Try again shortly.", http.StatusServiceUnavailable)
			return
		}
		s.mu.Lock()
		current = s.rooms[id]
	}
	if current == nil || (current.host == nil && !current.obs) {
		s.metrics.unavailable++
		ended := s.stoppedRoomIndex(r.PathValue("room")) >= 0
		s.mu.Unlock()
		if ended {
			http.Error(w, "The presenter ended this share.", http.StatusGone)
		} else {
			http.Error(w, "This share is unavailable or the link is invalid.", http.StatusNotFound)
		}
		return
	}
	if current.obs && current.sfuRoom == "" {
		s.mu.Unlock()
		http.Error(w, "The OBS share is starting. Try again shortly.", http.StatusServiceUnavailable)
		return
	}
	// A reconnecting tab must not silently follow a name to a new presenter.
	var owner string
	if current.name == id {
		owner = roomID(current.id)
		if previous := r.Header.Get("X-VibeShare-Owner"); previous != "" && previous != owner {
			s.mu.Unlock()
			http.Error(w, "The previous share ended.", http.StatusGone)
			return
		}
	}
	if len(current.viewers) >= maxViewers {
		s.metrics.full++
		s.mu.Unlock()
		http.Error(w, "This share is full. Try again when a viewer leaves.", http.StatusConflict)
		return
	}
	peer, viewer := randomToken(18), newSubscriber()
	if !current.obs && !s.sendHost(current, event{Type: "viewer-joined", Peer: peer}) {
		s.mu.Unlock()
		http.Error(w, "The presenter is reconnecting.", http.StatusServiceUnavailable)
		return
	}
	current.viewers[peer] = viewer
	s.metrics.record(id, "join")
	ready := event{Type: "ready", Peer: peer, Token: viewer.token, ICEServers: s.iceServers, Fallback: s.sfu.url != ""}
	if current.obs {
		access := s.sfu.access(current.sfuRoom, peer, false)
		ready = event{Type: "obs", SFU: &access}
	}
	ready.Owner = owner
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.rooms[current.id] == current && current.viewers[peer] == viewer {
			s.dropViewer(current, peer)
		}
	}()
	serveEvents(w, r, current, viewer, ready)
}

func (s *signalingServer) endRoom(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("room")
	if !ownsRoom(id, bearerToken(r)) {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	presenter := r.Header.Get("X-VibeShare-Presenter")
	current := s.rooms[id]
	if current != nil && current.obs {
		http.Error(w, "Use the OBS controls to turn off this share.", http.StatusConflict)
		return
	}
	if current != nil && current.presenter != "" && current.presenter != presenter {
		http.Error(w, "This share was resumed in another tab.", http.StatusConflict)
		return
	}
	// Reject any in-flight reconnect that reaches us after the stop request.
	if s.stoppedRoomIndex(id) < 0 {
		s.recentStops[s.nextStop] = stoppedRoom{id: id, presenter: presenter}
		s.nextStop = (s.nextStop + 1) % len(s.recentStops)
	}
	if current != nil {
		s.closeRoom(current, "ended")
	}
	w.WriteHeader(http.StatusNoContent)
}

// A stop record applies until the owner explicitly opens a different session.
// The caller holds s.mu.
func (s *signalingServer) stoppedRoomIndex(id string) int {
	return slices.IndexFunc(s.recentStops[:], func(stop stoppedRoom) bool { return stop.id == id })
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
	current := s.viewingRoom(r.PathValue("room"))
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
		if msg.Type == "fallback" {
			s.requestSFU(w, current, msg.Peer, viewer)
			return
		}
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
func (s *signalingServer) closeRoom(current *room, closeEvent string) {
	delete(s.rooms, current.id)
	current.closeEvent = closeEvent
	close(current.done)
}

func (s *signalingServer) sendHost(current *room, msg event) bool {
	select {
	case current.host.events <- msg:
		return true
	default:
		s.closeRoom(current, "")
		return false
	}
}

func (s *signalingServer) dropViewer(current *room, id string) {
	close(current.viewers[id].done)
	delete(current.viewers, id)
	if current.obs {
		if len(current.viewers) == 0 && current.name == "" {
			s.closeRoom(current, "")
		}
		return
	}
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
			if current.closeEvent == "ended" || (current.closeEvent == "replaced" && sub == current.host) {
				send(event{Type: current.closeEvent})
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
