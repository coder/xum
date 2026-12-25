package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc/mgr"
)

func dialHelper(socket string) (net.Conn, error) { return dialPipe(socket) }

var (
	advapi32              = windows.NewLazySystemDLL("advapi32.dll")
	createRestrictedToken = advapi32.NewProc("CreateRestrictedToken")
	logonUser             = advapi32.NewProc("LogonUserW")
)

// Installs the helper as a service on this machine, so it runs only where that is wanted (a CI
// runner), as an administrator, with XUM_TEST_INSTALL=1.
func TestInstalledHelperKeepsKeysFromItsUser(t *testing.T) {
	if os.Getenv("XUM_TEST_INSTALL") != "1" {
		t.Skip("set XUM_TEST_INSTALL=1 to install the helper on this machine")
	}
	binary := filepath.Join(t.TempDir(), "helper.exe")
	admin(t, "go", "build", "-o", binary, ".")
	admin(t, binary, "install")
	dir, err := installDir()
	if err != nil {
		t.Fatal(err)
	}
	// Xum starts this one: a user cannot replace it.
	installed := filepath.Join(dir, "xum-credential-broker.exe")
	token := everydayToken(t)
	user, err := userOf(token)
	if err != nil {
		t.Fatal(err)
	}
	asUser := func(args ...string) *exec.Cmd {
		cmd := exec.Command(args[0], args[1:]...)
		cmd.SysProcAttr = &syscall.SysProcAttr{Token: syscall.Token(token)}
		return cmd
	}

	var mu sync.Mutex
	got := ""
	up := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		got = r.Header.Get("X-Api-Key")
	}))
	defer up.Close()
	first := startCommand(t, asUser(installed))
	if !first.hello.Isolated {
		t.Fatalf("not isolated: %s", first.hello.Reason)
	}
	_, text := first.call("POST", "/v1/credentials", nil, `{"value":"`+secret+`","label":"k","origins":["`+up.URL+`"],"headers":["x-api-key"]}`)
	var created struct{ ID string }
	if json.Unmarshal([]byte(text), &created); created.ID == "" {
		t.Fatal(text)
	}

	// An update of the helper ends the sessions and keeps the keys.
	admin(t, binary, "install")
	first.cmd.Wait()
	audit := filepath.Join(t.TempDir(), "audit.jsonl")
	helper := startCommand(t, asUser(installed, "-audit", audit))
	forward := map[string]string{headerTarget: up.URL, "X-Api-Key": created.ID}
	if status, text := helper.call("POST", "/v1/forward", forward, ""); status != 200 || got != secret {
		t.Fatalf("forward %d %s, the server got %q", status, text, got)
	}
	eventually(t, "the audit log", func() bool {
		log, _ := os.ReadFile(audit)
		return strings.Contains(string(log), created.ID) && !strings.Contains(string(log), secret)
	})

	t.Run("Node clients", func(t *testing.T) {
		// libuv asks for more rights on a pipe than dialPipe. Each of the 10 connections is used
		// again and again.
		script := `const http = require("node:http");
			const [socketPath, token, target, key] = process.argv.slice(1);
			const headers = { "x-xum-broker-token": token, "x-xum-broker-target": target, "x-api-key": key };
			const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });
			const send = () => new Promise((resolve, reject) => http.request({ socketPath, path: "/v1/forward", headers, agent },
				(res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); }).on("error", reject).end());
			Promise.all(Array.from({ length: 40 }, send)).then((all) => console.log(all.filter((status) => status === 200).length)).finally(() => agent.destroy());`
		out, err := asUser("node", "-e", script, helper.hello.Socket, helper.hello.Token, up.URL, created.ID).CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != "40" {
			t.Fatalf("%v %s", err, out)
		}
	})
	t.Run("attacks by the user", func(t *testing.T) {
		attack(t, token, user, created.ID)
		for _, args := range [][]string{{"allow-export", user}, {"install"}, {"-audit", storePath(t, user, created.ID)}} {
			if out, err := asUser(append([]string{installed}, args...)...).CombinedOutput(); err == nil {
				t.Errorf("allowed: %q: %s", args, out)
			}
		}
	})
	t.Run("another user", func(t *testing.T) { otherUser(t, helper, forward) })

	export := func(route string) int {
		status, _ := helper.call("POST", "/v1/credentials/"+route, nil, `{"ids":["`+created.ID+`"]}`)
		return status
	}
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 403 || reveal != 403 {
		t.Fatalf("export without an administrator: %d, %d", allow, reveal)
	}
	admin(t, installed, "allow-export", user)
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 204 || reveal != 200 {
		t.Fatalf("export with an administrator: %d, %d", allow, reveal)
	}
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 403 || reveal != 403 {
		t.Fatalf("a second export: %d, %d", allow, reveal)
	}

	children := childrenOf(t, servicePID(t))
	if len(children) != 1 {
		t.Fatalf("%d helpers run for one session", len(children))
	}
	helper.stdin.Close()
	helper.cmd.Wait()
	eventually(t, "the end of the session's helper", func() bool { return len(childrenOf(t, servicePID(t))) == 0 })
}

// attack tries what a program of the user can do without administrator rights.
func attack(t *testing.T, token windows.Token, user, id string) {
	dir, err := installDir()
	if err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(dir, "xum-credential-broker.exe")
	service := servicePID(t)
	helpers := childrenOf(t, service)
	if len(helpers) != 1 {
		t.Fatalf("%d helpers", len(helpers))
	}
	open := func(path string, access uint32) error {
		name, _ := windows.UTF16PtrFromString(path)
		handle, err := windows.CreateFile(name, access, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
		if err == nil {
			windows.CloseHandle(handle)
		}
		return err
	}
	attacks := map[string]func() error{
		"list the store":         func() error { _, err := os.ReadDir(storePath(t)); return err },
		"list the user's store":  func() error { _, err := os.ReadDir(storePath(t, user)); return err },
		"read the key":           func() error { _, err := os.ReadFile(storePath(t, user, id)); return err },
		"allow an export":        func() error { return os.WriteFile(storePath(t, "allow-export-"+user), nil, 0o600) },
		"change the program":     func() error { return open(program, windows.FILE_WRITE_DATA) },
		"delete the program":     func() error { return os.Remove(program) },
		"rename the program":     func() error { return os.Rename(program, program+".x") },
		"rename the folder":      func() error { return os.Rename(dir, dir+".x") },
		"add a library":          func() error { return os.WriteFile(filepath.Join(dir, "version.dll"), nil, 0o600) },
		"open the store's rules": func() error { return open(storePath(t), windows.WRITE_DAC) },
		"open the folder rules":  func() error { return open(dir, windows.WRITE_DAC) },
		"open the program rules": func() error { return open(program, windows.WRITE_DAC) },
		"take the program":       func() error { return open(program, windows.WRITE_OWNER) },
		"serve the pipe too": func() error {
			listener, err := (&pipeListener{path: servicePipe}).create(0)
			if err == nil {
				windows.CloseHandle(listener)
			}
			return err
		},
	}
	for name, pid := range map[string]uint32{"service": service, "helper": helpers[0]} {
		for right, access := range map[string]uint32{
			"read the memory": windows.PROCESS_VM_READ, "write the memory": windows.PROCESS_VM_WRITE, "copy handles": windows.PROCESS_DUP_HANDLE,
			"start a thread": windows.PROCESS_CREATE_THREAD, "open the rules": windows.WRITE_DAC,
		} {
			attacks[right+" of the "+name] = func() error {
				handle, err := windows.OpenProcess(access, false, pid)
				if err == nil {
					windows.CloseHandle(handle)
				}
				return err
			}
		}
	}
	for name, access := range map[string]uint32{"stop": windows.SERVICE_STOP, "configure": windows.SERVICE_CHANGE_CONFIG, "open the rules of": windows.WRITE_DAC} {
		attacks[name+" the service"] = func() error { return openService(access) }
	}
	for name, try := range attacks {
		if err := impersonating(t, token, try); !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The same calls work for the administrator who runs the test, so they test the right thing.
	if err := errors.Join(open(program, windows.WRITE_DAC), openService(windows.SERVICE_STOP), attacks["list the store"]()); err != nil {
		t.Errorf("as an administrator: %v", err)
	}
}

// otherUser asks for the first user's key as somebody else who works on the same computer.
func otherUser(t *testing.T, victim *process, forward map[string]string) {
	const name, password = "xum-other-user", "Xum-9f3a!27c"
	exec.Command("net", "user", name, "/delete").Run()
	admin(t, "net", "user", name, password, "/add")
	t.Cleanup(func() { exec.Command("net", "user", name, "/delete").Run() })
	var token windows.Token
	const logonNetwork = 3
	utf16 := func(s string) uintptr { p, _ := windows.UTF16PtrFromString(s); return uintptr(unsafe.Pointer(p)) }
	if ok, _, err := logonUser.Call(utf16(name), utf16("."), utf16(password), logonNetwork, 0, uintptr(unsafe.Pointer(&token))); ok == 0 {
		t.Fatal(err)
	}
	defer token.Close()

	err := impersonating(t, token, func() error { conn, err := dialPipe(victim.hello.Socket); conn.Close(); return err })
	if !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		t.Errorf("another user reached the pipe: %v", err)
	}
	var control pipeConn
	if err := impersonating(t, token, func() (err error) { control, err = dialPipe(servicePipe); return err }); err != nil {
		t.Fatal(err)
	}
	defer control.Close()
	json.NewEncoder(control).Encode(sessionRequest{})
	line, err := bufio.NewReader(control).ReadBytes('\n')
	own := &process{t: t}
	if err != nil || json.Unmarshal(line, &own.hello) != nil || !own.hello.Isolated {
		t.Fatalf("no session: %v %s", err, line)
	}
	own.client = &http.Client{Transport: &http.Transport{Dial: func(string, string) (conn net.Conn, err error) {
		err = impersonating(t, token, func() (err error) { conn, err = dialPipe(own.hello.Socket); return err })
		return conn, err
	}}}
	if status, text := own.call("POST", "/v1/forward", forward, ""); status == 200 {
		t.Errorf("another user used the key: %d %s", status, text)
	}
}

func admin(t *testing.T, args ...string) {
	t.Helper()
	if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
		t.Fatalf("%v: %v %s", args, err, out)
	}
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("no sign of %s", what)
		}
	}
}

func storePath(t *testing.T, names ...string) string {
	t.Helper()
	root, err := storeRoot()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(append([]string{root}, names...)...)
}

// everydayToken is what Windows gives to the programs of an administrator who did not confirm a
// prompt: the same user, without the administrator's groups and rights.
func everydayToken(t *testing.T) windows.Token {
	t.Helper()
	const disableMaxPrivilege, luaToken = 0x1, 0x4
	var own, limited windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &own); err != nil {
		t.Fatal(err)
	}
	defer own.Close()
	if ok, _, err := createRestrictedToken.Call(uintptr(own), disableMaxPrivilege|luaToken, 0, 0, 0, 0, 0, 0, uintptr(unsafe.Pointer(&limited))); ok == 0 {
		t.Fatal(err)
	}
	t.Cleanup(func() { limited.Close() })
	medium, err := windows.CreateWellKnownSid(windows.WinMediumLabelSid)
	if err != nil {
		t.Fatal(err)
	}
	label := windows.Tokenmandatorylabel{Label: windows.SIDAndAttributes{Sid: medium, Attributes: windows.SE_GROUP_INTEGRITY}}
	if err := windows.SetTokenInformation(limited, windows.TokenIntegrityLevel, (*byte)(unsafe.Pointer(&label)), label.Size()); err != nil {
		t.Fatal(err)
	}
	return limited
}

func impersonating(t *testing.T, token windows.Token, f func() error) error {
	t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var copied windows.Token
	if err := windows.DuplicateTokenEx(token, windows.TOKEN_QUERY|windows.TOKEN_IMPERSONATE, nil, windows.SecurityImpersonation, windows.TokenImpersonation, &copied); err != nil {
		t.Fatal(err)
	}
	defer copied.Close()
	if err := windows.SetThreadToken(nil, copied); err != nil {
		t.Fatal(err)
	}
	err := f()
	if back := windows.RevertToSelf(); back != nil {
		panic(back)
	}
	return err
}

func openService(access uint32) error {
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return err
	}
	defer windows.CloseServiceHandle(manager)
	name, _ := windows.UTF16PtrFromString(serviceName)
	service, err := windows.OpenService(manager, name, access)
	if err == nil {
		windows.CloseServiceHandle(service)
	}
	return err
}

func servicePID(t *testing.T) uint32 {
	t.Helper()
	manager, err := mgr.Connect()
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(serviceName)
	if err != nil {
		t.Fatal(err)
	}
	defer service.Close()
	status, err := service.Query()
	if err != nil {
		t.Fatal(err)
	}
	return status.ProcessId
}

func childrenOf(t *testing.T, parent uint32) (children []uint32) {
	t.Helper()
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ParentProcessID == parent {
			children = append(children, entry.ProcessID)
		}
	}
	return children
}
