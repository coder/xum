package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestKeychainRoundTripAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	binary, keychain, audit := filepath.Join(dir, "broker"), filepath.Join(dir, "t.keychain-db"), filepath.Join(dir, "audit")
	for _, args := range [][]string{
		{"go", "build", "-o", binary, "."},
		{"security", "create-keychain", "-p", "test", keychain},
		{"security", "unlock-keychain", "-p", "test", keychain},
	} {
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", args, out)
		}
	}
	t.Cleanup(func() { exec.Command("security", "delete-keychain", keychain).Run() })
	got := make(chan string, 1)
	up := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got <- r.Header.Get("X-Api-Key") }))
	defer up.Close()

	first := start(t, binary, "-keychain", keychain)
	if first.hello.Protocol != protocolVersion || first.hello.Isolated || first.hello.Reason == "" {
		t.Fatalf("an ad-hoc build must not claim isolation: %+v", first.hello)
	}
	status, text := first.call("POST", "/v1/credentials", nil, `{"value":"`+secret+`","label":"k","origins":["`+up.URL+`"],"headers":["x-api-key"]}`)
	var created struct{ ID string }
	if json.Unmarshal([]byte(text), &created); status != 201 {
		t.Fatalf("create %d %s", status, text)
	}
	first.stdin.Close()
	exited := make(chan struct{})
	go func() { first.cmd.Wait(); close(exited) }()
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		t.Fatal("the broker outlived its parent")
	}
	if _, err := os.Stat(first.hello.Socket); !os.IsNotExist(err) {
		t.Fatal("the broker left its socket behind")
	}

	second := start(t, binary, "-keychain", keychain, "-audit", audit)
	if status, text := second.call("POST", "/v1/forward", map[string]string{headerTarget: up.URL, "X-Api-Key": created.ID}, ""); status != 200 {
		t.Fatalf("forward %d %s", status, text)
	}
	if key := <-got; key != secret {
		t.Fatalf("the provider got %q", key)
	}
	if env, _ := exec.Command("ps", "eww", "-o", "command=", "-p", strconv.Itoa(second.cmd.Process.Pid)).Output(); strings.Contains(string(env), "GODEBUG") {
		t.Fatal("GODEBUG survived the restart")
	}
	if status, text := second.call("POST", "/v1/credentials/prune", nil, `{"owner":"","keep":[]}`); status != 200 || strings.TrimSpace(text) != `{"removed":0}` {
		t.Fatalf("prune %d %s", status, text)
	}
	// The line follows the answer, and the connection takes the next request only after it.
	if log, _ := os.ReadFile(audit); !strings.Contains(string(log), created.ID) || strings.Contains(string(log), secret) {
		t.Fatalf("audit %s", log)
	}
	if status, _ := second.call("DELETE", "/v1/credentials/"+created.ID, nil, ""); status != 204 {
		t.Fatalf("delete %d", status)
	}
	if status, _ := second.call("POST", "/v1/forward", map[string]string{headerTarget: up.URL, "X-Api-Key": created.ID}, ""); status != 409 {
		t.Fatalf("forward after delete %d", status)
	}
}
