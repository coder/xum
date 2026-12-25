// The Xum credential broker: holds provider credentials and adds them to requests on their way
// out, so the Xum process and the commands it runs only ever see placeholders.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const protocolVersion = 1

// Hello is the one line the broker prints on stdout once it listens.
type Hello struct {
	Protocol int    `json:"protocol"`
	Socket   string `json:"socket"`
	Token    string `json:"token"`
	// Isolated is false when another program of the same user could read the stored values.
	Isolated bool   `json:"isolated"`
	Reason   string `json:"reason,omitempty"`
}

// The program that starts the broker picks its environment, and may be hostile: GODEBUG can log
// request headers and SSL_CERT_FILE can add a certificate authority.
var allowedEnv = []string{"HOME", "USER", "TMPDIR", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"}

func cleanEnv(environ []string) []string {
	kept := []string{}
	for _, entry := range environ {
		name, _, _ := strings.Cut(entry, "=")
		if slices.Contains(allowedEnv, name) {
			kept = append(kept, entry)
		}
	}
	return kept
}

func run() error {
	if kept := cleanEnv(os.Environ()); len(kept) != len(os.Environ()) {
		self, err := os.Executable()
		if err != nil {
			return err
		}
		// The Go runtime reads GODEBUG before main, so only a new process image drops it.
		return syscall.Exec(self, os.Args, kept)
	}
	if err := disableCoreDumps(); err != nil {
		return err
	}
	keychain := flag.String("keychain", "", "keychain file (default: the login keychain)")
	auditPath := flag.String("audit", "", "file that gets one JSON line for each use of a credential")
	flag.Parse()

	store, err := openStore(*keychain)
	if err != nil {
		return err
	}
	var audit *Audit
	if *auditPath != "" {
		file, err := os.OpenFile(*auditPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		defer file.Close()
		audit = &Audit{out: file}
	}

	// MkdirTemp creates the folder with mode 0700, so only this user reaches the socket.
	dir, err := os.MkdirTemp("", "xum-broker-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	token := randomHex(32)
	server := &http.Server{
		Handler:           NewBroker(store, token, audit, newTransport()),
		ReadHeaderTimeout: 30 * time.Second,
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()

	reason := isolationGap()
	if err := json.NewEncoder(os.Stdout).Encode(Hello{protocolVersion, socket, token, reason == "", reason}); err != nil {
		return err
	}

	// Stdin closes when the Xum process ends, however it ends.
	parentGone := make(chan struct{})
	go func() {
		io.Copy(io.Discard, os.Stdin)
		close(parentGone)
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	select {
	case err := <-served:
		return err
	case <-parentGone:
	case <-stop:
	}
	return server.Close()
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "xum-credential-broker:", err)
		os.Exit(1)
	}
}
