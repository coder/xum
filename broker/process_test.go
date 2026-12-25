package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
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
	return startCommand(t, exec.Command(binary, args...))
}

func startCommand(t *testing.T, cmd *exec.Cmd) *process {
	t.Helper()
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
