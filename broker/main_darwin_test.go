package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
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

type process struct {
	t      *testing.T
	hello  Hello
	client *http.Client
	stdin  io.Closer
	cmd    *exec.Cmd
}

func start(t *testing.T, binary string, args ...string) *process {
	t.Helper()
	cmd := exec.Command(binary, args...)
	cmd.Env = append(os.Environ(), "GODEBUG=http2debug=2")
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	p := &process{t: t, stdin: stdin, cmd: cmd}
	line, _ := bufio.NewReader(stdout).ReadBytes('\n')
	if err := json.Unmarshal(line, &p.hello); err != nil {
		t.Fatalf("hello %q: %v", line, err)
	}
	p.client = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", p.hello.Socket)
	}}}
	return p
}

func (p *process) call(method, path string, header map[string]string, body string) (int, string) {
	p.t.Helper()
	req, _ := http.NewRequest(method, "http://broker"+path, strings.NewReader(body))
	req.Header.Set(headerToken, p.hello.Token)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := p.client.Do(req)
	if err != nil {
		p.t.Fatal(err)
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(text)
}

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
	if log, _ := os.ReadFile(audit); !strings.Contains(string(log), created.ID) || strings.Contains(string(log), secret) {
		t.Fatalf("audit %s", log)
	}
	if env, _ := exec.Command("ps", "eww", "-o", "command=", "-p", strconv.Itoa(second.cmd.Process.Pid)).Output(); strings.Contains(string(env), "GODEBUG") {
		t.Fatal("GODEBUG survived the restart")
	}
	if status, text := second.call("POST", "/v1/credentials/prune", nil, `{"owner":"","keep":[]}`); status != 200 || strings.TrimSpace(text) != `{"removed":0}` {
		t.Fatalf("prune %d %s", status, text)
	}
	if status, _ := second.call("DELETE", "/v1/credentials/"+created.ID, nil, ""); status != 204 {
		t.Fatalf("delete %d", status)
	}
	if status, _ := second.call("POST", "/v1/forward", map[string]string{headerTarget: up.URL, "X-Api-Key": created.ID}, ""); status != 409 {
		t.Fatalf("forward after delete %d", status)
	}
}
