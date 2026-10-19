package server

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"strings"
)

// maxWebhookBody bounds what an unauthenticated caller can make us buffer.
const maxWebhookBody = 1 << 20 // 1 MiB

// giteaPushPayload is the part of a Gitea push event we need.
type giteaPushPayload struct {
	Ref        string `json:"ref"`
	After      string `json:"after"`
	Repository struct {
		FullName string `json:"full_name"`
	} `json:"repository"`
}

// handleWebhook turns a `git push` into an immediate reload.
//
// This is the fast path; polling remains as the safety net, so a missed or
// misconfigured webhook degrades to "up to one poll interval late" instead of
// "broken".
func (s *Server) handleWebhook(w http.ResponseWriter, r *http.Request) {
	if s.opts.WebhookSecret == "" {
		s.writeJSON(w, http.StatusForbidden, navError{
			Error: "webhook is disabled; start ghome with --webhook-secret (or GHOME_WEBHOOK_SECRET) to enable it",
		})
		return
	}

	// MaxBytesReader rather than LimitReader: an oversized body is refused
	// outright instead of being silently truncated to something whose signature
	// cannot match, and the reader tells the server to hang up afterwards.
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxWebhookBody))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			s.writeJSON(w, http.StatusRequestEntityTooLarge, navError{
				Error: fmt.Sprintf("webhook body exceeds %d bytes", maxWebhookBody),
			})
			return
		}
		s.writeJSON(w, http.StatusBadRequest, navError{Error: "could not read request body"})
		return
	}

	if !validWebhookSignature(r.Header, body, s.opts.WebhookSecret) {
		s.log.Warn("rejected webhook with a bad signature", "remote", clientIP(r))
		s.writeJSON(w, http.StatusUnauthorized, navError{Error: "signature verification failed"})
		return
	}

	// Gitea sends X-Gitea-Event; Forgejo sends X-Forgejo-Event alongside it, and
	// older Forgejo releases send only the Gitea-named one.
	event := r.Header.Get("X-Forgejo-Event")
	if event == "" {
		event = r.Header.Get("X-Gitea-Event")
	}
	if event == "" {
		event = r.Header.Get("X-Gogs-Event")
	}
	if event == "" {
		event = r.Header.Get("X-GitHub-Event")
	}
	if event == "ping" {
		// Gitea sends this when the webhook is created or tested.
		s.writeJSON(w, http.StatusOK, map[string]string{"status": "pong"})
		return
	}

	// Only a push changes the files this serves. A hook wired to other events
	// (issues, releases, pull requests) would otherwise ask for a reload on every
	// one of them: harmless, because a reload that changes nothing stops at the
	// watcher's fingerprint, but a request per event that can never have an
	// effect is not worth honouring. Answered 202 like the old branch filter's
	// "ignored" reply, so an over-subscribed hook does not look like a failure in
	// the git server's delivery log.
	if !reloadableEvent(event) {
		s.log.Info("webhook ignored: event is not a push",
			"event", event, "remote", clientIP(r))
		s.writeJSON(w, http.StatusAccepted, map[string]string{
			"status": "ignored",
			"reason": "event " + event + " does not change the config",
		})
		return
	}

	// The body is read for the log line only; the push event above is the
	// signal. Forgejo offers both a JSON and a form payload for the same hook
	// (/docs/latest/user/repository/webhooks/), and the HMAC is computed over
	// whatever it decides to send, so the body shape is no reason to refuse:
	// answering 400 here turned a supported hook configuration into a silent
	// downgrade to polling, with the failure visible only in the forge's
	// delivery log. A reload that changes nothing stops at the watcher's
	// fingerprint, so honouring it costs one fetch.
	var payload giteaPushPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		s.log.Debug("webhook body is not JSON; reloading anyway",
			"error", err, "remote", clientIP(r))
	}

	// Any push reloads. There is no branch filter here on purpose: a git server
	// can filter deliveries per webhook, which is both stronger (globs, one
	// filter per consumer) and cheaper (the request is never sent), and ghome
	// reads one ref anyway. A push that changed nothing costs one fetch, and the
	// watcher's fingerprint comparison stops it there.
	if s.opts.Trigger != nil {
		s.opts.Trigger()
	}
	s.log.Info("webhook received, reloading",
		"event", event,
		"content_type", r.Header.Get("Content-Type"),
		"ref", payload.Ref,
		"repo", payload.Repository.FullName,
		"commit", shorten(payload.After),
		"remote", clientIP(r))

	s.writeJSON(w, http.StatusAccepted, map[string]string{"status": "reload requested"})
}

// reloadableEvent reports whether an event can have changed the config. A
// missing event name is accepted: reloading on a payload that does not say what
// it is costs one fetch and a missed update is worse.
func reloadableEvent(event string) bool {
	return event == "" || strings.EqualFold(event, "push")
}

// signatureHeaders are the signature headers accepted, in no particular order
// of preference: any one of them matching is enough.
//
// Forgejo is a Gitea fork and older releases sign only with the Gitea-named
// header, while its documentation shows the Forgejo-named one; newer releases
// appear to send both. Rather than depend on which, accept either. Gitea,
// Forgejo and Gogs all sign the raw body with HMAC-SHA256, so the values are
// interchangeable when present. An optional "sha256=" prefix is tolerated on
// those two as well; the prefix did not appear historically, but a proxy or a
// future release that copies GitHub's style must not turn a valid delivery into
// a silent downgrade to polling. The GitHub-style pair is accepted so the same
// endpoint works for a Gitea or Forgejo instance configured that way.
var signatureHeaders = []struct {
	header string
	prefix string
	hash   func() hash.Hash
}{
	{"X-Forgejo-Signature", "sha256=", sha256.New},
	{"X-Gitea-Signature", "sha256=", sha256.New},
	{"X-Hub-Signature-256", "sha256=", sha256.New},
	{"X-Hub-Signature", "sha1=", sha1.New},
}

// validWebhookSignature reports whether any supplied signature matches.
//
// Every candidate is compared in constant time. A present-but-wrong header is
// not fatal on its own: if a proxy injects a stray header, a correct one
// alongside it still counts.
func validWebhookSignature(h http.Header, body []byte, secret string) bool {
	for _, candidate := range signatureHeaders {
		sig := h.Get(candidate.header)
		if sig == "" {
			continue
		}
		if hmacMatches(sig, body, secret, candidate.hash, candidate.prefix) {
			return true
		}
	}
	return false
}

// hmacMatches computes the HMAC of body and compares it in constant time. The
// prefix ("sha256=") is optional so both header styles work.
func hmacMatches(sig string, body []byte, secret string, hash func() hash.Hash, prefix string) bool {
	sig = strings.TrimSpace(sig)
	// The prefix ("sha256=") is optional so both header styles work, and the
	// comparison is case-insensitive because a proxy or SDK may spell it
	// "SHA256=" while the digest itself is hex either way.
	if prefix != "" && len(sig) >= len(prefix) && strings.EqualFold(sig[:len(prefix)], prefix) {
		sig = sig[len(prefix):]
	}
	want := hmac.New(hash, []byte(secret))
	want.Write(body)
	return subtle.ConstantTimeCompare([]byte(strings.ToLower(sig)), []byte(hex.EncodeToString(want.Sum(nil)))) == 1
}

func constantTimeEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func shorten(sha string) string {
	if len(sha) > 8 {
		return sha[:8]
	}
	return sha
}
