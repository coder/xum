package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"
)

// AuditEntry never holds a credential value, a query string or a body.
type AuditEntry struct {
	Time        string   `json:"time"`
	Credentials []string `json:"credentials"`
	Origin      string   `json:"origin"`
	Method      string   `json:"method"`
	Path        string   `json:"path"`
	Status      int      `json:"status,omitempty"`
	Refused     string   `json:"refused,omitempty"`
}

type Audit struct {
	mu  sync.Mutex
	out io.Writer
}

func (a *Audit) Write(entry AuditEntry) {
	if a == nil || len(entry.Credentials) == 0 {
		return
	}
	entry.Time = time.Now().UTC().Format(time.RFC3339)
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.out.Write(append(line, '\n'))
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(status int) {
	s.status = status
	s.ResponseWriter.WriteHeader(status)
}

// Unwrap keeps flushing and the WebSocket upgrade working through http.ResponseController.
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func contextWithTarget(r *http.Request, target *url.URL) context.Context {
	return context.WithValue(r.Context(), targetKey{}, target)
}
