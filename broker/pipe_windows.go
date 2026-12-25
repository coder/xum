package main

import (
	"errors"
	"net"
	"os"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Read and write, without the right to serve other clients under the same name, which GENERIC_WRITE
// includes.
const pipeClientRights = windows.FILE_GENERIC_READ | windows.FILE_WRITE_DATA | windows.FILE_WRITE_EA | windows.FILE_WRITE_ATTRIBUTES

type pipeConn struct{ *os.File }

type pipeAddr string

func (pipeAddr) Network() string  { return "pipe" }
func (a pipeAddr) String() string { return string(a) }

func (c pipeConn) LocalAddr() net.Addr  { return pipeAddr(c.Name()) }
func (c pipeConn) RemoteAddr() net.Addr { return pipeAddr(c.Name()) }

// Read returns a timeout as a net.Error, which the error of a file is not. The HTTP server ends its
// own read between two requests with a timeout, and takes any other error for a client that left.
func (c pipeConn) Read(p []byte) (int, error) {
	n, err := c.File.Read(p)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		err = os.ErrDeadlineExceeded
	}
	return n, err
}

// pipeListener serves a named pipe, which is what Node connects to on Windows.
type pipeListener struct {
	path     string
	security *windows.SecurityAttributes
	// next waits for a client. There always is one, or a client would find no pipe.
	next windows.Handle
	// Windows writes to it while next waits, so it must not move with a stack.
	waiting windows.Overlapped
	closed  windows.Handle
}

// listenPipe fails when the name exists: another program could have taken it first.
func listenPipe(path, sddl string) (*pipeListener, error) {
	descriptor, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	l := &pipeListener{path: path, security: &windows.SecurityAttributes{SecurityDescriptor: descriptor}}
	l.security.Length = uint32(unsafe.Sizeof(*l.security))
	if l.closed, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		return nil, err
	}
	if l.waiting.HEvent, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		return nil, err
	}
	l.next, err = l.create(windows.FILE_FLAG_FIRST_PIPE_INSTANCE)
	return l, err
}

func (l *pipeListener) create(flags uint32) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(l.path)
	if err != nil {
		return 0, err
	}
	const buffer = 64 << 10
	return windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED|flags,
		windows.PIPE_TYPE_BYTE|windows.PIPE_REJECT_REMOTE_CLIENTS, windows.PIPE_UNLIMITED_INSTANCES, buffer, buffer, 0, l.security)
}

func (l *pipeListener) Accept() (net.Conn, error) {
	for {
		err := l.connect()
		if errors.Is(err, net.ErrClosed) {
			windows.CloseHandle(l.next)
			return nil, err
		}
		client := l.next
		next, createErr := l.create(0)
		if createErr != nil {
			return nil, createErr
		}
		l.next = next
		if err == nil {
			return pipeConn{os.NewFile(uintptr(client), l.path)}, nil
		}
		// The client left before it was served.
		windows.CloseHandle(client)
	}
}

func (l *pipeListener) connect() error {
	if err := windows.ResetEvent(l.waiting.HEvent); err != nil {
		return err
	}
	switch err := windows.ConnectNamedPipe(l.next, &l.waiting); err {
	case nil, windows.ERROR_PIPE_CONNECTED:
		return nil
	case windows.ERROR_IO_PENDING:
	default:
		return err
	}
	first, err := windows.WaitForMultipleObjects([]windows.Handle{l.closed, l.waiting.HEvent}, false, windows.INFINITE)
	if err != nil {
		return err
	}
	var none uint32
	if first == windows.WAIT_OBJECT_0 {
		windows.CancelIoEx(l.next, &l.waiting)
		windows.GetOverlappedResult(l.next, &l.waiting, &none, true)
		return net.ErrClosed
	}
	return windows.GetOverlappedResult(l.next, &l.waiting, &none, true)
}

func (l *pipeListener) Close() error   { return windows.SetEvent(l.closed) }
func (l *pipeListener) Addr() net.Addr { return pipeAddr(l.path) }

// dialPipe connects without letting the server act as this user, only see who it is.
func dialPipe(path string) (pipeConn, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return pipeConn{}, err
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		handle, err := windows.CreateFile(name, pipeClientRights, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err == nil {
			return pipeConn{os.NewFile(uintptr(handle), path)}, nil
		}
		if err != windows.ERROR_PIPE_BUSY || time.Now().After(deadline) {
			return pipeConn{}, err
		}
	}
}

func (c pipeConn) control(f func(windows.Handle) error) error {
	raw, err := c.SyscallConn()
	if err != nil {
		return err
	}
	var inner error
	if err := raw.Control(func(fd uintptr) { inner = f(windows.Handle(fd)) }); err != nil {
		return err
	}
	return inner
}

// serverSID names who created the pipe. Only an administrator can create an object that belongs to
// somebody else.
func (c pipeConn) serverSID() (sid string, err error) {
	err = c.control(func(pipe windows.Handle) error {
		descriptor, err := windows.GetSecurityInfo(pipe, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
		if err != nil {
			return err
		}
		owner, _, err := descriptor.Owner()
		if err == nil {
			sid = owner.String()
		}
		return err
	})
	return sid, err
}

var impersonateNamedPipeClient = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

// clientSID names the user at the other end. Windows refuses before the first read from the pipe.
func (c pipeConn) clientSID() (sid string, err error) {
	err = c.control(func(pipe windows.Handle) error {
		// The impersonation belongs to the thread.
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		if ok, _, err := impersonateNamedPipeClient.Call(uintptr(pipe)); ok == 0 {
			return err
		}
		var token windows.Token
		err := windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token)
		if back := windows.RevertToSelf(); back != nil {
			// This thread would go on as the client.
			panic(back)
		}
		if err != nil {
			return err
		}
		defer token.Close()
		sid, err = userOf(token)
		return err
	})
	return sid, err
}

func userOf(token windows.Token) (string, error) {
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String(), nil
}
