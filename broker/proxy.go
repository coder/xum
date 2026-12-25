package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	headerToken  = "X-Xum-Broker-Token"
	headerTarget = "X-Xum-Broker-Target"
	maxAdminBody = 1 << 20
)

var placeholderPattern = regexp.MustCompile(`xumcred_[0-9a-f]{32}`)

var errNotFound = errors.New("credential not found")

// Record is one stored credential. Origins are the only servers its value may be sent to.
type Record struct {
	Value   string   `json:"value"`
	Label   string   `json:"label"`
	Origins []string `json:"origins"`
}

type Store interface {
	Get(id string) (Record, error)
	Put(id string, record Record) error
	Delete(id string) error
}

type refusal struct {
	status  int
	code    string
	message string
}

func (r *refusal) Error() string { return r.message }

type Broker struct {
	store Store
	token string
	audit *Audit
	proxy *httputil.ReverseProxy
}

func newTransport() *http.Transport {
	return &http.Transport{
		Proxy: func(r *http.Request) (*url.URL, error) {
			// A proxy sees plain HTTP headers, and whoever starts the broker picks the proxy.
			if r.URL.Scheme != "https" {
				return nil, nil
			}
			return http.ProxyFromEnvironment(r)
		},
		DialContext:         (&net.Dialer{Timeout: 30 * time.Second}).DialContext,
		TLSHandshakeTimeout: 30 * time.Second,
		ForceAttemptHTTP2:   true,
		IdleConnTimeout:     5 * time.Minute,
		// The client negotiates its own encoding.
		DisableCompression: true,
	}
}

func NewBroker(store Store, token string, audit *Audit, transport http.RoundTripper) *Broker {
	b := &Broker{store: store, token: token, audit: audit}
	b.proxy = &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			target := p.In.Context().Value(targetKey{}).(*url.URL)
			p.Out.URL = target
			p.Out.Host = target.Host
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			fail(w, &refusal{http.StatusBadGateway, "upstream_failed", err.Error()})
		},
	}
	return b
}

type targetKey struct{}

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get(headerToken)), []byte(b.token)) != 1 {
		fail(w, &refusal{http.StatusUnauthorized, "bad_token", "unknown broker token"})
		return
	}
	switch {
	case r.URL.Path == "/v1/forward":
		b.forward(w, r)
	case r.URL.Path == "/v1/credentials" && r.Method == http.MethodPost:
		b.create(w, r)
	case r.URL.Path == "/v1/credentials/verify" && r.Method == http.MethodPost:
		b.verify(w, r)
	case strings.HasPrefix(r.URL.Path, "/v1/credentials/") && r.Method == http.MethodDelete:
		b.remove(w, strings.TrimPrefix(r.URL.Path, "/v1/credentials/"))
	default:
		fail(w, &refusal{http.StatusNotFound, "unknown_route", "unknown broker route"})
	}
}

func (b *Broker) forward(w http.ResponseWriter, r *http.Request) {
	target, err := parseTarget(r.Header.Get(headerTarget))
	if err != nil {
		fail(w, err)
		return
	}
	origin := originOf(target)
	out := r.WithContext(contextWithTarget(r, target))
	out.Header = r.Header.Clone()
	out.Header.Del(headerToken)
	out.Header.Del(headerTarget)
	used, err := b.substitute(out.Header, origin)
	entry := AuditEntry{Credentials: used, Origin: origin, Method: r.Method, Path: target.Path}
	if err != nil {
		entry.Refused = err.Error()
		b.audit.Write(entry)
		fail(w, err)
		return
	}
	recorder := &statusRecorder{ResponseWriter: w}
	b.proxy.ServeHTTP(recorder, out)
	entry.Status = recorder.status
	b.audit.Write(entry)
}

// substitute swaps each placeholder for its value. Every placeholder must be bound to origin,
// so changing a provider's base URL cannot send its key to another server.
func (b *Broker) substitute(header http.Header, origin string) ([]string, error) {
	values := map[string]string{}
	var used []string
	for _, lines := range header {
		for i, line := range lines {
			for _, id := range placeholderPattern.FindAllString(line, -1) {
				if _, ok := values[id]; ok {
					continue
				}
				record, err := b.store.Get(id)
				if errors.Is(err, errNotFound) {
					return used, &refusal{http.StatusConflict, "credential_missing", "the credential is not in the broker's store"}
				}
				if err != nil {
					return used, &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()}
				}
				used = append(used, id)
				if !slices.Contains(record.Origins, origin) {
					return used, &refusal{http.StatusForbidden, "origin_not_approved",
						fmt.Sprintf("%s is not approved for %s; enter the key again to use it there", record.Label, origin)}
				}
				values[id] = record.Value
			}
			lines[i] = placeholderPattern.ReplaceAllStringFunc(line, func(id string) string { return values[id] })
		}
	}
	return used, nil
}

func (b *Broker) create(w http.ResponseWriter, r *http.Request) {
	var record Record
	if err := readJSON(w, r, &record); err != nil {
		fail(w, err)
		return
	}
	if record.Value == "" || strings.ContainsAny(record.Value, "\r\n\x00") || placeholderPattern.MatchString(record.Value) {
		fail(w, &refusal{http.StatusBadRequest, "bad_value", "the credential value is empty or not a header value"})
		return
	}
	if len(record.Origins) == 0 {
		fail(w, &refusal{http.StatusBadRequest, "bad_origin", "a credential needs at least one origin"})
		return
	}
	for i, raw := range record.Origins {
		target, err := parseTarget(raw)
		if err != nil {
			fail(w, err)
			return
		}
		record.Origins[i] = originOf(target)
	}
	id := "xumcred_" + randomHex(16)
	if err := b.store.Put(id, record); err != nil {
		fail(w, &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
}

// verify lets a caller that still holds the value check the stored copy before it deletes its own.
func (b *Broker) verify(w http.ResponseWriter, r *http.Request) {
	var input struct{ ID, Value string }
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	record, err := b.store.Get(input.ID)
	if err != nil && !errors.Is(err, errNotFound) {
		fail(w, &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()})
		return
	}
	match := err == nil && subtle.ConstantTimeCompare([]byte(record.Value), []byte(input.Value)) == 1
	writeJSON(w, http.StatusOK, map[string]bool{"match": match})
}

func (b *Broker) remove(w http.ResponseWriter, id string) {
	if err := b.store.Delete(id); err != nil && !errors.Is(err, errNotFound) {
		fail(w, &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func parseTarget(raw string) (*url.URL, error) {
	target, err := url.Parse(raw)
	if err != nil || target.Hostname() == "" || target.User != nil ||
		(target.Scheme != "https" && target.Scheme != "http") {
		return nil, &refusal{http.StatusBadRequest, "bad_target", "the target must be an http or https URL without a login"}
	}
	target.Fragment = ""
	return target, nil
}

func originOf(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = map[string]string{"https": "443", "http": "80"}[u.Scheme]
	}
	return u.Scheme + "://" + net.JoinHostPort(strings.ToLower(u.Hostname()), port)
}

func randomHex(n int) string {
	buf := make([]byte, n)
	rand.Read(buf)
	return hex.EncodeToString(buf)
}

func readJSON(w http.ResponseWriter, r *http.Request, into any) error {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxAdminBody)).Decode(into); err != nil {
		return &refusal{http.StatusBadRequest, "bad_json", "the request body is not valid JSON"}
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func fail(w http.ResponseWriter, err error) {
	var r *refusal
	if !errors.As(err, &r) {
		r = &refusal{http.StatusInternalServerError, "internal", "broker error"}
	}
	// Tells the client that the broker, not the provider, answered.
	w.Header().Set("X-Xum-Broker-Error", r.code)
	writeJSON(w, r.status, map[string]any{"error": map[string]string{"type": r.code, "message": r.message}})
}
