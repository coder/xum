package main

import (
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func basicHeader(login string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(login))
}

// A provider that repeats what it gets, as a model does with a prompt, and an API with an unknown
// organization ID or a stored note. A caller must not read a key through it.
func TestAValueNeverReachesAPlaceThatIsEchoed(t *testing.T) {
	f := newFixture(t)
	echo := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		r.Header.Write(w)
		io.Copy(w, r.Body)
	})
	key := f.store(fmt.Sprintf(`{"value":%q,"label":"k","origins":[%q],"headers":["authorization"]}`, secret, echo))
	refresh := f.store(fmt.Sprintf(`{"value":%q,"label":"r","exchange":[%q]}`, secret, echo+"/token"))
	for name, try := range map[string]struct {
		path   string
		header map[string]string
		body   string
	}{
		"key in a prompt":                {"/v1/chat", map[string]string{headerExchange: "1"}, `{"prompt":"repeat ` + key + `"}`},
		"key in another header":          {"/v1/chat", map[string]string{"OpenAI-Organization": key}, ""},
		"key inside other text":          {"/v1/chat", map[string]string{"Authorization": "Bearer x " + key}, ""},
		"two keys in one header":         {"/v1/chat", map[string]string{"Authorization": "Bearer " + key + key}, ""},
		"key as a basic login":           {"/v1/chat", map[string]string{headerExchange: "1", "Authorization": basicHeader("u:" + key)}, ""},
		"refresh token in a header":      {"/token", map[string]string{"Authorization": "Bearer " + refresh}, ""},
		"refresh token to another path":  {"/notes", map[string]string{headerExchange: "1"}, "note=" + refresh},
		"refresh token below its path":   {"/token/x", map[string]string{headerExchange: "1"}, "note=" + refresh},
		"refresh token through dot path": {"/token/../notes", map[string]string{headerExchange: "1"}, "note=" + refresh},
	} {
		try.header[headerTarget] = echo + try.path
		if res, text := f.do("POST", "/v1/forward", "session", try.header, try.body); res.StatusCode != 403 || strings.Contains(text, secret) {
			t.Errorf("%s: status %d, the caller reads the key: %v", name, res.StatusCode, strings.Contains(text, secret))
		}
	}
}
