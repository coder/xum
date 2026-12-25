package main

import (
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

// An MCP server chooses some addresses itself: the first event of an SSE stream names the endpoint
// for messages, and a redirect can name another path. A program that uses the credential cannot
// change what the server answers there.

const maxNamedRoutes = 32

func (b *Broker) routesNamed(id string) []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.named[id]
}

// readable asks for a stream without compression, so that follow can read it.
func readable(header http.Header, method string, records map[string]Record) {
	for _, record := range records {
		if record.Follow && method == http.MethodGet {
			header.Set("Accept-Encoding", "identity")
		}
	}
}

// follow remembers the routes that an answer names, for the credentials of the request that allow it.
func (b *Broker) follow(res *http.Response, call forwardCall) {
	var ids []string
	for id, record := range call.records {
		if record.Follow {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return
	}
	name := func(method string, address *url.URL) {
		if originOf(address) == originOf(call.target) {
			b.addNamed(ids, method+" "+address.EscapedPath())
		}
	}
	if location, err := res.Location(); err == nil && res.StatusCode/100 == 3 {
		name(res.Request.Method, location)
	}
	if strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") && res.Request.Method == http.MethodGet {
		res.Body = &endpointReader{ReadCloser: res.Body, found: func(data string) {
			if address, err := call.target.Parse(data); err == nil {
				name(http.MethodPost, address)
			}
		}}
	}
}

func (b *Broker) addNamed(ids []string, route string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, id := range ids {
		if routes := b.named[id]; len(routes) < maxNamedRoutes && !slices.Contains(routes, route) {
			b.named[id] = append(slices.Clip(routes), route)
		}
	}
}

// endpointReader finds the endpoint at the start of a stream before the caller reads it.
type endpointReader struct {
	io.ReadCloser
	start []byte
	found func(data string)
}

func (e *endpointReader) Read(p []byte) (int, error) {
	n, err := e.ReadCloser.Read(p)
	if e.found == nil {
		return n, err
	}
	e.start = append(e.start, p[:n]...)
	data, ok := endpointIn(string(e.start))
	if ok {
		e.found(data)
	}
	if ok || len(e.start) > 16<<10 {
		e.start, e.found = nil, nil
	}
	return n, err
}

var lineEnds = strings.NewReplacer("\r\n", "\n", "\r", "\n")

// endpointIn returns the data of the first complete endpoint event, as an SSE client reads it.
func endpointIn(stream string) (string, bool) {
	events := strings.Split(lineEnds.Replace(strings.TrimPrefix(stream, "\ufeff")), "\n\n")
	// What follows the last empty line is not complete.
	for _, event := range events[:len(events)-1] {
		kind, data := "", []string{}
		for line := range strings.SplitSeq(event, "\n") {
			name, value, _ := strings.Cut(line, ":")
			switch value = strings.TrimPrefix(value, " "); name {
			case "event":
				kind = value
			case "data":
				data = append(data, value)
			}
		}
		if kind == "endpoint" && len(data) > 0 {
			return strings.Join(data, "\n"), true
		}
	}
	return "", false
}
