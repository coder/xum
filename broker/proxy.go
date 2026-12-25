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
	"path"
	"regexp"
	"slices"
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
	// Routes limit Origins to these requests: a method and a path as it is sent, where "/*" at the
	// end stands for everything below. A key can do more than Xum needs, such as delete files or
	// make a new token that a program could keep.
	Routes []string `json:"routes,omitempty"`
	// Follow adds the routes that the server itself names (see follow.go).
	Follow  bool     `json:"follow,omitempty"`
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
	// The routes that servers named, by credential.
	named map[string][]string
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
	b := &Broker{store: store, token: token, audit: audit, confirm: confirmUser, now: time.Now, named: map[string][]string{}}
	b.proxy = &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(p *httputil.ProxyRequest) {
			target := p.In.Context().Value(callKey{}).(forwardCall).target
			p.Out.URL = target
			p.Out.Host = target.Host
		},
		ModifyResponse: func(res *http.Response) error {
			call := res.Request.Context().Value(callKey{}).(forwardCall)
			if call.exchange {
				return b.cleanExchange(res, call)
			}
			b.follow(res, call)
			return nil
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
	// exchange marks an OAuth request, whose answer can hold secrets.
	exchange bool
	grants   map[string]string
	// records are the credentials in the request.
	records map[string]Record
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
	if r.Method == http.MethodTrace {
		fail(w, &refusal{http.StatusMethodNotAllowed, "trace_refused", "the answer to TRACE repeats the credential"})
		return
	}
	origin := originOf(target)
	exchange := r.Header.Get(headerExchange) != ""
	out := r.Clone(r.Context())
	for _, name := range []string{headerToken, headerTarget, headerExchange} {
		out.Header.Del(name)
	}
	sub := &substitution{store: b.store, origin: origin, method: r.Method, exchange: exchange, named: b.routesNamed, path: target.EscapedPath(), endpoint: endpointOf(target), records: map[string]Record{}}
	call := forwardCall{target: target, exchange: exchange, records: sub.records}
	err = sub.header(out.Header)
	if err == nil && exchange {
		err = sub.body(out)
	}
	if err == nil && exchange {
		call.grants, err = sub.grants()
	}
	entry := AuditEntry{Credentials: sub.used, Origin: origin, Method: r.Method, Path: target.Path}
	if err != nil {
		entry.Refused = err.Error()
		b.audit.Write(entry)
		fail(w, err)
		return
	}
	if err := b.checkWritable(call.grants); err != nil {
		fail(w, err)
		return
	}
	readable(out.Header, r.Method, sub.records)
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
	// The caller deletes its own copy after this answer. No route compares a value for the caller:
	// any program of the user could guess a weak one with it.
	if stored, err := b.store.Get(id); err != nil || stored.Value != record.Value {
		b.store.Delete(id)
		fail(w, &refusal{http.StatusServiceUnavailable, "store_unavailable", "the stored credential does not match"})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id})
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

// onRoute reports whether routes hold this request.
func onRoute(method, target string, routes []string) bool {
	return slices.ContainsFunc(routes, func(route string) bool {
		if base, tree := strings.CutSuffix(route, "/*"); tree {
			below, ok := strings.CutPrefix(method+" "+target, base)
			// A server could read such a path as one outside of base.
			return ok && len(below) > 1 && below[0] == '/' && path.Clean(below) == below && !strings.ContainsAny(below, `%\;`)
		}
		return method+" "+target == route
	})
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
