package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func (f *fixture) store(body string) string {
	f.t.Helper()
	res, text := f.do("POST", "/v1/credentials", "session", nil, body)
	var out struct{ ID string }
	if json.Unmarshal([]byte(text), &out); res.StatusCode != 201 {
		f.t.Fatalf("create: %d %s", res.StatusCode, text)
	}
	return out.ID
}

// login stores an access token for api and a refresh token for auth, as a sign-in does.
func (f *fixture) login(api, auth string) (string, string) {
	access := f.store(fmt.Sprintf(`{"value":"access-1","label":"a","origins":[%q],"headers":["authorization"]}`, api))
	refresh := f.store(fmt.Sprintf(`{"value":"refresh+1","label":"r","exchange":[%q],"grants":{"access_token":%q,"refresh_token":"self"}}`, auth, access))
	return access, refresh
}

func TestRefreshKeepsNewTokensInTheStore(t *testing.T) {
	f := newFixture(t)
	n := 1
	auth := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		if want := fmt.Sprintf("refresh+%d", n); r.PostForm.Get("refresh_token") != want {
			t.Errorf("round %d: the server got %q", n, r.PostForm.Get("refresh_token"))
		}
		n++
		fmt.Fprintf(w, `{"access_token":"access-%d","refresh_token":"refresh+%d","id_token":"id-secret","expires_in":3600}`, n, n)
	})
	var bearer string
	api := upstream(t, func(_ http.ResponseWriter, r *http.Request) { bearer = r.Header.Get("Authorization") })
	access, refresh := f.login(api, auth+"/token")
	for round := 2; round <= 3; round++ {
		res, text := f.do("POST", "/v1/forward", "session", map[string]string{
			headerTarget: auth + "/token", headerExchange: "1", "Content-Type": "application/x-www-form-urlencoded",
		}, "grant_type=refresh_token&refresh_token="+refresh)
		want := fmt.Sprintf(`{"access_token":%q,"expires_in":3600,"refresh_token":%q}`, access, refresh)
		if res.StatusCode != 200 || text != want {
			t.Fatalf("round %d: %d %s", round, res.StatusCode, text)
		}
		f.do("GET", "/v1/forward", "session", map[string]string{headerTarget: api, "Authorization": "Bearer " + access}, "")
		if bearer != fmt.Sprintf("Bearer access-%d", round) {
			t.Fatalf("round %d: the API got %q", round, bearer)
		}
	}
	// The new access token keeps the server of the first one.
	if res, _ := f.do("GET", "/v1/forward", "session", map[string]string{headerTarget: auth, "Authorization": "Bearer " + access}, ""); res.StatusCode != 403 {
		t.Fatalf("access token at another server: %d", res.StatusCode)
	}
}

func TestExchangeFailureKeepsTheLogin(t *testing.T) {
	f := newFixture(t)
	auth := upstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(400)
		io.WriteString(w, `{"error":"invalid_grant"}`)
	})
	_, refresh := f.login(auth, auth)
	res, text := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: auth, headerExchange: "1"}, "refresh_token="+refresh)
	if res.StatusCode != 400 || text != `{"error":"invalid_grant"}` {
		t.Fatalf("%d %s", res.StatusCode, text)
	}
	if _, text := f.do("POST", "/v1/credentials/verify", "session", nil, fmt.Sprintf(`{"id":%q,"value":"refresh+1"}`, refresh)); !strings.Contains(text, "true") {
		t.Fatal("the refresh token changed")
	}
}

func TestBodyCountsOnlyInAnExchange(t *testing.T) {
	f := newFixture(t)
	other := upstream(t, func(http.ResponseWriter, *http.Request) { t.Error("the request reached another server") })
	_, refresh := f.login("https://api.test", "https://auth.test/token")
	if res, _ := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: other, headerExchange: "1"}, "refresh_token="+refresh); res.StatusCode != 403 {
		t.Fatalf("exchange with another server: %d", res.StatusCode)
	}
}

func TestBasicLoginAndJSONBody(t *testing.T) {
	f := newFixture(t)
	var login, body string
	auth := upstream(t, func(_ http.ResponseWriter, r *http.Request) {
		_, login, _ = r.BasicAuth()
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
	})
	id := f.store(fmt.Sprintf(`{"value":"s:\"%%","label":"c","exchange":[%q]}`, auth))
	f.do("POST", "/v1/forward", "session", map[string]string{
		headerTarget: auth, headerExchange: "1", "Content-Type": "application/json",
		"Authorization": "Basic " + base64.StdEncoding.EncodeToString([]byte("client:"+id)),
	}, `{"client_secret":"`+id+`"}`)
	if login != url.QueryEscape(`s:"%`) || body != `{"client_secret":"s:\"%"}` {
		t.Fatalf("login %q body %q", login, body)
	}
}

func TestGrantMustNameAStoredCredential(t *testing.T) {
	f := newFixture(t)
	if res, _ := f.do("POST", "/v1/credentials", "session", nil,
		`{"value":"v","label":"l","exchange":["https://a.test/token"],"grants":{"access_token":"xumcred_`+strings.Repeat("0", 32)+`"}}`); res.StatusCode != 400 {
		t.Fatalf("status %d", res.StatusCode)
	}
}

func TestSignInWithStoredClientSecretReturnsTheTokens(t *testing.T) {
	f := newFixture(t)
	auth := upstream(t, func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, `{"access_token":"new"}`) })
	id := f.store(fmt.Sprintf(`{"value":"s","label":"c","exchange":[%q]}`, auth))
	if _, text := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: auth, headerExchange: "1"}, "client_secret="+id); text != `{"access_token":"new"}` {
		t.Fatalf("answer %s", text)
	}
}
