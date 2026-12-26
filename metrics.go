package main

import (
	"fmt"
	"log"
	"net/http"
	"strings"
)

// Limit the scrape size even when clients open arbitrary /watch/ paths.
// Aggregate counters and the event log cover every link, including evictions.
const maxMetricURLs = 2048

type usageMetrics struct {
	events                                  map[string]map[string]uint64
	totals                                  map[string]uint64
	order                                   [maxMetricURLs]string
	next                                    int
	conflicts, unavailable, full, fallbacks uint64
}

// Caller holds the signaling lock. Only validated watch paths reach the log.
func (m *usageMetrics) record(id, event string) {
	if m.events == nil {
		m.events = make(map[string]map[string]uint64)
		m.totals = make(map[string]uint64)
	}
	if m.events[id] == nil {
		delete(m.events, m.order[m.next])
		m.order[m.next] = id
		m.next = (m.next + 1) % maxMetricURLs
		m.events[id] = make(map[string]uint64)
	}
	m.events[id][event]++
	m.totals[event]++
	log.Printf("event=%s url=/watch/%s", event, id)
}

func (s *signalingServer) serveMetrics(w http.ResponseWriter, _ *http.Request) {
	var out strings.Builder
	s.mu.Lock()
	m := &s.metrics
	hosts, obs, viewers := 0, 0, 0
	for _, current := range s.rooms {
		if current.host != nil {
			hosts++
		}
		if current.obs && current.sfuRoom != "" {
			obs++
		}
		viewers += len(current.viewers)
	}
	fmt.Fprintf(&out, "# TYPE vibeshare_browser_hosts gauge\nvibeshare_browser_hosts %d\n", hosts)
	fmt.Fprintf(&out, "# TYPE vibeshare_obs_rooms gauge\nvibeshare_obs_rooms %d\n", obs)
	fmt.Fprintf(&out, "# TYPE vibeshare_viewers gauge\nvibeshare_viewers %d\n", viewers)
	fmt.Fprintf(&out, "# TYPE vibeshare_name_conflicts_total counter\nvibeshare_name_conflicts_total %d\n", m.conflicts)
	fmt.Fprintf(&out, "# TYPE vibeshare_sfu_fallbacks_total counter\nvibeshare_sfu_fallbacks_total %d\n", m.fallbacks)
	fmt.Fprintln(&out, "# TYPE vibeshare_viewer_rejections_total counter")
	fmt.Fprintf(&out, "vibeshare_viewer_rejections_total{reason=\"unavailable\"} %d\n", m.unavailable)
	fmt.Fprintf(&out, "vibeshare_viewer_rejections_total{reason=\"full\"} %d\n", m.full)
	fmt.Fprintln(&out, "# TYPE vibeshare_events_total counter")
	for _, event := range []string{"create", "host", "obs", "open", "join"} {
		fmt.Fprintf(&out, "vibeshare_events_total{event=%q} %d\n", event, m.totals[event])
	}
	fmt.Fprintln(&out, "# TYPE vibeshare_url_events_total counter")
	for id, counts := range m.events {
		kind := "generated"
		if customName.MatchString(id) {
			kind = "custom"
		}
		for event, count := range counts {
			fmt.Fprintf(&out, "vibeshare_url_events_total{url=%q,kind=%q,event=%q} %d\n", "/watch/"+id, kind, event, count)
		}
	}
	s.mu.Unlock()
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Write([]byte(out.String()))
}
