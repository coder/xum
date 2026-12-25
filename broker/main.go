// The Xum credential broker: holds provider credentials and adds them to requests on their way
// out, so the Xum process and the commands it runs only ever see placeholders.
package main

import (
	"encoding/json"
	"errors"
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
var allowedEnv = []string{"HOME", "USER", "TMPDIR", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"}

// Marks the second start, so an environment that cannot be cleaned is an error and not a loop.
const cleanedMark = "XUM_CREDENTIAL_BROKER_CLEANED=1"

func cleanEnv(environ []string) []string {
	kept := []string{}
	for _, entry := range environ {
		name, _, _ := strings.Cut(entry, "=")
		// The Go runtime adds GOTRACEBACK=none to a setuid program.
		if slices.Contains(allowedEnv, name) || entry == cleanedMark || entry == "GOTRACEBACK=none" {
			kept = append(kept, entry)
		}
	}
	return kept
}

// useHTTPProxyForHTTPS sends https requests through a proxy that is set only for http, as Xum does
// for the requests that need no broker (EnvHttpProxyAgent of undici).
func useHTTPProxyForHTTPS() {
	if os.Getenv("HTTPS_PROXY") != "" || os.Getenv("https_proxy") != "" {
		return
	}
	for _, name := range []string{"http_proxy", "HTTP_PROXY"} {
		if proxy := os.Getenv(name); proxy != "" {
			os.Setenv("HTTPS_PROXY", proxy)
			return
		}
	}
}

func run() error {
	if handled, err := adminCommand(os.Args[1:]); handled {
		return err
	}
	if kept := cleanEnv(os.Environ()); len(kept) != len(os.Environ()) {
		if slices.Contains(kept, cleanedMark) {
			return errors.New("could not clean the environment")
		}
		self, err := os.Executable()
		if err != nil {
			return err
		}
		// The Go runtime reads GODEBUG before main, so only a new process image drops it.
		return syscall.Exec(self, os.Args, append(kept, cleanedMark))
	}
	useHTTPProxyForHTTPS()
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
		var file *os.File
		err := asCaller(func() (err error) {
			file, err = os.OpenFile(*auditPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
			return err
		})
		if err != nil {
			return err
		}
		defer file.Close()
		audit = &Audit{out: file}
	}

	// MkdirTemp creates the folder with mode 0700, so only the caller reaches the socket.
	var dir, socket string
	var listener net.Listener
	err = asCaller(func() (err error) {
		if dir, err = os.MkdirTemp("", "xum-broker-"); err != nil {
			return err
		}
		socket = filepath.Join(dir, "s")
		listener, err = net.Listen("unix", socket)
		return err
	})
	defer asCaller(func() error { return os.RemoveAll(dir) })
	if err != nil {
		return err
	}
	// After the last change of identity, because Linux then resets it.
	if err := hideMemory(); err != nil {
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
