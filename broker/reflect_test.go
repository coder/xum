package main

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"testing/iotest"
)

const oddSecret = `rt/+"<&` + secret

// A token endpoint that repeats what it gets in its error, as many do with a wrong grant type.
func TestAnOAuthErrorNeverShowsAStoredValue(t *testing.T) {
	answers := map[string]func(http.ResponseWriter, url.Values){
		"JSON": func(w http.ResponseWriter, form url.Values) {
			w.WriteHeader(400)
			json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant", "error_description": fmt.Sprint("bad ", form), "debug": fmt.Sprint(form)})
		},
		"HTML in JSON": func(w http.ResponseWriter, form url.Values) {
			w.WriteHeader(400)
			json.NewEncoder(w).Encode(map[string]any{"error": "invalid_grant", "error_description": html.EscapeString(fmt.Sprint(form)), "error_uri": []any{map[string]string{"x": form.Encode()}}})
		},
		"JSON with escaped slashes": func(w http.ResponseWriter, form url.Values) {
			w.WriteHeader(400)
			text, _ := json.Marshal(fmt.Sprint(form))
			io.WriteString(w, `{"error":"invalid_grant","error_description":`+strings.ReplaceAll(string(text), "/", `\/`)+`}`)
		},
		"HTML": func(w http.ResponseWriter, form url.Values) {
			w.WriteHeader(500)
			io.WriteString(w, "<h1>invalid_grant</h1>"+html.EscapeString(fmt.Sprint(form)))
		},
		"a header": func(w http.ResponseWriter, form url.Values) {
			w.Header().Set("X-Debug", form.Encode())
			w.Header().Set("Location", "/login?"+form.Encode())
			w.WriteHeader(302)
			io.WriteString(w, "invalid_grant")
		},
	}
	for name, answer := range answers {
		f := newFixture(t)
		reached := false
		auth := upstream(t, func(w http.ResponseWriter, r *http.Request) { reached = true; r.ParseForm(); answer(w, r.PostForm) })
		value, _ := json.Marshal(oddSecret)
		refresh := f.store(fmt.Sprintf(`{"value":%s,"label":"r","exchange":[%q],"grants":{"refresh_token":"self"}}`, value, auth))
		send := func(body string) (int, string) {
			reached = false
			res, text := f.do("POST", "/v1/forward", "session", map[string]string{headerTarget: auth, headerExchange: "1", "Content-Type": "application/x-www-form-urlencoded"}, body)
			if shown := fmt.Sprint(text, res.Header); strings.Contains(shown, secret) {
				t.Errorf("%s, %.40s: the caller reads the token: %s", name, body, shown)
			}
			return res.StatusCode, text
		}
		if _, text := send("grant_type=refresh_token&refresh_token=" + refresh); !reached || !strings.Contains(text, "invalid_grant") {
			t.Errorf("%s: sent %v, answer %q", name, reached, text)
		}
		for _, body := range []string{
			"grant_type=" + refresh, "client_id=" + refresh, "scope=a+" + refresh, "refresh_token=x" + refresh, refresh + "=1",
			"refresh_token=" + refresh + "&refresh_token=" + refresh, "refresh_token=" + refresh + "&grant_type=x&grant_type=refresh_token",
		} {
			if status, _ := send(body); status != 403 || reached {
				t.Errorf("%s, %.40s: status %d, sent %v", name, body, status, reached)
			}
		}
	}
}

func TestAClientSecretObtainsNoTokenOnItsOwn(t *testing.T) {
	f := newFixture(t)
	auth := upstream(t, func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, `{"access_token":"new"}`) })
	id := f.store(fmt.Sprintf(`{"value":"s","label":"c","exchange":[%q]}`, auth))
	for _, try := range []struct {
		exchange, login, body string
		want                  int
	}{
		{"1", "", "grant_type=authorization_code&code=c&client_secret=" + id, 200},
		{"1", "client:" + id, "grant_type=authorization_code&code=c", 200},
		{"1", "", "grant_type=client_credentials&client_secret=" + id, 403},
		{"1", "client:" + id, "grant_type=client_credentials", 403},
		{"1", id + ":x", "grant_type=authorization_code", 403},
		// Without the exchange header, the broker would not look at the answer.
		{"", "client:" + id, "grant_type=client_credentials", 403},
	} {
		header := map[string]string{headerTarget: auth, headerExchange: try.exchange}
		if try.login != "" {
			header["Authorization"] = basicHeader(try.login)
		}
		if res, _ := f.do("POST", "/v1/forward", "session", header, try.body); res.StatusCode != try.want {
			t.Errorf("%+v: status %d", try, res.StatusCode)
		}
	}
}

// An MCP server names the endpoint for messages in its event stream, and can move with a redirect.
func TestFollowAddsOnlyTheRoutesThatTheServerNames(t *testing.T) {
	f := newFixture(t)
	up := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sse":
			w.Header().Set("Content-Type", "text/event-stream")
			if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
				w.Header().Set("Content-Encoding", "gzip")
				zip := gzip.NewWriter(w)
				defer zip.Close()
				io.WriteString(zip, "event: endpoint\ndata: /messages/?session=1\n\n")
				return
			}
			for _, part := range []string{": hi\n\nevent: end", "point\r\ndata: /messages/?session=1", "\r\n\r\n"} {
				io.WriteString(w, part)
				w.(http.Flusher).Flush()
			}
		case "/old":
			http.Redirect(w, r, "/new", 307)
		case "/away":
			http.Redirect(w, r, "https://other.test/users", 307)
		}
	})
	record := `{"value":%q,"label":"mcp","origins":[%q],"routes":["GET /sse","POST /old","POST /away"],"headers":["authorization"],"follow":%v}`
	for _, follow := range []bool{true, false} {
		id := f.store(fmt.Sprintf(record, secret, up, follow))
		send := func(request string) int {
			method, path, _ := strings.Cut(request, " ")
			res, _ := f.do(method, "/v1/forward", "session", map[string]string{headerTarget: up + path, "Authorization": "Bearer " + id}, "")
			return res.StatusCode
		}
		for _, request := range []string{"POST /messages/?session=1", "POST /new", "POST /users"} {
			if status := send(request); status != 403 {
				t.Errorf("%s before the server named it: %d", request, status)
			}
		}
		send("GET /sse")
		send("POST /old")
		send("POST /away")
		named := map[bool]int{true: 200, false: 403}[follow]
		for request, want := range map[string]int{
			"POST /messages/?session=1": named, "POST /new": named,
			"GET /messages/": 403, "DELETE /new": 403, "POST /users": 403, "POST /messages/x": 403,
		} {
			if status := send(request); status != want {
				t.Errorf("follow %v, %s: %d", follow, request, status)
			}
		}
	}
}

// The event-stream format of the HTML standard, one byte at a time as a slow server sends it.
func TestEndpointEventInEverySpelling(t *testing.T) {
	for stream, want := range map[string]string{
		"event: endpoint\ndata: /m\n\n":                                             "/m",
		"event:endpoint\r\ndata:/m\r\n\r\n":                                         "/m",
		"event: endpoint\rdata: /m\r\r":                                             "/m",
		"\ufeffevent: endpoint\ndata: /m\n\n":                                       "/m",
		"event: endpoint\nid: 1\nretry: 5\ndata: /m\n\n":                            "/m",
		"data: /m\nevent: endpoint\n\n":                                             "/m",
		": hi\n\nevent: message\ndata: /no\n\n\nevent: endpoint\n: x\ndata: /m\n\n": "/m",
		"event: other\nevent: endpoint\ndata: /m\n\n":                               "/m",
		// Not complete, or another event, which a client does not take for the endpoint either.
		"event: endpoint\ndata: /m\n":                               "",
		"event: endpoint\n\ndata: /m\n\n":                           "",
		"event: endpoints\ndata: /m\n\n":                            "",
		"data: event: endpoint\ndata: data: /m\n\n":                 "",
		"data: {\"text\":\"\\nevent: endpoint\\ndata: /m\\n\"}\n\n": "",
	} {
		got := ""
		reader := &endpointReader{ReadCloser: io.NopCloser(iotest.OneByteReader(strings.NewReader(stream))), found: func(data string) { got = data }}
		if text, err := io.ReadAll(reader); err != nil || string(text) != stream || got != want {
			t.Errorf("%q: found %q, passed on %q, %v", stream, got, text, err)
		}
	}
}
