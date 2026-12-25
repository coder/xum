package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRevealNeedsTheUser(t *testing.T) {
	f := newFixture(t)
	id := f.create("https://api.anthropic.com")
	asked := ""
	answer := false
	f.broker.confirm = func(reason string) bool { asked = reason; return answer }
	res, text := f.do("POST", "/v1/credentials/reveal", "session", nil, fmt.Sprintf(`{"ids":[%q]}`, id))
	if res.StatusCode != 403 || strings.Contains(text, secret) || !strings.Contains(asked, "1 Xum credentials") {
		t.Fatalf("%d %s, asked %q", res.StatusCode, text, asked)
	}
	answer = true
	if res, text := f.do("POST", "/v1/credentials/reveal", "session", nil, fmt.Sprintf(`{"ids":[%q]}`, id)); res.StatusCode != 200 || !strings.Contains(text, secret) {
		t.Fatalf("%d %s", res.StatusCode, text)
	}
	asked = ""
	if res, _ := f.do("POST", "/v1/credentials/reveal", "session", nil, `{"ids":["xumcred_`+strings.Repeat("0", 32)+`"]}`); res.StatusCode != 409 || asked != "" {
		t.Fatalf("a missing credential: %d, asked %q", res.StatusCode, asked)
	}
}

func TestPruneKeepsWhatCanStillBeInUse(t *testing.T) {
	f := newFixture(t)
	add := func(owner string) string {
		return f.store(fmt.Sprintf(`{"value":"v","label":"l","owner":%q,"origins":["https://a.test"],"headers":["authorization"]}`, owner))
	}
	old, kept, other := add("home"), add("home"), add("another home")
	f.broker.now = func() time.Time { return time.Now().Add(unusedFor + time.Hour) }
	f.broker.created = func() time.Time { return time.Now().Add(unusedFor) }
	recent := add("home")
	if _, text := f.do("POST", "/v1/credentials/prune", "session", nil, fmt.Sprintf(`{"owner":"home","keep":[%q]}`, kept)); strings.TrimSpace(text) != `{"removed":1}` {
		t.Fatalf("answer %s", text)
	}
	left, _ := f.broker.store.List()
	for id, want := range map[string]bool{old: false, kept: true, other: true, recent: true} {
		if got := strings.Contains(strings.Join(left, " "), id); got != want {
			t.Errorf("%s left %v, want %v", id, got, want)
		}
	}
}
