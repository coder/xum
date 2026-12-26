package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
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

var tokenFields = []string{"access_token", "refresh_token", "id_token"}

// substitution swaps placeholders for their values, only in the places that each credential is
// bound to. A placeholder anywhere else refuses the request.
type substitution struct {
	store    Store
	origin   string
	method   string
	exchange bool
	// named returns the routes that the server of a credential named (see follow.go).
	named    func(id string) []string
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
	if len(record.Routes) > 0 && !onRoute(s.method, s.path, slices.Concat(record.Routes, s.named(id))) {
		return "", &refusal{http.StatusForbidden, "route_not_approved",
			fmt.Sprintf("%s is not approved for %s %s%s; after a change of the base URL, enter the key again", record.Label, s.method, s.origin, s.path)}
	}
	return scheme + record.Value, nil
}

func wrongPlace(label, place string) error {
	return &refusal{http.StatusForbidden, "place_not_approved", fmt.Sprintf("%s is not approved for %s of this request", label, place)}
}

// inExchange returns the value for a field of an OAuth request that is one placeholder.
func (s *substitution) inExchange(id, place string) (string, error) {
	if placeholderPattern.FindString(id) != id {
		return "", wrongPlace("a credential", place)
	}
	record, err := s.load(id)
	if err != nil {
		return "", err
	}
	if !slices.Contains(record.Exchange, s.endpoint) {
		return "", wrongPlace(record.Label, place)
	}
	return record.Value, nil
}

func (s *substitution) header(header http.Header) error {
	for name, lines := range header {
		for i, line := range lines {
			var err error
			if user, password, ok := basicLogin(line); ok {
				lines[i], err = s.inLogin(user, password)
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

// basicLogin finds a placeholder in HTTP Basic, which hides it in base64.
func basicLogin(line string) (user, password string, ok bool) {
	scheme, encoded, _ := strings.Cut(line, " ")
	if !strings.EqualFold(scheme, "Basic") {
		return "", "", false
	}
	login, err := base64.StdEncoding.DecodeString(encoded)
	user, password, _ = strings.Cut(string(login), ":")
	return user, password, err == nil && placeholderPattern.Match(login)
}

// inLogin puts an OAuth client secret in place of the password.
func (s *substitution) inLogin(user, password string) (string, error) {
	if !s.exchange || placeholderPattern.MatchString(user) {
		return "", wrongPlace("a credential", "the login")
	}
	secret, err := s.inExchange(password, "the login")
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+url.QueryEscape(secret))), err
}

// The only parameters of an OAuth request that get a value. Servers repeat others in an error, such
// as an unknown grant type.
var secretParams = []string{"refresh_token", "token", "client_secret"}

// Other grant types give a token for a client secret alone, which the answer would show.
var grantTypes = []string{"authorization_code", "refresh_token"}

func (s *substitution) body(r *http.Request) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxExchangeBody+1))
	if err != nil || len(raw) > maxExchangeBody {
		return &refusal{http.StatusBadRequest, "bad_body", "the OAuth request body is unreadable or too large"}
	}
	form, err := url.ParseQuery(string(raw))
	if err != nil {
		return &refusal{http.StatusBadRequest, "bad_body", "the OAuth request body is not a form"}
	}
	for name, values := range form {
		if err := s.inParam(name, values); err != nil {
			return err
		}
	}
	text := form.Encode()
	r.Body = io.NopCloser(strings.NewReader(text))
	r.ContentLength = int64(len(text))
	r.Header.Set("Content-Length", strconv.Itoa(len(text)))
	// The broker must read the answer.
	r.Header.Set("Accept-Encoding", "identity")
	return nil
}

func (s *substitution) inParam(name string, values []string) (err error) {
	if name == "grant_type" && (len(values) != 1 || !slices.Contains(grantTypes, values[0])) {
		return wrongPlace("a credential", "this grant type")
	}
	if !placeholderPattern.MatchString(name + " " + strings.Join(values, " ")) {
		return nil
	}
	if len(values) != 1 || !slices.Contains(secretParams, name) {
		return wrongPlace("a credential", "this parameter")
	}
	values[0], err = s.inExchange(values[0], name)
	return err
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

// Headers of an OAuth answer that a caller gets. Any other could repeat the request.
var exchangeHeaders = []string{"Content-Type", "Retry-After"}

// All that Xum reads in an error that is not JSON.
var errorWords = regexp.MustCompile(`(?i)invalid_grant|revoked`)

// cleanExchange stores the new tokens of an answer in the credentials that hold the old ones, and
// leaves placeholders in the answer. A failure can hold a secret too, because servers repeat what
// they got.
func (b *Broker) cleanExchange(res *http.Response, call forwardCall) error {
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxExchangeAnswer+1))
	res.Body.Close()
	if err != nil || len(raw) > maxExchangeAnswer {
		return &refusal{http.StatusBadGateway, "bad_answer", "the OAuth answer is unreadable or too large"}
	}
	success := res.StatusCode >= 200 && res.StatusCode < 300
	var answer map[string]any
	if json.Unmarshal(raw, &answer) != nil || answer == nil {
		// A form or a page. A revocation answers with an empty or unspecified body.
		if raw = errorWords.Find(raw); success {
			raw = nil
		}
	} else if raw, err = b.withoutSecrets(answer, success, call); err != nil {
		return err
	}
	header := http.Header{"Content-Length": {strconv.Itoa(len(raw))}}
	for _, name := range exchangeHeaders {
		if value := res.Header.Get(name); value != "" {
			header.Set(name, value)
		}
	}
	res.Header = header
	res.Body = io.NopCloser(bytes.NewReader(raw))
	res.ContentLength = int64(len(raw))
	return nil
}

// withoutSecrets stores the new tokens of an answer, and returns the fields that a caller needs.
func (b *Broker) withoutSecrets(answer map[string]any, success bool, call forwardCall) ([]byte, error) {
	kept := map[string]any{}
	for _, field := range publicFields {
		if value, ok := answer[field]; ok && !repeats(value, call.records) {
			kept[field] = value
		}
	}
	for _, field := range tokenFields {
		value, _ := answer[field].(string)
		if !success || value == "" {
			continue
		}
		if call.grants == nil {
			// A sign-in with a stored client secret: Xum stores these tokens itself.
			kept[field] = value
		} else if id, ok := call.grants[field]; ok {
			if err := b.update(id, func(record *Record) { record.Value = value }); err != nil {
				return nil, unavailable(err)
			}
			kept[field] = id
		}
	}
	return json.Marshal(kept)
}

// repeats reports whether part of an answer shows a value of the request.
func repeats(part any, records map[string]Record) bool {
	text, _ := json.Marshal(part)
	for _, record := range records {
		for _, form := range []string{record.Value, url.QueryEscape(record.Value), html.EscapeString(record.Value)} {
			// Encoded like text, which has one spelling for each value after the decoding.
			quoted, _ := json.Marshal(form)
			if bytes.Contains(text, quoted[1:len(quoted)-1]) {
				return true
			}
		}
	}
	return false
}

func unavailable(err error) error {
	return &refusal{http.StatusServiceUnavailable, "store_unavailable", err.Error()}
}
