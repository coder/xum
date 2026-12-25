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
	asked, answer := "", false
	f.broker.confirm = func(reason string) bool { asked = reason; return answer }
	post := func(route, id string) (int, string) {
		res, text := f.do("POST", "/v1/credentials/"+route, "session", nil, fmt.Sprintf(`{"ids":[%q]}`, id))
		return res.StatusCode, text
	}
	if status, text := post("allow-reveal", id); status != 403 || strings.Contains(text, secret) || !strings.Contains(asked, "1 Xum credentials") {
		t.Fatalf("%d %s, asked %q", status, text, asked)
	}
	if status, text := post("reveal", id); status != 403 || strings.Contains(text, secret) {
		t.Fatalf("after a refusal: %d %s", status, text)
	}
	// A refresh while the dialog is open.
	f.broker.confirm = func(string) bool {
		return f.broker.update(id, func(record *Record) { record.Value = "rotated" }) == nil
	}
	if status, text := post("allow-reveal", id); status != 204 {
		t.Fatalf("%d %s", status, text)
	}
	if status, _ := post("reveal", f.create("https://api.openai.com")); status != 403 {
		t.Fatalf("a credential that the user was not asked about: %d", status)
	}
	if status, _ := post("allow-reveal", id); status != 204 {
		t.Fatal(status)
	}
	if status, text := post("reveal", id); status != 200 || !strings.Contains(text, "rotated") {
		t.Fatalf("%d %s", status, text)
	}
	if status, _ := post("reveal", id); status != 403 {
		t.Fatalf("a second reveal: %d", status)
	}
	post("allow-reveal", id)
	f.broker.now = func() time.Time { return time.Now().Add(revealWithin + time.Second) }
	if status, _ := post("reveal", id); status != 403 {
		t.Fatalf("a late reveal: %d", status)
	}
	f.broker.confirm = func(string) bool { t.Error("asked about a missing credential"); return true }
	if status, _ := post("allow-reveal", "xumcred_"+strings.Repeat("0", 32)); status != 409 {
		t.Fatalf("a missing credential: %d", status)
	}
}

func TestPruneKeepsWhatCanStillBeInUse(t *testing.T) {
	f := newFixture(t)
	start := time.Now()
	add := func(owner string) string {
		return f.store(fmt.Sprintf(`{"value":"v","label":"l","owner":%q,"origins":["https://a.test"],"headers":["authorization"]}`, owner))
	}
	pruneAt := func(days int, keep ...string) {
		t.Helper()
		f.broker.now = func() time.Time { return start.Add(time.Duration(days) * 24 * time.Hour) }
		if res, text := f.do("POST", "/v1/credentials/prune", "session", nil, fmt.Sprintf(`{"owner":"home","keep":["%s"]}`, strings.Join(keep, `","`))); res.StatusCode != 200 {
			t.Fatal(text)
		}
	}
	expect := func(when string, want map[string]bool) {
		t.Helper()
		left, _ := f.broker.store.List()
		for id, want := range want {
			if got := strings.Contains(strings.Join(left, " "), id); got != want {
				t.Errorf("%s: %s left %v, want %v", when, id, got, want)
			}
		}
	}
	unused, used, other := add("home"), add("home"), add("another home")
	pruneAt(0, used)
	pruneAt(29, used)
	expect("before the limit", map[string]bool{unused: true, used: true, other: true})
	// A config file that could not be read once: a long used credential must survive it.
	pruneAt(31)
	expect("after the limit", map[string]bool{unused: false, used: true, other: true})
	pruneAt(32, used)
	pruneAt(62)
	expect("a second bad read a month later", map[string]bool{used: true})
	pruneAt(93)
	expect("without a reference for a month", map[string]bool{used: false, other: true})
}
