package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// platformCommand runs the service, the commands that need an administrator, and the helper of a
// user whom the service serves. It returns false when this process must be the broker itself.
func platformCommand(args []string) (bool, error) {
	command := ""
	if len(args) > 0 {
		command = args[0]
	}
	switch command {
	case "service":
		return true, svc.Run(serviceName, brokerService{})
	case "install":
		return true, asAdministrator(install)
	case "allow-export":
		return true, asAdministrator(func() error { return allowExport(args[1:]) })
	}
	if sessionUser() != "" {
		return false, nil
	}
	flags := flag.NewFlagSet("", flag.ContinueOnError)
	audit := flags.String("audit", "", "")
	if err := flags.Parse(args); err != nil {
		return true, err
	}
	return relaySession(*audit)
}

func asAdministrator(command func() error) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("this command needs administrator rights")
	}
	return command()
}

// install copies this program to a folder that only administrators write, and makes it a service
// with an account of its own, which owns the stored credentials. Running it again updates the
// program and keeps them.
func install() error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	dir, err := installDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	program := filepath.Join(dir, "xum-credential-broker.exe")
	service, err := manager.OpenService(serviceName)
	if err == nil {
		err = stopService(service)
	} else if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		service, err = manager.CreateService(serviceName, program, mgr.Config{
			StartType: mgr.StartAutomatic,
			// Windows makes this account for the service. It has no password and is in no group of
			// administrators.
			ServiceStartName: `NT SERVICE\` + serviceName,
			SidType:          windows.SERVICE_SID_TYPE_UNRESTRICTED,
			DisplayName:      "Xum credential broker",
			Description:      "Keeps the provider keys of Xum away from the other programs that you run.",
		}, "service")
	}
	if err != nil {
		return err
	}
	defer service.Close()
	if err := limitService(service); err != nil {
		return err
	}
	if err := copySelf(program); err != nil {
		return err
	}
	if err := prepareStore(); err != nil {
		return err
	}
	if err := service.Start(); err != nil {
		return err
	}
	if err := waitFor(service, svc.Running); err != nil {
		return err
	}
	fmt.Printf("Installed %s. Restart Xum to move your keys into it.\n", program)
	return nil
}

func stopService(service *mgr.Service) error {
	if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return err
	}
	return waitFor(service, svc.Stopped)
}

func waitFor(service *mgr.Service, state svc.State) error {
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		status, err := service.Query()
		if err != nil || status.State == state {
			return err
		}
		if time.Now().After(deadline) || state == svc.Running && status.State == svc.Stopped {
			return fmt.Errorf("the service did not change its state (it is in state %d, exit code %d)", status.State, status.ServiceSpecificExitCode)
		}
	}
}

// limitService takes the rights from the service that Windows gives to every other one, such as to
// act as a client that connects to it, and starts it again after a crash.
func limitService(service *mgr.Service) error {
	// A list of strings that ends with an empty one.
	privileges, err := windows.UTF16FromString("SeChangeNotifyPrivilege")
	if err != nil {
		return err
	}
	privileges = append(privileges, 0)
	info := struct{ requiredPrivileges *uint16 }{&privileges[0]}
	if err := windows.ChangeServiceConfig2(service.Handle, windows.SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO, (*byte)(unsafe.Pointer(&info))); err != nil {
		return err
	}
	return service.SetRecoveryActions([]mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: time.Second},
		{Type: mgr.ServiceRestart, Delay: time.Minute},
	}, uint32((24 * time.Hour).Seconds()))
}

func copySelf(target string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	source, err := os.Open(self)
	if err != nil {
		return err
	}
	defer source.Close()
	file, err := os.CreateTemp(filepath.Dir(target), "new-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = io.Copy(file, source)
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	// Windows does not replace a program that still runs, but renames it. A later update removes it.
	leftovers, _ := filepath.Glob(target + ".old-*")
	for _, leftover := range leftovers {
		os.Remove(leftover)
	}
	old := target + ".old-" + randomHex(4)
	if err := os.Rename(target, old); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	defer os.Remove(old)
	return os.Rename(file.Name(), target)
}

// prepareStore makes the folder of the credentials, which users cannot even list.
func prepareStore() error {
	root, err := storeRoot()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	service, err := serviceSID()
	if err != nil {
		return err
	}
	descriptor, err := windows.SecurityDescriptorFromString(fmt.Sprintf("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;%s)", service))
	if err != nil {
		return err
	}
	access, _, err := descriptor.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(root, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, access, nil)
}

// allowExport lets one user move the credentials back to files once. The user is an argument,
// because the administrator who confirms can be somebody else.
func allowExport(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: allow-export <SID of the user whose keys should move>")
	}
	user, err := windows.StringToSid(args[0])
	if err != nil {
		return err
	}
	marker, err := exportMarker(user.String())
	if err != nil {
		return err
	}
	// A marker from before would keep its old time.
	os.Remove(marker)
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		return err
	}
	fmt.Printf("For the next %d minutes you can turn off the key storage in Xum's settings.\n", int(exportWindow.Minutes()))
	return nil
}
