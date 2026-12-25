package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
)

// Folders that only root writes, also on NixOS. sudo can keep the PATH of the user, who could put
// another useradd first.
const adminPath = "/usr/sbin:/usr/bin:/sbin:/bin:/run/current-system/sw/bin"

// platformCommand runs the commands that need root. It returns false when args hold none.
func platformCommand(args []string) (bool, error) {
	if len(args) == 0 {
		return false, nil
	}
	commands := map[string]func([]string) error{"install": install, "allow-export": allowExport}
	command, ok := commands[args[0]]
	if !ok {
		return false, nil
	}
	if os.Getuid() != 0 {
		return true, errors.New("this command needs administrator rights (use sudo)")
	}
	os.Setenv("PATH", adminPath)
	// The installed program starts with the rights of its own user, also when root runs it.
	if err := syscall.Seteuid(0); err != nil {
		return true, err
	}
	return true, command(args[1:])
}

// install copies this program to a folder that only root writes, and makes it run as a system user
// that owns the stored credentials. Running it again updates the program and keeps them.
func install([]string) error {
	// Xum starts this with umask 077, which would close the folders to the users of the helper.
	syscall.Umask(0o022)
	account, err := user.Lookup(systemUser)
	if err != nil {
		out, err := exec.Command("useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", systemUser).CombinedOutput()
		if err != nil {
			return fmt.Errorf("could not create the system user %s: %v %s", systemUser, err, out)
		}
		if account, err = user.Lookup(systemUser); err != nil {
			return err
		}
	}
	uid, err := strconv.Atoi(account.Uid)
	if err != nil {
		return err
	}
	gid, err := strconv.Atoi(account.Gid)
	if err != nil {
		return err
	}
	if uid == 0 {
		return fmt.Errorf("the system user %s must not be root", systemUser)
	}
	if err := os.MkdirAll(storeRoot, 0o711); err != nil {
		return err
	}
	if err := os.Chown(storeRoot, uid, gid); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(installedPath), 0o755); err != nil {
		return err
	}
	if err := copySelf(installedPath, uid, gid); err != nil {
		return err
	}
	fmt.Printf("Installed %s. Restart Xum to move your keys into it.\n", installedPath)
	return nil
}

func copySelf(target string, uid, gid int) error {
	source, err := os.Open("/proc/self/exe")
	if err != nil {
		return err
	}
	defer source.Close()
	file, err := os.CreateTemp(filepath.Dir(target), ".xum-credential-broker-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = io.Copy(file, source); err == nil {
		err = file.Chown(uid, gid)
	}
	if err == nil {
		// Last, because a change of owner clears the setuid bit.
		err = file.Chmod(0o555 | os.ModeSetuid)
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), target)
}

// allowExport lets the user who ran sudo move the credentials back to files once.
func allowExport([]string) error {
	uid, err := strconv.Atoi(os.Getenv("SUDO_UID"))
	if err != nil {
		return errors.New("run this with sudo as the user whose keys should move")
	}
	marker := exportMarker(uid)
	os.Remove(marker)
	file, err := os.OpenFile(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	fmt.Printf("For the next %d minutes you can turn off the key storage in Xum's settings.\n", int(exportWindow.Minutes()))
	return file.Close()
}
