package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const servicePipe = `\\.\pipe\xum-credential-broker`

// sessionRequest is the one line that a user's helper sends to the service. The answer is the output
// of the helper that the service starts: the hello line, then the audit log.
type sessionRequest struct {
	Env []string `json:"env"`
}

type brokerService struct{}

func (brokerService) Execute(_ []string, requests <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	listener, err := listenForSessions()
	if err != nil {
		return true, 1
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serveSession(conn.(pipeConn))
		}
	}()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case <-stopped:
			return true, 2
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				status <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				// The helpers end with this process, because their stdin closes.
				return false, 0
			}
		}
	}
}

func listenForSessions() (net.Listener, error) {
	own, err := userOf(windows.GetCurrentProcessToken())
	if err != nil {
		return nil, err
	}
	// Every user who signed in can connect. The owner proves to them that this is the service.
	return listenPipe(servicePipe, fmt.Sprintf("O:%[1]sD:P(A;;FA;;;%[1]s)(A;;%#[2]x;;;AU)", own, pipeClientRights))
}

// serveSession runs a helper for the user at the other end, until one of the two ends.
func serveSession(conn pipeConn) {
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	line, err := bufio.NewReader(io.LimitReader(conn, 64<<10)).ReadBytes('\n')
	if err != nil {
		return
	}
	var request sessionRequest
	if json.Unmarshal(line, &request) != nil {
		return
	}
	user, err := conn.clientSID()
	if err != nil {
		return
	}
	self, err := os.Executable()
	if err != nil {
		return
	}
	helper := exec.Command(self, "-audit", auditToStdout)
	helper.Env = append(cleanEnv(request.Env), sessionUserEnv+"="+user)
	// Not the pipe itself, which the helper would then hold open.
	helper.Stdout = struct{ io.Writer }{conn}
	stdin, err := helper.StdinPipe()
	if err != nil || helper.Start() != nil {
		return
	}
	go func() {
		conn.SetReadDeadline(time.Time{})
		io.Copy(io.Discard, conn)
		stdin.Close()
	}()
	helper.Wait()
}

// relaySession asks the service for a helper that runs as its account, and passes on what that one
// prints. It returns false when the service cannot serve this user.
func relaySession(auditPath string) (bool, error) {
	conn, err := dialService()
	if err != nil {
		serviceGap = err
		return false, nil
	}
	defer conn.Close()
	var audit io.Writer = io.Discard
	if auditPath != "" {
		// Here and not in the service, which must not write to a path that a user picks.
		file, err := os.OpenFile(auditPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return true, err
		}
		defer file.Close()
		audit = file
	}
	if err := json.NewEncoder(conn).Encode(sessionRequest{Env: cleanEnv(os.Environ())}); err != nil {
		return true, err
	}
	go func() {
		// Stdin closes when the Xum process ends, however it ends.
		io.Copy(io.Discard, os.Stdin)
		conn.Close()
	}()
	output := bufio.NewReader(conn)
	hello, err := output.ReadBytes('\n')
	if err != nil {
		return true, errors.New("the credential service did not start a helper")
	}
	if _, err := os.Stdout.Write(hello); err != nil {
		return true, err
	}
	io.Copy(audit, output)
	// A full disk ends the log, not the session.
	io.Copy(io.Discard, output)
	return true, nil
}

func dialService() (pipeConn, error) {
	conn, err := dialPipe(servicePipe)
	if errors.Is(err, os.ErrNotExist) {
		return conn, errNotSetUp
	}
	if err != nil {
		return conn, fmt.Errorf("the credential service does not answer: %w", err)
	}
	service, err := serviceSID()
	if err == nil {
		var server string
		if server, err = conn.serverSID(); err == nil && server == service.String() {
			return conn, nil
		}
	}
	conn.Close()
	return conn, errors.New("another program answers in place of the credential service")
}

const auditToStdout = "-"

func openAudit(path string) (*os.File, error) {
	if path == auditToStdout {
		return os.Stdout, nil
	}
	return os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
}

// listenForCaller opens a pipe that only the user of this helper can reach. That user can also serve
// clients under its name, because Node opens a pipe only with that right, and gains nothing: such a
// program can already read the memory of the user's Xum.
func listenForCaller() (net.Listener, string, func(), error) {
	own, err := userOf(windows.GetCurrentProcessToken())
	if err != nil {
		return nil, "", func() {}, err
	}
	user := sessionUser()
	if user == "" {
		user = own
	}
	path := servicePipe + "-" + randomHex(16)
	listener, err := listenPipe(path, fmt.Sprintf("D:P(A;;FA;;;%s)(A;;GRGW;;;%s)", own, user))
	if err != nil {
		return nil, "", func() {}, err
	}
	return listener, path, func() {}, nil
}

// dropCallerEnv has nothing to do: the service picks the environment of the helper that has a store.
func dropCallerEnv() error { return nil }

// disableCoreDumps has nothing to do: Go turns off the crash reports of Windows.
func disableCoreDumps() error { return nil }

// hideMemory has nothing to do: the processes of the service's account are closed to other users.
func hideMemory() error { return nil }
