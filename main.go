package main

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"flag"
	"io/fs"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

//go:embed web/*
var webFiles embed.FS

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "HTTP listen address")
	cert := flag.String("tls-cert", "", "PEM certificate for serving HTTPS directly")
	key := flag.String("tls-key", "", "PEM private key for serving HTTPS directly")
	flag.Parse()
	if (*cert == "") != (*key == "") {
		log.Fatal("set both -tls-cert and -tls-key for HTTPS")
	}

	sfu, err := readSFUConfig()
	if err != nil {
		log.Fatal(err)
	}
	obsEnabled := os.Getenv("OBS_ENABLED") == "true"
	if obsEnabled && sfu.url == "" {
		log.Fatal("configure LiveKit to enable OBS")
	}
	app := &signalingServer{rooms: make(map[string]*room), iceServers: stunServers(), sfu: sfu, obsEnabled: obsEnabled}
	assets, err := fs.Sub(webFiles, "web")
	if err != nil {
		log.Fatal(err)
	}
	index, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		log.Fatal(err)
	}
	assetPath, err := versionedAssetPath(assets)
	if err != nil {
		log.Fatal(err)
	}
	if obsEnabled {
		index = bytes.Replace(index, []byte(`data-obs="false"`), []byte(`data-obs="true"`), 1)
	}
	index = bytes.ReplaceAll(index, []byte("/assets/"), []byte(assetPath))
	page := func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("room")
		if r.Method == http.MethodGet && (generatedID.MatchString(id) || customName.MatchString(id)) {
			app.mu.Lock()
			app.metrics.record(id, "open")
			app.mu.Unlock()
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(index)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", page)
	mux.HandleFunc("GET /watch/{room}", page)
	staticFiles := http.FileServerFS(assets)
	mux.Handle("GET "+assetPath, http.StripPrefix(assetPath, staticFiles))
	mux.Handle("GET /assets/", http.StripPrefix("/assets/", staticFiles))
	mux.HandleFunc("POST /api/rooms", app.createRoom)
	mux.HandleFunc("POST /api/rooms/{room}/host", app.hostEvents)
	mux.HandleFunc("GET /api/rooms/{room}/host", app.hostEvents)
	mux.HandleFunc("GET /api/rooms/{room}/watch", app.viewerEvents)
	mux.HandleFunc("POST /api/rooms/{room}/signal", app.signal)
	mux.HandleFunc("POST /api/rooms/{room}/obs", app.obsSettings)
	mux.HandleFunc("DELETE /api/rooms/{room}/obs", app.obsSettings)
	mux.HandleFunc("DELETE /api/rooms/{room}", app.endRoom)

	if metricsAddr := os.Getenv("METRICS_ADDR"); metricsAddr != "" {
		metricsMux := http.NewServeMux()
		metricsMux.HandleFunc("GET /metrics", app.serveMetrics)
		metricsServer := &http.Server{
			Addr: metricsAddr, Handler: metricsMux,
			ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second,
		}
		go func() { log.Fatal(metricsServer.ListenAndServe()) }()
	}

	server := &http.Server{
		Addr:              *addr,
		Handler:           withHeaders(mux, sfu),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    32 << 10,
	}
	if *cert != "" {
		log.Printf("VibeShare listening at https://%s", *addr)
		log.Fatal(server.ListenAndServeTLS(*cert, *key))
	}
	log.Printf("VibeShare listening at http://%s", *addr)
	log.Fatal(server.ListenAndServe())
}

func versionedAssetPath(assets fs.FS) (string, error) {
	// A shared prefix keeps relative imports and styles on the same release.
	digest := sha256.New()
	err := fs.WalkDir(assets, ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		content, err := fs.ReadFile(assets, path)
		if err != nil {
			return err
		}
		contentDigest := sha256.Sum256(content)
		digest.Write([]byte(path))
		digest.Write([]byte{0})
		digest.Write(contentDigest[:])
		return nil
	})
	if err != nil {
		return "", err
	}
	return "/assets/" + hex.EncodeToString(digest.Sum(nil)[:12]) + "/", nil
}

func stunServers() []iceServer {
	raw, exists := os.LookupEnv("STUN_URLS")
	if !exists {
		raw = "stun:stun.l.google.com:19302"
	}
	var urls []string
	for _, uri := range strings.Split(raw, ",") {
		uri = strings.TrimSpace(uri)
		scheme, address, _ := strings.Cut(uri, ":")
		if address != "" && (strings.EqualFold(scheme, "stun") || strings.EqualFold(scheme, "stuns")) {
			urls = append(urls, uri)
		}
	}
	if len(urls) == 0 {
		return nil
	}
	return []iceServer{{URLs: urls}}
}

func withHeaders(next http.Handler, sfu sfuConfig) http.Handler {
	policy := "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
	if sfu.url != "" {
		policy += "; connect-src 'self' " + sfu.url + " " + sfu.origin
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", policy)
		w.Header().Set("Permissions-Policy", "display-capture=(self), camera=(self), microphone=(self)")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
				http.Error(w, "Cross-origin signaling is disabled.", http.StatusForbidden)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
