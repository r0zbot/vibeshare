package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"time"
)

var ingressHTTP = &http.Client{Timeout: 4 * time.Second}

type obsIngress struct {
	ID        string `json:"ingress_id"`
	Server    string `json:"url"`
	StreamKey string `json:"stream_key"`
}

func (c sfuConfig) ingressCall(ctx context.Context, method string, body any, response any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.origin+"/twirp/livekit.Ingress/"+method, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.signToken("vibeshare", map[string]any{"ingressAdmin": true}))
	req.Header.Set("Content-Type", "application/json")
	resp, err := ingressHTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("LiveKit %s returned HTTP %d", method, resp.StatusCode)
	}
	if response == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(response)
}

func obsRoomName(id string) string { return "obs-" + id }

func (s *signalingServer) findOBSIngress(ctx context.Context, id string) (obsIngress, error) {
	var result struct {
		Items []obsIngress `json:"items"`
	}
	err := s.sfu.ingressCall(ctx, "ListIngress", map[string]string{"room_name": obsRoomName(id)}, &result)
	if err != nil || len(result.Items) == 0 {
		return obsIngress{}, err
	}
	return result.Items[0], nil
}

func (s *signalingServer) obsSettings(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("room")
	if !s.obsEnabled || !ownsRoom(id, bearerToken(r)) {
		http.NotFound(w, r)
		return
	}
	s.obsMu.Lock()
	defer s.obsMu.Unlock()

	s.mu.Lock()
	current := s.rooms[id]
	browserActive := current != nil && current.host != nil
	if r.Method == http.MethodPost && browserActive {
		s.mu.Unlock()
		http.Error(w, "Stop the browser share before switching to OBS.", http.StatusConflict)
		return
	}
	reserved := false
	var previousName string
	name := r.Header.Get("X-VibeShare-Name")
	if r.Method == http.MethodPost {
		if current != nil && current.obs && current.name != "" && current.name != name {
			s.mu.Unlock()
			http.Error(w, "Turn off OBS sharing before changing names.", http.StatusConflict)
			return
		}
		if !s.nameAvailable(w, id, name) {
			s.mu.Unlock()
			return
		}
		if current == nil {
			if len(s.rooms) >= maxRooms {
				s.mu.Unlock()
				http.Error(w, "The server is full. Try again shortly.", http.StatusServiceUnavailable)
				return
			}
			current = newRoom(id, bearerToken(r))
			s.rooms[id] = current
		}
		reserved = !current.obs
		current.obs = true
		previousName = current.name
		current.name = name
	}
	s.mu.Unlock()

	ingress, err := s.findOBSIngress(r.Context(), id)
	if err == nil {
		if r.Method == http.MethodDelete {
			if ingress.ID != "" {
				err = s.sfu.ingressCall(r.Context(), "DeleteIngress", map[string]string{"ingress_id": ingress.ID}, nil)
			}
		} else if ingress.ID == "" {
			err = s.sfu.ingressCall(r.Context(), "CreateIngress", map[string]any{
				"input_type": "WHIP_INPUT", "name": "VibeShare OBS", "room_name": obsRoomName(id),
				"participant_identity": "obs", "participant_name": "OBS", "enable_transcoding": false,
			}, &ingress)
		}
	}
	if err != nil {
		log.Printf("OBS settings: %v", err)
		if r.Method == http.MethodPost {
			s.mu.Lock()
			if reserved {
				s.closeRoom(current, "")
			} else {
				current.name = previousName
			}
			s.mu.Unlock()
		}
		http.Error(w, "The OBS media server is unavailable. Try again shortly.", http.StatusServiceUnavailable)
		return
	}

	s.mu.Lock()
	if r.Method == http.MethodDelete {
		if current = s.rooms[id]; current != nil && current.obs {
			s.closeRoom(current, "ended")
		}
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if stopped := s.stoppedRoomIndex(id); stopped >= 0 {
		s.recentStops[stopped] = stoppedRoom{}
	}
	current.sfuRoom = obsRoomName(id)
	s.metrics.record(current.watchID(), "obs")
	s.mu.Unlock()
	if reserved && name == "" {
		time.AfterFunc(hostDeadline, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.rooms[id] == current && current.name == "" && len(current.viewers) == 0 {
				s.closeRoom(current, "")
			}
		})
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(struct {
		Server string `json:"server"`
		Token  string `json:"token"`
	}{Server: ingress.Server, Token: ingress.StreamKey})
}

// OBS can keep publishing across browser and signaling server restarts.
func (s *signalingServer) restoreOBSRoom(ctx context.Context, id string) error {
	if len(id) != 24 {
		return nil
	}
	if _, err := base64.RawURLEncoding.DecodeString(id); err != nil {
		return nil
	}

	s.obsMu.Lock()
	defer s.obsMu.Unlock()
	s.mu.Lock()
	current := s.rooms[id]
	known := current != nil && (current.host != nil || current.obs) || s.stoppedRoomIndex(id) >= 0
	s.mu.Unlock()
	if known {
		return nil
	}

	ingress, err := s.findOBSIngress(ctx, id)
	if err != nil || ingress.ID == "" {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	current = s.rooms[id]
	if current == nil {
		if len(s.rooms) >= maxRooms {
			return fmt.Errorf("room limit reached")
		}
		current = newRoom(id, "")
		s.rooms[id] = current
	}
	if current.host == nil && s.stoppedRoomIndex(id) < 0 {
		current.obs = true
		current.sfuRoom = obsRoomName(id)
	}
	return nil
}
