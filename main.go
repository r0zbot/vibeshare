package main

import (
	"embed"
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

	config := iceConfig{
		stunURLs: urlsFromEnv("STUN_URLS", "stun:stun.l.google.com:19302"),
		turnURLs: urlsFromEnv("TURN_URLS", ""),
		secret:   os.Getenv("TURN_SECRET"),
	}
	if (len(config.turnURLs) == 0) != (config.secret == "") {
		log.Fatal("set both TURN_URLS and TURN_SECRET to enable TURN")
	}

	app := &signalingServer{rooms: make(map[string]*room), ice: config}
	assets, err := fs.Sub(webFiles, "web")
	if err != nil {
		log.Fatal(err)
	}
	index, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		log.Fatal(err)
	}
	page := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(index)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", page)
	mux.HandleFunc("GET /watch/{room}", page)
	mux.Handle("GET /assets/", http.StripPrefix("/assets/", http.FileServerFS(assets)))
	mux.HandleFunc("POST /api/rooms", app.createRoom)
	mux.HandleFunc("GET /api/rooms/{room}/host", app.hostEvents)
	mux.HandleFunc("GET /api/rooms/{room}/watch", app.viewerEvents)
	mux.HandleFunc("POST /api/rooms/{room}/signal", app.signal)
	mux.HandleFunc("DELETE /api/rooms/{room}", app.endRoom)

	server := &http.Server{
		Addr:              *addr,
		Handler:           withHeaders(mux),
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

func urlsFromEnv(name, fallback string) []string {
	raw, exists := os.LookupEnv(name)
	if !exists {
		raw = fallback
	}
	var urls []string
	for _, uri := range strings.Split(raw, ",") {
		if uri = strings.TrimSpace(uri); uri != "" {
			urls = append(urls, uri)
		}
	}
	return urls
}

func withHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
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
