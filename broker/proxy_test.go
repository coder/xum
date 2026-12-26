package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
)

const secret = "synthetic-key-value"

type memoryStore struct {
	mu      sync.Mutex
	records map[string]Record
}

func (m *memoryStore) Get(id string) (Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	record, ok := m.records[id]
	if !ok {
		return Record{}, errNotFound
	}
	return record, nil
}
func (m *memoryStore) Put(id string, r Record) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.records[id] = r
	return nil
}
func (m *memoryStore) Delete(id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.records, id)
	return nil
}

func (m *memoryStore) List() ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Collect(maps.Keys(m.records)), nil
}

type fixture struct {
	t      *testing.T
	url    string
	broker *Broker
	// auditLog ends the broker first: it writes a line after the caller has the answer.
	auditLog func() string
}

func newFixture(t *testing.T) *fixture {
	audit := &bytes.Buffer{}
	broker := NewBroker(&memoryStore{records: map[string]Record{}}, "session", &Audit{out: audit}, newTransport())
	server := httptest.NewServer(broker)
	t.Cleanup(server.Close)
	return &fixture{t, server.URL, broker, func() string {
		server.Close()
		return audit.String()
	}}
}

func (f *fixture) do(method, path, token string, header map[string]string, body string) (*http.Response, string) {
	f.t.Helper()
	req, _ := http.NewRequest(method, f.url+path, strings.NewReader(body))
	req.Header.Set(headerToken, token)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	defer res.Body.Close()
	text, _ := io.ReadAll(res.Body)
	return res, string(text)
}

func (f *fixture) create(origin string) string {
	f.t.Helper()
	res, text := f.do("POST", "/v1/credentials", "session", nil,
		fmt.Sprintf(`{"value":%q,"label":"Anthropic key","origins":[%q],"headers":["X-Api-Key","authorization"]}`, secret, origin))
	var out struct{ ID string }
	if json.Unmarshal([]byte(text), &out); res.StatusCode != 201 || out.ID == "" {
		f.t.Fatalf("create: %d %s", res.StatusCode, text)
	}
	return out.ID
}

func upstream(t *testing.T, handler http.HandlerFunc) string {
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server.URL
}

func TestForwardSwapsPlaceholderForBoundOrigin(t *testing.T) {
	f := newFixture(t)
	var got http.Header
	var uri, body string
	up := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		got, uri = r.Header.Clone(), r.RequestURI
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.WriteHeader(202)
	})
	id := f.create(up)
	res, _ := f.do("POST", "/v1/forward", "session", map[string]string{
		headerTarget: up + "/v1/messages?a=1;b=2", "X-Api-Key": id, "Authorization": "Bearer " + id,
	}, "body mentions "+id)
	if res.StatusCode != 202 || got.Get("X-Api-Key") != secret || got.Get("Authorization") != "Bearer "+secret {
		t.Fatalf("status %d, headers %v", res.StatusCode, got)
	}
	if uri != "/v1/messages?a=1;b=2" || body != "body mentions "+id {
		t.Fatalf("uri %q body %q", uri, body)
	}
	if got.Get(headerToken) != "" || got.Get(headerTarget) != "" {
		t.Fatal("broker headers reached the provider")
	}
	if log := f.auditLog(); strings.Contains(log, secret) || !strings.Contains(log, id) || strings.Contains(log, "a=1") {
		t.Fatalf("audit log: %s", log)
	}
}

func TestForwardRefusesOtherOrigins(t *testing.T) {
	f := newFixture(t)
	reached := false
	other := upstream(t, func(http.ResponseWriter, *http.Request) { reached = true })
	id := f.create("https://api.anthropic.com")
	port := other[strings.LastIndex(other, ":"):]
	for _, target := range []string{other, "http://api.anthropic.com", "https://api.anthropic.com:8443",
		"https://api.anthropic.com.evil.test", "http://api.anthropic.com@127.0.0.1" + port} {
		res, text := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: target, "X-Api-Key": id}, "")
		if res.StatusCode != 403 && res.StatusCode != 400 {
			t.Errorf("%s: %d %s", target, res.StatusCode, text)
		}
		if strings.Contains(text, secret) {
			t.Errorf("%s: the answer holds the key", target)
		}
	}
	if reached {
		t.Fatal("the request reached an unapproved server")
	}
}

func TestForwardDoesNotFollowRedirects(t *testing.T) {
	f := newFixture(t)
	reached := false
	evil := upstream(t, func(http.ResponseWriter, *http.Request) { reached = true })
	up := upstream(t, func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, evil, 307) })
	res, _ := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: up, "X-Api-Key": f.create(up)}, "")
	if res.StatusCode != 307 || reached {
		t.Fatalf("status %d, redirect followed: %v", res.StatusCode, reached)
	}
}

func TestRoutesLimitWhereACredentialGoes(t *testing.T) {
	f := newFixture(t)
	reached := ""
	up := upstream(t, func(_ http.ResponseWriter, r *http.Request) { reached = r.Method + " " + r.RequestURI })
	id := f.store(fmt.Sprintf(`{"value":%q,"label":"key","origins":[%q],"routes":["POST /v1/responses","GET /v1/models","POST /ai/*","POST /my%%20proxy/v1/messages","POST /my%%20proxy/models/*"],"headers":["authorization"]}`, secret, up))
	for request, want := range map[string]int{
		"POST /v1/responses": 200, "POST /v1/responses?x=/files": 200, "GET /v1/models?limit=9": 200, "POST /my%20proxy/v1/messages": 200,
		"POST /my%20proxy/models/gemini-3:generateContent": 200, "POST /my%20proxy/models/%2e%2e/files": 403, "POST /my%20proxy/models/../files": 403, "POST /my%20proxy/models/": 403,
		"POST /ai/openai/v1/responses": 200, "POST /ai/models/gemini-3:streamGenerateContent?alt=sse": 200,
		"GET /v1/responses": 403, "DELETE /v1/models": 403, "DELETE /v1/models/ft-1": 403, "GET /v1/responses/r1": 403, "GET /v1/files": 403,
		"POST /v1/responses/": 403, "POST /v1//responses": 403, "POST /v1/%72esponses": 403, "POST /v1/files/../responses": 403,
		"GET /ai/x": 403, "POST /ai": 403, "POST /aix": 403, "POST /": 403, "POST ": 403,
		"POST /ai/../v1/files": 403, "POST /ai/%2e%2e/v1/files": 403, "POST /ai/..%2fv1/files": 403, "POST /ai/%252e%252e/v1/files": 403,
		"POST /ai//v1/files": 403, "POST /ai/./x": 403, `POST /ai/..%5cv1/files`: 403, "POST /ai/..;/v1/files": 403,
	} {
		reached = ""
		method, path, _ := strings.Cut(request, " ")
		res, _ := f.do(method, "/v1/forward", "session", map[string]string{headerTarget: up + path, "Authorization": "Bearer " + id}, "")
		if res.StatusCode != want || (want == 200) != (reached == request) {
			t.Errorf("%s: status %d, the server got %q", request, res.StatusCode, reached)
		}
	}
}

func TestRefusesTrace(t *testing.T) {
	f := newFixture(t)
	reached := false
	up := upstream(t, func(http.ResponseWriter, *http.Request) { reached = true })
	res, _ := f.do("TRACE", "/v1/forward", "session", map[string]string{headerTarget: up, "X-Api-Key": f.create(up)}, "")
	if res.StatusCode != 405 || reached {
		t.Fatalf("status %d, sent %v", res.StatusCode, reached)
	}
}

func TestEveryRouteNeedsTheSessionToken(t *testing.T) {
	f := newFixture(t)
	for _, route := range [][2]string{{"POST", "/v1/forward"}, {"POST", "/v1/credentials"}, {"DELETE", "/v1/credentials/x"}} {
		if res, _ := f.do(route[0], route[1], "wrong", nil, "{}"); res.StatusCode != 401 {
			t.Errorf("%v: %d", route, res.StatusCode)
		}
	}
}

type corruptStore struct{ *memoryStore }

func (c corruptStore) Get(id string) (Record, error) {
	record, err := c.memoryStore.Get(id)
	record.Value += "x"
	return record, err
}

func TestCreateChecksTheStoredCopy(t *testing.T) {
	f := newFixture(t)
	store := &memoryStore{records: map[string]Record{}}
	f.broker.store = corruptStore{store}
	res, _ := f.do("POST", "/v1/credentials", "session", nil, `{"value":"`+secret+`","origins":["https://api.openai.com"],"headers":["x-api-key"]}`)
	if res.StatusCode != 503 || len(store.records) != 0 {
		t.Fatalf("status %d, %d records left", res.StatusCode, len(store.records))
	}
}

func TestDelete(t *testing.T) {
	f := newFixture(t)
	id := f.create("https://api.openai.com")
	f.do("DELETE", "/v1/credentials/"+id, "session", nil, "")
	if _, err := f.broker.store.Get(id); err != errNotFound {
		t.Fatalf("after the delete: %v", err)
	}
}

func TestStreamsAnswersAsTheyArrive(t *testing.T) {
	f := newFixture(t)
	release := make(chan struct{})
	up := upstream(t, func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "data: one\n")
		w.(http.Flusher).Flush()
		<-release
	})
	defer close(release)
	req, _ := http.NewRequest("POST", f.url+"/v1/forward", nil)
	req.Header.Set(headerToken, "session")
	req.Header.Set(headerTarget, up)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if line, _ := bufio.NewReader(res.Body).ReadString('\n'); line != "data: one\n" {
		t.Fatalf("first chunk %q", line)
	}
}

func TestUpgradesWebSockets(t *testing.T) {
	f := newFixture(t)
	auth := make(chan string, 1)
	up := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		auth <- r.Header.Get("Authorization")
		conn, buf, _ := http.NewResponseController(w).Hijack()
		defer conn.Close()
		buf.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		buf.Flush()
		line, _ := buf.ReadString('\n')
		buf.WriteString("echo " + line)
		buf.Flush()
	})
	id := f.create(up)
	conn, err := net.Dial("tcp", strings.TrimPrefix(f.url, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "GET /v1/forward HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n%s: session\r\n%s: %s\r\nAuthorization: Bearer %s\r\n\r\n", headerToken, headerTarget, up, id)
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, nil)
	if err != nil || res.StatusCode != 101 {
		t.Fatalf("upgrade: %v %v", res, err)
	}
	io.WriteString(conn, "hi\n")
	if line, _ := reader.ReadString('\n'); line != "echo hi\n" {
		t.Fatalf("got %q", line)
	}
	if got := <-auth; got != "Bearer "+secret {
		t.Fatalf("authorization %q", got)
	}
}

func TestHTTPSUsesAProxyThatIsSetOnlyForHTTP(t *testing.T) {
	// Go reads the proxy variables once, so the request runs in a process of its own.
	if os.Getenv("XUM_TEST_PROXY_CHILD") == "1" {
		useHTTPProxyForHTTPS()
		newFixture(t).do("POST", "/v1/forward", "session", map[string]string{headerTarget: "https://provider.test/v1"}, "")
		return
	}
	proxied := make(chan string, 1)
	proxy := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		proxied <- r.Method + " " + r.Host
		w.WriteHeader(502)
	})
	child := exec.Command(os.Args[0], "-test.run=^"+t.Name()+"$")
	child.Env = append(cleanEnv([]string{"HOME=" + os.Getenv("HOME"), "http_proxy=" + proxy}), "XUM_TEST_PROXY_CHILD=1")
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	select {
	case got := <-proxied:
		if got != "CONNECT provider.test:443" {
			t.Fatal(got)
		}
	default:
		t.Fatal("the request did not go through the proxy")
	}
}
