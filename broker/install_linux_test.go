package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// Installs the helper on this machine, so it runs only where that is wanted (a CI runner or a
// container): sudo env XUM_TEST_INSTALL=1 go test -run TestInstalledHelper .
func TestInstalledHelperKeepsKeysFromItsUser(t *testing.T) {
	if os.Getenv("XUM_TEST_INSTALL") != "1" {
		t.Skip("set XUM_TEST_INSTALL=1 to install the helper on this machine")
	}
	const user = 1500
	// As Xum starts it.
	syscall.Umask(0o077)
	binary := os.Getenv("XUM_TEST_BINARY")
	if binary == "" {
		binary = filepath.Join(t.TempDir(), "helper")
		if out, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	admin := func(args ...string) {
		t.Helper()
		cmd := exec.Command(args[0], args[1:]...)
		cmd.Env = append(os.Environ(), fmt.Sprintf("SUDO_UID=%d", user))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %v %s", args, err, out)
		}
	}
	asUser := func(args ...string) *exec.Cmd {
		cmd := exec.Command(args[0], args[1:]...)
		cmd.Dir = "/"
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: user, Gid: user}}
		return cmd
	}
	t.Setenv("TMPDIR", "/tmp")
	planted, path := t.TempDir(), os.Getenv("PATH")
	os.WriteFile(filepath.Join(planted, "useradd"), []byte("#!/bin/sh\ntouch "+planted+"/ran\nexec /usr/sbin/useradd \"$@\"\n"), 0o755)
	os.Setenv("PATH", planted+":"+path)
	admin(binary, "install")
	os.Setenv("PATH", path)
	if _, err := os.Stat(filepath.Join(planted, "ran")); err == nil {
		t.Error("the setup ran a program from the PATH of the user")
	}

	got := ""
	up := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = r.Header.Get("X-Api-Key") }))
	defer up.Close()
	first := startCommand(t, asUser(installedPath))
	if !first.hello.Isolated {
		t.Fatalf("not isolated: %s", first.hello.Reason)
	}
	_, text := first.call("POST", "/v1/credentials", nil, `{"value":"`+secret+`","label":"k","origins":["`+up.URL+`"],"headers":["x-api-key"]}`)
	var created struct{ ID string }
	if json.Unmarshal([]byte(text), &created); created.ID == "" {
		t.Fatal(text)
	}
	first.stdin.Close()
	first.cmd.Wait()

	// An update of the helper keeps the keys.
	admin(binary, "install")
	helper := startCommand(t, asUser(installedPath))
	if status, text := helper.call("POST", "/v1/forward", map[string]string{headerTarget: up.URL, "X-Api-Key": created.ID}, ""); status != 200 || got != secret {
		t.Fatalf("forward %d %s, the server got %q", status, text, got)
	}

	proc := fmt.Sprintf("/proc/%d/", helper.cmd.Process.Pid)
	store := fmt.Sprintf("%s/%d", storeRoot, user)
	for _, attack := range []string{
		"ls " + store, "cat " + store + "/" + created.ID, "head -c1 " + proc + "mem", "cat " + proc + "environ", "cat " + proc + "maps",
		"echo x >> " + installedPath, "rm -f " + installedPath, "echo x > " + exportMarker(user),
		installedPath + " -audit " + store + "/" + created.ID + " < /dev/null", installedPath + " install", installedPath + " allow-export",
	} {
		if out, err := asUser("sh", "-c", attack).CombinedOutput(); err == nil || strings.Contains(string(out), secret) {
			t.Errorf("allowed: %s: %s", attack, out)
		}
	}

	export := func(route string) int {
		status, _ := helper.call("POST", "/v1/credentials/"+route, nil, `{"ids":["`+created.ID+`"]}`)
		return status
	}
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 403 || reveal != 403 {
		t.Fatalf("export without an administrator: %d, %d", allow, reveal)
	}
	admin(installedPath, "allow-export")
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 204 || reveal != 200 {
		t.Fatalf("export with an administrator: %d, %d", allow, reveal)
	}
	if allow, reveal := export("allow-reveal"), export("reveal"); allow != 403 || reveal != 403 {
		t.Fatalf("a second export: %d, %d", allow, reveal)
	}
}
