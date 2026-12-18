// Package server exposes the navigation document over HTTP and serves the
// single page UI.
package server

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vrocwang/ghome/internal/nav"
	"github.com/vrocwang/ghome/internal/source"
	"github.com/vrocwang/ghome/internal/store"
)

//go:embed web
var webRoot embed.FS

// IconSource is the icon cache as the HTTP layer needs it. Declaring it here
// rather than importing the concrete resolver keeps the handler testable
// without a live cache.
type IconSource interface {
	Lookup(ctx context.Context, pageURL string) (data []byte, contentType string, ok bool)
	// Stats reports how many icons are cached, for /healthz.
	Stats() int
}

// StatusSource is the health prober as the HTTP layer needs it. Snapshot
// returns a value that is marshalled straight to JSON.
type StatusSource interface {
	// Snapshot returns the results to publish. allow lists the URLs the caller
	// may see, and nil means no restriction. Results for anything else are
	// dropped, because a probe result names the service that was probed.
	Snapshot(allow map[string]struct{}) any
	// StatsFor counts up and down among the URLs the caller may see. It is what
	// /healthz reports, so it has to honour the same restriction as Snapshot:
	// a total that counted a withheld link would announce it.
	StatsFor(allow map[string]struct{}) (up, down int)
}

// Options configures the HTTP layer.
type Options struct {
	Store *store.Store
	// Trigger asks the watcher for an immediate reload.
	Trigger func()
	// Icons resolves site icons server side. Nil disables /api/icon.
	Icons IconSource
	// Status reports probe results. Nil disables /api/status.
	Status StatusSource
	// Verify reports whether a viewer token may read the config repository, and
	// when it may not, whether the forge refused it or could not be asked. Nil
	// keeps every private entry hidden, which is the safe default.
	Verify func(ctx context.Context, token string) source.Access
	// Source describes where the config comes from, for /healthz. It is
	// reported even when nothing has loaded yet, which is precisely when an
	// operator needs to see what the process is pointed at.
	Source string
	// WebhookSecret enables POST /api/webhook. Empty leaves it disabled.
	WebhookSecret string
	// AdminToken enables POST /api/refresh. Empty leaves it disabled.
	AdminToken string
	// BasePath mounts everything under a prefix such as "/nav".
	BasePath string
	// WebDir serves the UI from disk instead of the embedded copy, so the
	// look can be changed without rebuilding. Missing files fall back to the
	// embedded version, so replacing one file is enough.
	WebDir  string
	Version string
	Started time.Time
	Logger  *slog.Logger
}

// Server is the ghome HTTP handler.
type Server struct {
	store  *store.Store
	opts   Options
	log    *slog.Logger
	root   http.Handler
	assets fs.FS

	// idx caches host -> page URL for /api/icon, rebuilt when the config
	// revision changes. It holds the public view only.
	idxMu  sync.Mutex
	idx    map[string]string
	idxRev string

	// streams counts open event streams, and streamsDone is closed to ask them
	// all to finish.
	streams     atomic.Int64
	streamsDone chan struct{}
	streamsOnce sync.Once

	// private verifies the viewer token that unlocks private entries.
	private *verifier
}

// maxEventStreams caps concurrent SSE clients. A browser tab holds one, so this
// is far above real use, and it stops a flood from pinning a goroutine and a
// socket each.
const maxEventStreams = 256

// CloseEventStreams asks every open stream to end so that http.Server.Shutdown
// can return. Shutdown does not cancel in-flight request contexts and a stream
// is never idle, so without this every shutdown waits out the full grace period
// and reports a timeout.
func (s *Server) CloseEventStreams() {
	s.streamsOnce.Do(func() { close(s.streamsDone) })
}

// New builds the handler tree.
func New(o Options) (*Server, error) {
	if o.Store == nil {
		return nil, errors.New("server: Store is required")
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	if o.Started.IsZero() {
		o.Started = time.Now()
	}
	if o.WebDir != "" {
		info, err := os.Stat(o.WebDir)
		if err != nil {
			return nil, fmt.Errorf("server: --web-dir %s: %w", o.WebDir, err)
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("server: --web-dir %s is not a directory", o.WebDir)
		}
		o.WebDir = filepath.Clean(o.WebDir)
	}

	s := &Server{
		store:       o.Store,
		opts:        o,
		log:         o.Logger,
		streamsDone: make(chan struct{}),
		private:     newVerifier(o.Verify),
	}

	embedded, err := fs.Sub(webRoot, "web")
	if err != nil {
		return nil, fmt.Errorf("server: embedded assets: %w", err)
	}
	s.assets = overlayFS{dir: o.WebDir, base: embedded}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.handleIndex)
	mux.Handle("GET /assets/", s.cacheControl(s.filesOnly(http.FileServerFS(s.assets)), "no-cache"))
	mux.HandleFunc("GET /theme.css", s.handleThemeCSS)
	mux.HandleFunc("GET /favicon.ico", s.handleFavicon)
	mux.HandleFunc("GET /api/nav", s.handleNav)
	mux.HandleFunc("GET /api/status", s.handleStatus)
	mux.HandleFunc("GET /api/icon", s.handleIcon)
	mux.HandleFunc("GET /api/events", s.handleEvents)
	mux.HandleFunc("POST /api/webhook", s.handleWebhook)
	mux.HandleFunc("POST /api/refresh", s.handleRefresh)
	mux.HandleFunc("GET /healthz", s.handleHealth)

	var h http.Handler = mux
	if base := normaliseBasePath(o.BasePath); base != "" {
		stripped := http.StripPrefix(base, mux)
		h = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == base:
				// Relative asset URLs only resolve correctly with the slash.
				http.Redirect(w, r, base+"/", http.StatusMovedPermanently)
			case strings.HasPrefix(r.URL.Path, base+"/"):
				stripped.ServeHTTP(w, r)
			default:
				http.NotFound(w, r)
			}
		})
	}

	s.root = s.withLogging(s.withSecurityHeaders(h))
	return s, nil
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.root.ServeHTTP(w, r) }

func normaliseBasePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" || p == "/" {
		return ""
	}
	return "/" + strings.Trim(p, "/")
}

// overlayFS serves from an on-disk directory when the file is there, and falls
// back to the embedded copy otherwise. It is what lets --web-dir replace a
// single file without having to mirror the whole UI.
type overlayFS struct {
	dir  string
	base fs.FS
}

// resolve confines a request path to the override directory. A traversal
// attempt is refused outright rather than being clamped onto some other file
// inside the directory: silently serving a different file than the one asked
// for is the kind of surprise that turns into a bug report.
func (o overlayFS) resolve(name string) (string, bool) {
	if o.dir == "" {
		return "", false
	}
	slashed := strings.ReplaceAll(name, "\\", "/")
	for _, part := range strings.Split(slashed, "/") {
		if part == ".." {
			return "", false
		}
	}
	full := filepath.Join(o.dir, filepath.FromSlash(path.Clean("/"+slashed)))

	// Symlinks are resolved on both sides before the comparison. Comparing the
	// unresolved path would let a link inside the override directory serve a
	// file from outside it, and would equally reject a directory that is itself
	// reached through a link.
	realDir, err := filepath.EvalSymlinks(o.dir)
	if err != nil {
		return "", false
	}
	real, err := filepath.EvalSymlinks(full)
	if err != nil {
		// Missing files land here. Returning false falls back to the embedded
		// copy, which is what an absent override should do anyway.
		return "", false
	}
	rel, err := filepath.Rel(realDir, real)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return real, true
}

func (o overlayFS) Open(name string) (fs.File, error) {
	if full, ok := o.resolve(name); ok {
		if f, err := os.Open(full); err == nil {
			return f, nil
		}
	}
	return o.base.Open(name)
}

func (o overlayFS) Stat(name string) (fs.FileInfo, error) {
	if full, ok := o.resolve(name); ok {
		if info, err := os.Stat(full); err == nil {
			return info, nil
		}
	}
	return fs.Stat(o.base, name)
}

func (o overlayFS) ReadDir(name string) ([]fs.DirEntry, error) {
	if full, ok := o.resolve(name); ok {
		if entries, err := os.ReadDir(full); err == nil {
			return entries, nil
		}
	}
	return fs.ReadDir(o.base, name)
}

// readWebFile reads one UI file through the same override-then-embedded rule.
func (s *Server) readWebFile(name string) ([]byte, error) {
	if f, err := s.assets.Open(name); err == nil {
		defer func() { _ = f.Close() }()
		return io.ReadAll(f)
	}
	return nil, fmt.Errorf("asset %s is missing", name)
}

func (s *Server) withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		// Nav links send people to third party sites; do not leak our URL.
		h.Set("Referrer-Policy", "no-referrer")
		// Favicons are proxied through this origin, but a config may also name
		// an image url directly for a link icon or the site logo, and the
		// operator owns that config. Restricting img-src to 'self' silently
		// turned those into broken images, which read as "the feature is
		// broken" rather than "this value was refused".
		h.Set("Content-Security-Policy",
			"default-src 'self'; img-src 'self' data: http: https:; "+
				"style-src 'self'; script-src 'self'; connect-src 'self'; "+
				"base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

// filesOnly refuses directory requests. Everything under /assets/ is a file the
// UI asks for by name, so a listing only advertises what happens to be on disk.
func (s *Server) filesOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) cacheControl(next http.Handler, value string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The UI ships inside the binary, so a stale cache would survive an
		// upgrade. Everything is a few kilobytes: revalidate instead.
		w.Header().Set("Cache-Control", value)
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	data, err := s.readWebFile("index.html")
	if err != nil {
		s.log.Error("index.html is unavailable", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

func (s *Server) handleFavicon(w http.ResponseWriter, r *http.Request) {
	data, err := s.readWebFile("assets/favicon.svg")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

// navError is the shape of a failed API response.
type navError struct {
	Error  string `json:"error"`
	Detail string `json:"detail,omitempty"`
}

func (s *Server) handleNav(w http.ResponseWriter, r *http.Request) {
	// Set before either branch: a 503 is exactly as caller-specific as a 200
	// (the detail may name the current parse failure), and a proxy must not
	// pin the "not available yet" state.
	w.Header().Set("Cache-Control", "no-store")

	payload, ok := s.store.Get()
	if !ok {
		detail := ""
		if err := s.store.LastError(); err != nil {
			detail = err.Error()
		}
		s.writeJSON(w, http.StatusServiceUnavailable, navError{
			Error:  "navigation config is not available yet",
			Detail: detail,
		})
		return
	}
	s.writeJSON(w, http.StatusOK, s.viewFor(r.Context(), bearerToken(r), payload))
}

// handleStatus serves the optional health probe results. When probing is
// disabled it answers 200 with enabled=false so the UI can render nothing
// without treating it as an error.
func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")

	payload, loaded := s.store.Get()
	enabled := loaded && payload.Status.Enabled != nil && *payload.Status.Enabled

	if !enabled || s.opts.Status == nil {
		s.writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "results": map[string]any{}})
		return
	}
	// A probe result mentions the service it probed, so a withheld link must not
	// have one. The allowed set comes from the same payload the caller sees.
	visible := s.viewFor(r.Context(), bearerToken(r), payload)

	s.writeJSON(w, http.StatusOK, map[string]any{
		"enabled": true,
		"results": s.opts.Status.Snapshot(visible.VisibleURLs()),
	})
}

// handleIcon proxies a site's icon through this origin.
//
// Two things make this safe: the resolver only serves hosts that appear in the
// public config (so this is not an open proxy), and the response carries a
// locked-down CSP of its own. That second part matters: an SVG fetched from a
// third party and served from our origin would otherwise be able to run script
// if someone opened the icon URL directly.
//
// The host index is built from the public view, so a host that only a private
// entry uses is not in it at all: it answers exactly like a host that is not in
// the config. That also keeps the answer cheap. Consulting the verifier here
// instead made the 404 slow for a hidden host and quick for an unknown one --
// a timing oracle that confirmed hidden host names -- and it bought nothing,
// because an <img> cannot carry the viewer token, so the browser could never
// use the unlocked answer anyway.
func (s *Server) handleIcon(w http.ResponseWriter, r *http.Request) {
	if s.opts.Icons == nil {
		http.NotFound(w, r)
		return
	}
	host := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("h")))
	if host == "" {
		http.Error(w, "missing h parameter", http.StatusBadRequest)
		return
	}

	// A miss is as cacheable as a hit, and marking it so is what keeps a link
	// whose site has no icon from costing one request per page load. The claim
	// the 200 path relies on holds here too: the URL carries ?v=<revision>, so
	// the answer (including "there is none") is fixed for that revision, and
	// "private" is still required because the answer can depend on the caller.
	w.Header().Set("Cache-Control", iconCacheControl)

	pageURL, ok := s.hostIndex()[host]
	if !ok {
		http.NotFound(w, r)
		return
	}

	// The budget has to outlast the resolver's own per-request timeout, or a slow
	// site is cancelled while the fetch is still legitimate. That is not merely a
	// slow answer: the resolver refuses to cache an outcome it cannot attribute
	// to the site (icons.go, resolve), so the miss is never remembered and every
	// page load re-runs the whole slow fetch. 20s covers the default 8s twice
	// over, which is what "the caller gave up" has to mean before the resolver
	// treats the result as the site's answer.
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	data, contentType, ok := s.opts.Icons.Lookup(ctx, pageURL)
	if !ok || len(data) == 0 {
		http.NotFound(w, r)
		return
	}

	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", iconCacheControl)
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(data)
}

// iconCacheControl is how long /api/icon may be cached for one config revision.
//
// "private" rather than "public": the response can depend on the caller even
// though the bytes are the same, and a shared cache that ignored that could
// hand a private host's icon, or its 404, to the wrong caller. That the key
// carries ?v=<revision> is what makes the long lifetime safe -- a config change
// moves the revision, and therefore the URL.
const iconCacheControl = "private, max-age=604800"

// hostIndex maps host -> a configured page URL on that host, built from the
// public view so a private-only host is absent. It is memoised by config
// revision because /api/icon is hit once per link on every page load.
func (s *Server) hostIndex() map[string]string {
	payload, ok := s.store.Get()
	if !ok {
		return nil
	}

	s.idxMu.Lock()
	defer s.idxMu.Unlock()
	if s.idx != nil && s.idxRev == payload.Meta.Revision {
		return s.idx
	}

	public := payload.Public()
	// Built from IconURLs rather than PageURLs so that this and the warm
	// prefetch cannot disagree about which URL represents a host.
	idx := make(map[string]string, 16)
	for _, raw := range public.IconURLs() {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			idx[strings.ToLower(u.Hostname())] = raw
		}
	}
	s.idx, s.idxRev = idx, payload.Meta.Revision
	return idx
}

// handleThemeCSS emits the design tokens from the config as CSS custom
// properties, followed by the repository's custom stylesheet if one is
// configured.
//
// This is the piece that makes restyling a data change rather than a code
// change: a colour or a radius lives in nav.yaml, arrives through the same
// push-to-update path as everything else, and never needs a rebuild.
func (s *Server) handleThemeCSS(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")

	var b strings.Builder
	// Both halves come from one read: fetching the document and the stylesheet
	// separately can pair one revision's tokens with the next revision's
	// custom.css, which is the one thing publishing them together prevents.
	payload, css, rev, ok := s.store.GetWithCSS()
	if ok {
		writeThemeTokens(&b, payload.Style)
	}
	if len(css) > 0 {
		fmt.Fprintf(&b, "\n/* %s */\n", "custom.css @ "+rev)
		b.Write(css)
		if !strings.HasSuffix(strings.TrimSpace(string(css)), "}") {
			b.WriteString("\n")
		}
	}
	_, _ = io.WriteString(w, b.String())
}

// writeThemeTokens renders the non-empty style tokens as two blocks.
//
// The first holds what is the same in both themes: fonts, geometry, spacing,
// card shadows. It is emitted for :root, so it wins over the built-in tokens by
// coming later in the cascade.
//
// The second holds colours, and it is emitted for :root WITHOUT the dark
// selector. That is the whole point: a colour written for the light theme says
// nothing about how the dark one should look, and repeating it under
// :root[data-theme="dark"] is what made the theme toggle look broken -- every
// colour it named came back identical in dark mode, leaving only the handful of
// tokens the config happened not to set. style.dark overrides individual
// colours for dark mode; whatever it leaves out keeps the built-in dark value.
func writeThemeTokens(b *strings.Builder, style nav.Style) {
	type token struct {
		name  string
		value string
	}
	var shared []token
	add := func(name, value string) {
		if value != "" {
			shared = append(shared, token{name, value})
		}
	}

	// light and dark are keyed by custom property so the two blocks cannot drift
	// apart, and so style.dark can override one colour without re-listing the rest.
	light := map[string]string{}
	dark := map[string]string{}
	// Shadow presets are chosen by cardStyle rather than by the operator and are
	// kept out of light/dark so a colour override cannot half-apply one.
	var cardShadow map[string]string
	for _, c := range []struct{ prop, value string }{
		{"--accent", style.Accent},
		{"--bg", style.Background},
		{"--surface", style.Surface},
		{"--text", style.Text},
		{"--muted", style.Muted},
		{"--border", style.Border},
	} {
		if c.value != "" {
			light[c.prop] = c.value
		}
	}
	darkProps := map[string]string{
		"accent":     "--accent",
		"background": "--bg",
		"surface":    "--surface",
		"text":       "--text",
		"muted":      "--muted",
		"border":     "--border",
	}
	for name, value := range style.Dark {
		// nav normalises the key and validates the value; this only maps the
		// config's spelling onto the custom property it stands for. Dark values
		// land on the matching --dark-* name, which the built-in stylesheet
		// consumes, so that everything here can be emitted under plain :root.
		if prop, ok := darkProps[name]; ok && value != "" {
			dark[darkName(prop)] = value
		}
	}

	add("--font-family", style.Font)

	if style.Radius > 0 {
		add("--radius", strconv.Itoa(style.Radius)+"px")
		add("--radius-sm", strconv.Itoa(max(style.Radius-4, 2))+"px")
	}
	if style.FontSize > 0 {
		add("--font-size", strconv.Itoa(style.FontSize)+"px")
	}
	if style.Width > 0 {
		add("--max-width", strconv.Itoa(style.Width)+"px")
	}
	if style.IconSize > 0 {
		add("--icon-size", strconv.Itoa(style.IconSize)+"px")
	}
	switch style.Density {
	case "compact":
		add("--gap", "10px")
		add("--card-padding", "10px")
		add("--link-padding", "5px 8px")
	case "comfortable":
		add("--gap", "16px")
		add("--card-padding", "16px")
		add("--link-padding", "9px 10px")
	}
	switch style.CardStyle {
	case "flat":
		cardShadow = map[string]string{"--card-shadow": "none", "--card-shadow-hover": "none"}
	case "soft":
		cardShadow = map[string]string{
			"--card-shadow":       "0 1px 2px rgba(16,24,40,.05)",
			"--card-shadow-hover": "0 2px 6px rgba(16,24,40,.06), 0 10px 24px rgba(16,24,40,.08)",
		}
	case "strong":
		cardShadow = map[string]string{
			"--card-shadow":       "0 6px 24px rgba(16,24,40,.12)",
			"--card-shadow-hover": "0 10px 34px rgba(16,24,40,.18)",
		}
	}
	// The built-in stylesheet gives the dark theme shadows of its own, so a
	// preset has to state both or the darker built-in wins in dark mode --
	// cardStyle: flat used to come back with shadows the moment the page went
	// dark. "flat" is flat in both; the other two are retuned for a dark
	// surface, where a light-theme shadow is invisible anyway.
	// cardShadow is emitted once, under :root, and inherited by the dark theme.
	// Giving dark its own value would mean either a :root[data-theme="dark"]
	// rule here or a --dark-* resolver in the stylesheet, and both outrank the
	// :root a custom.css can reach -- so "flat" would stop being overridable.
	// One look for both themes, flat really flat, override always possible.

	writeBlock := func(selector string, props map[string]string) {
		if len(props) == 0 {
			return
		}
		fmt.Fprintf(b, "%s {\n", selector)
		for _, name := range slices.Sorted(maps.Keys(props)) {
			fmt.Fprintf(b, "  %s: %s;\n", name, props[name])
		}
		b.WriteString("}\n")
	}

	if len(shared) > 0 || len(light) > 0 || len(cardShadow) > 0 {
		b.WriteString("/* generated from nav.yaml style: */\n")
	}
	if len(shared) > 0 {
		sort.Slice(shared, func(i, j int) bool { return shared[i].name < shared[j].name })
		fmt.Fprintf(b, ":root {\n")
		for _, t := range shared {
			fmt.Fprintf(b, "  %s: %s;\n", t.name, t.value)
		}
		b.WriteString("}\n")
	}
	// Everything generated goes under plain :root, including the dark values,
	// which the built-in stylesheet picks up under [data-theme="dark"].
	//
	// Emitting a :root[data-theme="dark"] block here instead would outrank any
	// custom.css the operator writes: that file is appended after this one, but
	// a bare :root cannot beat a rule that carries an attribute. So a custom.css
	// shadow or colour would silently lose in dark mode -- and only there, and
	// only when the config happened to set the same token. Keeping one
	// specificity means the normal "later wins" rule holds everywhere.
	writeBlock(":root", light)
	writeBlock(":root", cardShadow)
	writeBlock(":root", dark)
}

// darkName is the custom property a dark value is parked on. The built-in
// stylesheet resolves --x under [data-theme="dark"] as var(--dark-x, <built-in
// dark value>), which is what keeps a colour set for the light theme from
// standing in for the dark one.
func darkName(prop string) string {
	return "--dark-" + strings.TrimPrefix(prop, "--")
}

// handleEvents streams changes to the browser over SSE. The browser therefore
// learns about a push immediately instead of waiting for a poll, at the cost of
// one idle connection.
//
// A single event type means "something changed, re-read": the browser then
// refetches and diffs. Using one type rather than one per source removes any
// chance of a dropped notification leaving the page stale.
func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}

	if n := s.streams.Add(1); n > maxEventStreams {
		s.streams.Add(-1)
		http.Error(w, "too many event streams", http.StatusServiceUnavailable)
		return
	}
	defer s.streams.Add(-1)

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	// Tell nginx and friends not to buffer, or events arrive in clumps.
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Subscribe before reading the snapshot, not after.
	//
	// The other order drops an update that lands in between: notify only
	// signals current subscribers, the watcher will not publish the same
	// fingerprint a second time, and a healthy stream never reconnects -- so the
	// client would keep the revision it was handed until some unrelated event.
	// A token that arrives during this window is simply delivered as an
	// immediate "changed" once the loop starts.
	updates, cancel := s.store.Subscribe()
	defer cancel()

	// Hand the client the revision it should already have, plus the store's
	// notification counter, so a page that loaded during a refresh -- or that
	// was disconnected while one happened -- can catch up without waiting for
	// the next push.
	//
	// The counter is what makes that complete. The document revision only moves
	// for a nav.yaml edit; a push that touched only custom.css moves
	// themeRevision, and a probe round moves neither. A client comparing only
	// the revision would sit on a stale stylesheet or stale status lights until
	// something unrelated happened. The counter itself resets on a process
	// restart, so the frame carries themeRevision too and the client compares
	// all three.
	if payload, ok := s.store.Get(); ok {
		writeSSE(w, "hello", payload.Meta.Revision,
			helloBody(payload.Meta.Revision, payload.Meta.ThemeRevision, s.store.Changes()))
	} else {
		writeSSE(w, "hello", "", helloBody("", "", s.store.Changes()))
	}
	flusher.Flush()

	// Comment frames keep proxies and NATs from dropping an idle connection.
	// They are also the only liveness signal the client can see, so they are
	// sent as a named event: EventSource never surfaces a comment to JavaScript,
	// which would leave a blackholed connection looking healthy forever.
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.streamsDone:
			return
		case _, open := <-updates:
			if !open {
				return
			}
			rev, themeRev := "", ""
			if payload, ok := s.store.Get(); ok {
				rev = payload.Meta.Revision
				themeRev = payload.Meta.ThemeRevision
			}
			writeSSE(w, "changed", rev, helloBody(rev, themeRev, s.store.Changes()))
			flusher.Flush()
		case <-heartbeat.C:
			writeSSE(w, "ping", "", "{}")
			flusher.Flush()
		}
	}
}

// helloBody is the state frame both hello and changed carry. changes lets the
// client tell "I missed nothing" from "something happened while I was away";
// the two revisions let it do so across a process restart, when the in-memory
// counter starts over and can coincide with the old value.
func helloBody(revision, themeRevision string, changes int64) string {
	return fmt.Sprintf(`{"revision":%q,"themeRevision":%q,"changes":%d}`,
		revision, themeRevision, changes)
}

// writeSSE emits one event, stripping newlines that would break the framing.
func writeSSE(w http.ResponseWriter, event, id, data string) {
	if event != "" {
		_, _ = fmt.Fprintf(w, "event: %s\n", sanitiseSSEField(event))
	}
	if id != "" {
		_, _ = fmt.Fprintf(w, "id: %s\n", sanitiseSSEField(id))
	}
	_, _ = fmt.Fprintf(w, "data: %s\n\n", strings.ReplaceAll(data, "\n", " "))
}

func sanitiseSSEField(v string) string {
	return strings.NewReplacer("\n", "", "\r", "").Replace(v)
}

// handleRefresh is the manual trigger, for a deploy script or a `curl` in a
// terminal. It is disabled unless an admin token is configured.
func (s *Server) handleRefresh(w http.ResponseWriter, r *http.Request) {
	if s.opts.AdminToken == "" {
		s.writeJSON(w, http.StatusForbidden, navError{
			Error: "manual refresh is disabled; start ghome with --admin-token to enable it",
		})
		return
	}
	token := bearerToken(r)
	if token == "" {
		token = r.Header.Get("X-Ghome-Token")
	}
	if !constantTimeEqual(token, s.opts.AdminToken) {
		s.writeJSON(w, http.StatusUnauthorized, navError{Error: "invalid admin token"})
		return
	}

	if s.opts.Trigger != nil {
		s.opts.Trigger()
	}
	s.log.Info("manual refresh requested", "remote", clientIP(r))
	s.writeJSON(w, http.StatusAccepted, map[string]string{"status": "refresh requested"})
}

// healthState is the /healthz payload. It reports the last error but never any
// credential.
type healthState struct {
	Status        string    `json:"status"`
	Version       string    `json:"version"`
	Source        string    `json:"source"`
	Revision      string    `json:"revision"`
	ThemeRevision string    `json:"themeRevision,omitempty"`
	UpdatedAt     time.Time `json:"updatedAt"`
	Groups        int       `json:"groups"`
	Links         int       `json:"links"`
	Subscribers   int       `json:"subscribers"`
	Uptime        string    `json:"uptime"`

	// Runtime figures, so a small box can be watched without extra tooling.
	Goroutines int     `json:"goroutines"`
	HeapMB     float64 `json:"heapMB"`
	SysMB      float64 `json:"sysMB"`

	ProbesEnabled bool `json:"probesEnabled"`
	ProbesUp      int  `json:"probesUp,omitempty"`
	ProbesDown    int  `json:"probesDown,omitempty"`

	IconsCached int `json:"iconsCached,omitempty"`

	LastError string `json:"lastError,omitempty"`
}

// handleHealth is unauthenticated, so it describes the public view only.
//
// It used to leak what /api/nav carefully withholds: the warnings name the entry
// they came from ("groups[1].links[0] (财务系统).hotkey: ..."), and the probe
// counters covered every target, private ones included. Everything below is
// therefore derived from Payload.Public, the same value an anonymous /api/nav
// would carry.
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	// A monitor wants the current state, not a proxy's copy of it.
	w.Header().Set("Cache-Control", "no-store")

	payload, ok := s.store.Get()
	visible := payload.Public()

	state := healthState{
		Status:      "ok",
		Version:     s.opts.Version,
		Subscribers: s.store.SubscriberCount(),
		Uptime:      time.Since(s.opts.Started).Round(time.Second).String(),
		Goroutines:  runtime.NumGoroutine(),
	}
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	state.HeapMB = round1(float64(mem.HeapAlloc) / (1 << 20))
	state.SysMB = round1(float64(mem.Sys) / (1 << 20))

	state.Source = s.opts.Source
	if ok {
		state.Source = visible.Meta.Source
		state.Revision = visible.Meta.Revision
		state.ThemeRevision = visible.Meta.ThemeRevision
		state.UpdatedAt = visible.Meta.UpdatedAt
		state.Groups = visible.Meta.GroupCount
		state.Links = visible.Meta.LinkCount
		// Mirrors handleStatus: without a StatusSource the UI is told
		// enabled:false, so /healthz must not claim probing is on either.
		state.ProbesEnabled = s.opts.Status != nil &&
			visible.Status.Enabled != nil && *visible.Status.Enabled
	} else {
		state.Status = "starting"
	}

	if state.ProbesEnabled {
		// Counted against what this caller may see, so the totals cannot report
		// a service whose link is withheld.
		up, down := s.opts.Status.StatsFor(visible.VisibleURLs())
		state.ProbesUp, state.ProbesDown = up, down
	}
	if s.opts.Icons != nil {
		state.IconsCached = s.opts.Icons.Stats()
	}

	// No warnings field: a payload's warnings name the entry they came from
	// ("groups[1].links[0] (日记).hotkey: ..."), and visible is payload.Public(),
	// which drops the whole list rather than deciding which names are safe to
	// repeat on an endpoint that answers without a token. The operator gets them
	// from the log and, once unlocked, from /api/nav.
	//
	// lastError stays: it is what tells a monitor "degraded" from "ok", and the
	// parser never puts a value or an entry name in it.

	if err := s.store.LastError(); err != nil {
		state.LastError = err.Error()
		if ok {
			// The page still works, but the config in git is broken. Say so,
			// so a monitor can tell "fine" from "serving a stale copy".
			state.Status = "degraded"
		} else {
			state.Status = "error"
		}
	}

	code := http.StatusOK
	if !ok {
		code = http.StatusServiceUnavailable
	}
	s.writeJSON(w, code, state)
}

func (s *Server) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		s.log.Debug("failed to write json response", "error", err)
	}
}

func bearerToken(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(auth) > len(prefix) && strings.EqualFold(auth[:len(prefix)], prefix) {
		return strings.TrimSpace(auth[len(prefix):])
	}
	return ""
}

// clientIP returns a best effort client address for logs. It trusts
// X-Forwarded-For, which is only correct behind a proxy that overwrites it.
func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if first, _, found := strings.Cut(xff, ","); found || first != "" {
			return strings.TrimSpace(first)
		}
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// statusRecorder captures the status code and size for the access log, and
// forwards Flush so SSE keeps working through the middleware.
type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	n, err := r.ResponseWriter.Write(b)
	r.bytes += n
	return n, err
}

func (r *statusRecorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// uiTrafficPaths are the endpoints the page and its own live updates hit by
// themselves: one /api/nav + /api/status pair per open tab on every change
// event, plus the stylesheet on every load. Logging those at info made a single
// push scroll a busy log past everything that mattered. They still log -- at
// debug -- so the traffic is there when it is what you are looking for.
//
// The endpoints that *cause* something stay at info: /api/webhook,
// /api/refresh, and /healthz (a monitor's probe). /api/events opens and closes
// with each tab, so it is page traffic too and stays at debug; a stream that
// fails is a 5xx and is still logged at warn.
var uiTrafficPaths = []string{"/theme.css", "/api/nav", "/api/status"}

// withLogging records one line per request. The level depends on the path and
// on the outcome: a failure is never filed as noise, because "the page is
// fetching something automatically" and "the page is fetching something
// automatically *and it is failing*" are not the same event.
func (s *Server) withLogging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(rec, r)
		if rec.status == 0 {
			rec.status = http.StatusOK
		}

		level := slog.LevelInfo
		switch {
		case rec.status >= 500:
			// Checked first: a failing request is the one line an operator
			// must not have to raise the log level to find. This ordering also
			// fixes the reverse: a 500 on /assets/ used to be demoted to debug
			// by the path checks below.
			level = slog.LevelWarn
		case isUITraffic(r.URL.Path):
			level = slog.LevelDebug
		}
		// Deliberately logs the path only, never the query string: /api/icon
		// carries a configured link URL, which may hold a token.
		s.log.Log(r.Context(), level, "http request",
			"method", r.Method,
			"path", r.URL.Path,
			"status", rec.status,
			"bytes", rec.bytes,
			"duration", time.Since(start).Round(time.Millisecond),
			"remote", clientIP(r))
	})
}

// isUITraffic reports whether a request is the UI fetching for itself.
//
// Suffixes rather than equality for the named endpoints, because every route is
// also served under an optional --base-path prefix. The page itself is the
// directory root, which is "/" at the site root and "/nav/" under a prefix:
// a path with nothing but a trailing slash.
func isUITraffic(path string) bool {
	if strings.Contains(path, "/assets/") || strings.HasSuffix(path, "/api/icon") ||
		strings.HasSuffix(path, "/api/events") || isDirectoryRoot(path) {
		return true
	}
	for _, p := range uiTrafficPaths {
		if strings.HasSuffix(path, p) {
			return true
		}
	}
	return false
}

// isDirectoryRoot reports whether path names a directory rather than a file:
// "/" or "/nav/". A path with anything other than slashes after the last slash
// is a request for something that does not exist in a single page UI, and is
// worth a line at info.
func isDirectoryRoot(path string) bool {
	return path != "" && strings.Trim(path, "/") == ""
}

// round1 keeps the reported memory figures readable in JSON.
func round1(v float64) float64 { return math.Round(v*10) / 10 }

// DumpWeb writes the embedded UI to dir.
//
// It exists so --web-dir users can start from a real, working copy instead of
// an empty directory: dump, edit one file, point --web-dir at it. Files left
// untouched keep tracking the binary.
func DumpWeb(dir string) error {
	if dir == "" {
		return errors.New("server: a destination directory is required")
	}
	sub, err := fs.Sub(webRoot, "web")
	if err != nil {
		return fmt.Errorf("server: embedded assets: %w", err)
	}
	return fs.WalkDir(sub, ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		target := filepath.Join(dir, filepath.FromSlash(path))
		if entry.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := fs.ReadFile(sub, path)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	})
}
