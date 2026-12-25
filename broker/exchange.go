package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

const (
	maxExchangeBody   = 64 << 10
	maxExchangeAnswer = 1 << 20
)

// The fields of an OAuth token answer that are no secrets (RFC 6749). Some servers send an error
// with status 200.
var publicFields = []string{"token_type", "expires_in", "scope", "error", "error_description", "error_uri"}

// substitution swaps placeholders for their values, only in the places that each credential is
// bound to. A placeholder anywhere else refuses the request.
type substitution struct {
	store    Store
	origin   string
	method   string
	path     string
	endpoint string
	records  map[string]Record
	used     []string
}

func (s *substitution) load(id string) (Record, error) {
	if record, ok := s.records[id]; ok {
		return record, nil
	}
	record, err := s.store.Get(id)
	if errors.Is(err, errNotFound) {
		return record, &refusal{http.StatusConflict, "credential_missing", "the credential is not in the broker's store"}
	}
	if err != nil {
		return record, unavailable(err)
	}
	s.used = append(s.used, id)
	s.records[id] = record
	return record, nil
}

// inHeader accepts a header that is one placeholder, alone or as a bearer token.
func (s *substitution) inHeader(name, line string) (string, error) {
	scheme, id := "", line
	if len(line) > len("Bearer ") && strings.EqualFold(line[:len("Bearer ")], "Bearer ") {
		scheme, id = line[:len("Bearer ")], line[len("Bearer "):]
	}
	if placeholderPattern.FindString(id) != id {
		return "", wrongPlace("a credential", name)
	}
	record, err := s.load(id)
	if err != nil {
		return "", err
	}
	if !slices.Contains(record.Headers, strings.ToLower(name)) {
		return "", wrongPlace(record.Label, name)
	}
	if !slices.Contains(record.Origins, s.origin) {
		return "", &refusal{http.StatusForbidden, "origin_not_approved",
			fmt.Sprintf("%s is not approved for %s; enter the key again to use it there", record.Label, s.origin)}
	}
	if len(record.Routes) > 0 && !onRoute(s.method, s.path, record.Routes) {
		return "", &refusal{http.StatusForbidden, "route_not_approved",
			fmt.Sprintf("%s is not approved for %s %s%s; after a change of the base URL, enter the key again", record.Label, s.method, s.origin, s.path)}
	}
	return scheme + record.Value, nil
}

func wrongPlace(label, place string) error {
	return &refusal{http.StatusForbidden, "place_not_approved", fmt.Sprintf("%s is not approved for %s of this request", label, place)}
}

// inExchange swaps the placeholders in text that goes to an OAuth endpoint.
func (s *substitution) inExchange(text string, escape func(string) string) (string, error) {
	for _, id := range placeholderPattern.FindAllString(text, -1) {
		record, err := s.load(id)
		if err != nil {
			return "", err
		}
		if !slices.Contains(record.Exchange, s.endpoint) {
			return "", wrongPlace(record.Label, "the body or login")
		}
	}
	return placeholderPattern.ReplaceAllStringFunc(text, func(id string) string { return escape(s.records[id].Value) }), nil
}

func (s *substitution) header(header http.Header) error {
	for name, lines := range header {
		for i, line := range lines {
			var err error
			if login, ok := basicLogin(line); ok {
				// HTTP Basic hides the placeholder of an OAuth client secret in base64.
				login, err = s.inExchange(login, url.QueryEscape)
				lines[i] = "Basic " + base64.StdEncoding.EncodeToString([]byte(login))
			} else if placeholderPattern.MatchString(line) {
				lines[i], err = s.inHeader(name, line)
			}
			if err != nil {
				return err
			}
		}
	}
	return nil
}

func basicLogin(line string) (string, bool) {
	scheme, encoded, _ := strings.Cut(line, " ")
	if !strings.EqualFold(scheme, "Basic") {
		return "", false
	}
	login, err := base64.StdEncoding.DecodeString(encoded)
	return string(login), err == nil && placeholderPattern.Match(login)
}

func (s *substitution) body(r *http.Request) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxExchangeBody+1))
	if err != nil || len(raw) > maxExchangeBody {
		return &refusal{http.StatusBadRequest, "bad_body", "the OAuth request body is unreadable or too large"}
	}
	escape := url.QueryEscape
	if strings.Contains(r.Header.Get("Content-Type"), "json") {
		escape = jsonEscape
	}
	text, err := s.inExchange(string(raw), escape)
	if err != nil {
		return err
	}
	r.Body = io.NopCloser(strings.NewReader(text))
	r.ContentLength = int64(len(text))
	r.Header.Set("Content-Length", strconv.Itoa(len(text)))
	// The broker must read the answer.
	r.Header.Set("Accept-Encoding", "identity")
	return nil
}

func jsonEscape(value string) string {
	quoted, _ := json.Marshal(value)
	return string(quoted[1 : len(quoted)-1])
}

// grants is nil when no credential of the request obtains tokens, as in a sign-in with a stored
// client secret: Xum gets those tokens and stores them itself. Two credentials that obtain tokens
// are refused: with one of its own, a program could send the new tokens of a login elsewhere.
func (s *substitution) grants() (map[string]string, error) {
	var grants map[string]string
	for _, record := range s.records {
		if len(record.Grants) == 0 {
			continue
		}
		if grants != nil {
			return nil, &refusal{http.StatusForbidden, "two_logins", "a request can renew only one login"}
		}
		grants = record.Grants
	}
	return grants, nil
}

// checkWritable runs before the provider replaces a refresh token: a new token that cannot be
// stored is a lost login.
func (b *Broker) checkWritable(grants map[string]string) error {
	for _, id := range grants {
		if err := b.update(id, func(*Record) {}); err != nil {
			return unavailable(err)
		}
	}
	return nil
}

func (b *Broker) update(id string, change func(*Record)) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	record, err := b.store.Get(id)
	if err != nil {
		return err
	}
	change(&record)
	return b.store.Put(id, record)
}

// keepGrants stores the new tokens of an answer in the credentials that hold the old ones, and
// leaves placeholders in the answer.
func (b *Broker) keepGrants(res *http.Response, grants map[string]string) error {
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxExchangeAnswer+1))
	res.Body.Close()
	if err != nil || len(raw) > maxExchangeAnswer {
		return &refusal{http.StatusBadGateway, "bad_answer", "the OAuth answer is unreadable or too large"}
	}
	// Anything else can hold a token too: some servers nest it, or answer with a form. A revocation
	// answers with an empty or unspecified body.
	var answer map[string]json.RawMessage
	if json.Unmarshal(raw, &answer) != nil || answer == nil {
		raw = nil
	} else if raw, err = b.withoutSecrets(answer, grants); err != nil {
		return err
	}
	res.Body = io.NopCloser(bytes.NewReader(raw))
	res.ContentLength = int64(len(raw))
	res.Header.Set("Content-Length", strconv.Itoa(len(raw)))
	return nil
}

// withoutSecrets stores the new tokens of an answer, and returns the fields that a caller needs.
func (b *Broker) withoutSecrets(answer map[string]json.RawMessage, grants map[string]string) ([]byte, error) {
	kept := map[string]json.RawMessage{}
	for _, field := range publicFields {
		if value, ok := answer[field]; ok {
			kept[field] = value
		}
	}
	for field, id := range grants {
		var value string
		if json.Unmarshal(answer[field], &value) != nil || value == "" {
			continue
		}
		if err := b.update(id, func(record *Record) { record.Value = value }); err != nil {
			return nil, unavailable(err)
		}
		kept[field], _ = json.Marshal(id)
	}
	return json.Marshal(kept)
}

func unavailable(err error) error {
	return &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()}
}
