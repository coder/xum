package main

import (
	"errors"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/windows"
)

// Windows has no setuid programs. A service stands in for them: it runs as an account of its own,
// and starts one helper as that account for each Xum that asks (see service_windows.go).
const (
	serviceName  = "XumCredentialBroker"
	exportWindow = 5 * time.Minute
	// Tells a helper that the service started whose credentials it serves.
	sessionUserEnv = "XUM_CREDENTIAL_BROKER_USER_SID"
)

// Why the service did not take over this helper. relaySession sets it.
var serviceGap = errNotSetUp

var errNotSetUp = errors.New("the credential helper is not set up on this computer (run: xum credentials setup)")

// installDir is a folder that only administrators write. The store is in it too, and not in
// ProgramData, where any user could have prepared a folder with the same name.
func installDir() (string, error) {
	programs, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	return filepath.Join(programs, "Xum Credential Broker"), err
}

func storeRoot() (string, error) {
	dir, err := installDir()
	return filepath.Join(dir, "store"), err
}

// serviceSID is the account of the service. It exists once the service does.
func serviceSID() (*windows.SID, error) {
	sid, _, _, err := windows.LookupSID("", `NT SERVICE\`+serviceName)
	return sid, err
}

// sessionUser is the user whose credentials this helper serves, or "" outside the service.
func sessionUser() string {
	own, err := userOf(windows.GetCurrentProcessToken())
	if err != nil {
		return ""
	}
	// Anyone can set the variable, but only the service's own account can read the store.
	if service, err := serviceSID(); err != nil || service.String() != own {
		return ""
	}
	return os.Getenv(sessionUserEnv)
}

func isolationGap() string {
	if sessionUser() == "" {
		return serviceGap.Error()
	}
	return ""
}

func openStore(string) (Store, error) {
	if gap := isolationGap(); gap != "" {
		// The caller learns the reason from the hello line; every use of the store fails.
		return closedStore{errors.New(gap)}, nil
	}
	root, err := storeRoot()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(root, sessionUser())
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return fileStore{dir}, nil
}

func exportMarker(sid string) (string, error) {
	root, err := storeRoot()
	return filepath.Join(root, "allow-export-"+sid), err
}

const notConfirmed = "an administrator must allow this first (run: xum credentials allow-export)"

// confirmUser cannot show a dialog from a service, so an administrator confirms with
// `allow-export`. Only administrators and the service can write the marker.
func confirmUser(string) bool {
	marker, err := exportMarker(sessionUser())
	if err != nil {
		return false
	}
	info, err := os.Stat(marker)
	if err != nil {
		return false
	}
	// A marker that stays would allow a second export.
	return os.Remove(marker) == nil && time.Since(info.ModTime()) < exportWindow
}
