package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	headerToken  = "X-Xum-Broker-Token"
	headerTarget = "X-Xum-Broker-Target"
	// Marks an OAuth request: placeholders in the body count too, and new tokens in the answer go
	// to the store instead of the caller.
	headerExchange = "X-Xum-Broker-Exchange"
	maxAdminBody   = 1 << 20
)

var placeholderPattern = regexp.MustCompile(`xumcred_[0-9a-f]{32}`)

var errNotFound = errors.New("credential not found")

// Record is one stored credential, with the only places in a request that its value may go to.
type Record struct {
	Value string `json:"value"`
	Label string `json:"label"`
	// Origins and Headers are the only servers and request headers that get the value.
	Origins []string `json:"origins,omitempty"`
	Headers []string `json:"headers,omitempty"`
	// Exchange lists the exact OAuth endpoints that get the value in a request body or as a client
	// password. Any other place in a request can come back to the caller: a model repeats its
	// prompt, and an API quotes an unknown organization.
	Exchange []string `json:"exchange,omitempty"`
	// Grants names, for each secret field of an OAuth answer that this credential obtains, the
	// credential that takes the new value. It is fixed when the credential is stored, so a caller
	// cannot have a new token bound to a server of its choice.
	Grants map[string]string `json:"grants,omitempty"`
	// Owner is the Xum home that refers to the credential.
	Owner string `json:"owner,omitempty"`
	// UnusedSince is when a cleanup first found no reference to it.
	UnusedSince time.Time `json:"unusedSince,omitzero"`
}

type Store interface {
	Get(id string) (Record, error)
	Put(id string, record Record) error
	Delete(id string) error
	List() ([]string, error)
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
	// Tests replace these.
	confirm func(reason string) bool
	now     func() time.Time

	// mu guards the changes of a stored record and the fields below.
	mu sync.Mutex
	// The credentials that the user allowed to leave, for one reveal.
	allowed      []string
	allowedUntil time.Time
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
	b := &Broker{store: store, token: token, audit: audit, confirm: confirmUser, now: time.Now}
	b.proxy = &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			target := p.In.Context().Value(callKey{}).(forwardCall).target
			p.Out.URL = target
			p.Out.Host = target.Host
		},
		ModifyResponse: func(res *http.Response) error {
			grants := res.Request.Context().Value(callKey{}).(forwardCall).grants
			if grants == nil || res.StatusCode < 200 || res.StatusCode > 299 {
				return nil
			}
			return b.keepGrants(res, grants)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			var known *refusal
			if !errors.As(err, &known) {
				known = &refusal{http.StatusBadGateway, "upstream_failed", err.Error()}
			}
			fail(w, known)
		},
	}
	return b
}

type callKey struct{}

type forwardCall struct {
	target *url.URL
	// grants is nil unless the request is an OAuth exchange.
	grants map[string]string
}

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
	case r.URL.Path == "/v1/credentials/allow-reveal" && r.Method == http.MethodPost:
		b.allowReveal(w, r)
	case r.URL.Path == "/v1/credentials/reveal" && r.Method == http.MethodPost:
		b.reveal(w, r)
	case r.URL.Path == "/v1/credentials/prune" && r.Method == http.MethodPost:
		b.prune(w, r)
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
	exchange := r.Header.Get(headerExchange) != ""
	out := r.Clone(r.Context())
	for _, name := range []string{headerToken, headerTarget, headerExchange} {
		out.Header.Del(name)
	}
	sub := &substitution{store: b.store, origin: origin, endpoint: endpointOf(target), records: map[string]Record{}}
	err = sub.header(out.Header)
	if err == nil && exchange {
		err = sub.body(out)
	}
	entry := AuditEntry{Credentials: sub.used, Origin: origin, Method: r.Method, Path: target.Path}
	if err != nil {
		entry.Refused = err.Error()
		b.audit.Write(entry)
		fail(w, err)
		return
	}
	call := forwardCall{target: target}
	if exchange {
		call.grants = sub.grants()
		if err := b.checkWritable(call.grants); err != nil {
			fail(w, err)
			return
		}
	}
	recorder := &statusRecorder{ResponseWriter: w}
	b.proxy.ServeHTTP(recorder, out.WithContext(context.WithValue(r.Context(), callKey{}, call)))
	entry.Status = recorder.status
	b.audit.Write(entry)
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
	if err := record.normalize(); err != nil {
		fail(w, err)
		return
	}
	id := "xumcred_" + randomHex(16)
	for field, grantee := range record.Grants {
		if grantee == "self" {
			record.Grants[field] = id
		} else if _, err := b.store.Get(grantee); err != nil {
			fail(w, &refusal{http.StatusBadRequest, "bad_grant", "a grant names an unknown credential"})
			return
		}
	}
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

func (r *Record) normalize() error {
	if len(r.Origins)+len(r.Exchange) == 0 || (len(r.Origins) == 0) != (len(r.Headers) == 0) {
		return &refusal{http.StatusBadRequest, "bad_use", "a credential needs origins with headers, or an exchange endpoint"}
	}
	for i, raw := range r.Origins {
		target, err := parseTarget(raw)
		if err != nil {
			return err
		}
		r.Origins[i] = originOf(target)
	}
	for i, raw := range r.Exchange {
		target, err := parseTarget(raw)
		if err != nil {
			return err
		}
		r.Exchange[i] = endpointOf(target)
	}
	for i, name := range r.Headers {
		r.Headers[i] = strings.ToLower(name)
	}
	return nil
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

// endpointOf keeps the path as it is sent, so an escaped or dotted spelling is another endpoint.
func endpointOf(u *url.URL) string { return originOf(u) + u.EscapedPath() }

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
