package main

/*
#cgo CFLAGS: -Wno-deprecated-declarations
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <Security/Security.h>
#include <stdlib.h>

static SecKeychainRef xum_keychain = NULL;

static OSStatus xum_open(const char *path) {
	// A dialog would block a server that nobody watches: a locked keychain must be an error.
	SecKeychainSetUserInteractionAllowed(false);
	return path[0] == 0 ? errSecSuccess : SecKeychainOpen(path, &xum_keychain);
}

static CFMutableDictionaryRef xum_item(const char *account) {
	CFMutableDictionaryRef q = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFStringRef name = CFStringCreateWithCString(NULL, account, kCFStringEncodingUTF8);
	CFDictionarySetValue(q, kSecClass, kSecClassGenericPassword);
	CFDictionarySetValue(q, kSecAttrService, CFSTR("com.coder.xum.credentials"));
	CFDictionarySetValue(q, kSecAttrAccount, name);
	CFRelease(name);
	return q;
}

static CFMutableDictionaryRef xum_search(const char *account) {
	CFMutableDictionaryRef q = xum_item(account);
	if (xum_keychain != NULL) {
		CFArrayRef list = CFArrayCreate(NULL, (const void **)&xum_keychain, 1, &kCFTypeArrayCallBacks);
		CFDictionarySetValue(q, kSecMatchSearchList, list);
		CFRelease(list);
	}
	return q;
}

static OSStatus xum_put(const char *account, const void *bytes, long length) {
	CFMutableDictionaryRef q = xum_item(account);
	CFDataRef data = CFDataCreate(NULL, bytes, length);
	CFDictionarySetValue(q, kSecValueData, data);
	CFDictionarySetValue(q, kSecAttrLabel, CFSTR("Xum credential"));
	if (xum_keychain != NULL) CFDictionarySetValue(q, kSecUseKeychain, xum_keychain);
	OSStatus status = SecItemAdd(q, NULL);
	CFRelease(data);
	CFRelease(q);
	return status;
}

static OSStatus xum_update(const char *account, const void *bytes, long length) {
	CFMutableDictionaryRef q = xum_search(account);
	CFDataRef data = CFDataCreate(NULL, bytes, length);
	const void *key = kSecValueData, *value = data;
	CFDictionaryRef change = CFDictionaryCreate(NULL, &key, &value, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	OSStatus status = SecItemUpdate(q, change);
	CFRelease(change);
	CFRelease(data);
	CFRelease(q);
	return status;
}

static OSStatus xum_get(const char *account, CFDataRef *out) {
	CFMutableDictionaryRef q = xum_search(account);
	CFDictionarySetValue(q, kSecReturnData, kCFBooleanTrue);
	OSStatus status = SecItemCopyMatching(q, (CFTypeRef *)out);
	CFRelease(q);
	return status;
}

// The account names of all items, one per line.
static OSStatus xum_list(CFStringRef *out) {
	CFMutableDictionaryRef q = xum_search("");
	CFDictionaryRemoveValue(q, kSecAttrAccount);
	CFDictionarySetValue(q, kSecMatchLimit, kSecMatchLimitAll);
	CFDictionarySetValue(q, kSecReturnAttributes, kCFBooleanTrue);
	CFArrayRef items = NULL;
	OSStatus status = SecItemCopyMatching(q, (CFTypeRef *)&items);
	CFRelease(q);
	if (status != errSecSuccess) return status;
	CFMutableStringRef names = CFStringCreateMutable(NULL, 0);
	for (CFIndex i = 0; i < CFArrayGetCount(items); i++) {
		CFStringRef name = CFDictionaryGetValue(CFArrayGetValueAtIndex(items, i), kSecAttrAccount);
		if (name == NULL) continue;
		CFStringAppend(names, name);
		CFStringAppend(names, CFSTR("\n"));
	}
	CFRelease(items);
	*out = names;
	return errSecSuccess;
}

static OSStatus xum_delete(const char *account) {
	CFMutableDictionaryRef q = xum_search(account);
	OSStatus status = SecItemDelete(q);
	CFRelease(q);
	return status;
}

enum { XUM_ISOLATED, XUM_UNKNOWN, XUM_NO_TEAM, XUM_NO_RUNTIME, XUM_ENTITLED };

// The keychain grants an item to a signature. Without a team that grant ends with each build, and
// without the hardened runtime another program can load code into this one.
static int xum_signature(void) {
	SecCodeRef code = NULL;
	SecStaticCodeRef file = NULL;
	CFDictionaryRef info = NULL;
	int result = XUM_UNKNOWN;
	if (SecCodeCopySelf(kSecCSDefaultFlags, &code) == errSecSuccess &&
		SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &file) == errSecSuccess &&
		SecCodeCopySigningInformation(file, kSecCSSigningInformation, &info) == errSecSuccess) {
		uint32_t flags = 0;
		CFNumberRef number = CFDictionaryGetValue(info, kSecCodeInfoFlags);
		if (number != NULL) CFNumberGetValue(number, kCFNumberSInt32Type, &flags);
		CFDictionaryRef entitlements = CFDictionaryGetValue(info, kSecCodeInfoEntitlementsDict);
		if (CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier) == NULL) result = XUM_NO_TEAM;
		else if ((flags & kSecCodeSignatureRuntime) == 0) result = XUM_NO_RUNTIME;
		else if (entitlements != NULL && CFDictionaryGetCount(entitlements) > 0) result = XUM_ENTITLED;
		else result = XUM_ISOLATED;
	}
	if (info != NULL) CFRelease(info);
	if (file != NULL) CFRelease(file);
	if (code != NULL) CFRelease(code);
	return result;
}
*/
import "C"

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unsafe"
)

type keychainStore struct{}

func openStore(path string) (Store, error) {
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))
	if status := C.xum_open(name); status != C.errSecSuccess {
		return nil, keychainError(status)
	}
	return keychainStore{}, nil
}

func (keychainStore) Get(id string) (Record, error) {
	account := C.CString(id)
	defer C.free(unsafe.Pointer(account))
	var data C.CFDataRef
	if status := C.xum_get(account, &data); status != C.errSecSuccess {
		return Record{}, keychainError(status)
	}
	defer C.CFRelease(C.CFTypeRef(data))
	var record Record
	raw := C.GoBytes(unsafe.Pointer(C.CFDataGetBytePtr(data)), C.int(C.CFDataGetLength(data)))
	return record, json.Unmarshal(raw, &record)
}

func (keychainStore) Put(id string, record Record) error {
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	account := C.CString(id)
	defer C.free(unsafe.Pointer(account))
	// An update keeps the item, so a crash leaves the old value or the new one, never none.
	status := C.xum_update(account, unsafe.Pointer(&raw[0]), C.long(len(raw)))
	if status == C.errSecItemNotFound {
		status = C.xum_put(account, unsafe.Pointer(&raw[0]), C.long(len(raw)))
	}
	return keychainError(status)
}

func (keychainStore) Delete(id string) error {
	account := C.CString(id)
	defer C.free(unsafe.Pointer(account))
	return keychainError(C.xum_delete(account))
}

func (keychainStore) List() ([]string, error) {
	var names C.CFStringRef
	if err := keychainError(C.xum_list(&names)); err != nil {
		if errors.Is(err, errNotFound) {
			return nil, nil
		}
		return nil, err
	}
	defer C.CFRelease(C.CFTypeRef(names))
	size := C.CFStringGetMaximumSizeForEncoding(C.CFStringGetLength(names), C.kCFStringEncodingUTF8) + 1
	buffer := (*C.char)(C.malloc(C.size_t(size)))
	defer C.free(unsafe.Pointer(buffer))
	if C.CFStringGetCString(names, buffer, size, C.kCFStringEncodingUTF8) == 0 {
		return nil, errors.New("the keychain gave an unreadable name")
	}
	return strings.Fields(C.GoString(buffer)), nil
}

func keychainError(status C.OSStatus) error {
	switch status {
	case C.errSecSuccess:
		return nil
	case C.errSecItemNotFound:
		return errNotFound
	case C.errSecInteractionNotAllowed:
		return fmt.Errorf("the keychain is locked")
	case C.errSecAuthFailed:
		return fmt.Errorf("the keychain refused this build of the broker")
	default:
		return fmt.Errorf("keychain error %d", int(status))
	}
}

func isolationGap() string {
	return map[C.int]string{
		C.XUM_ISOLATED:   "",
		C.XUM_UNKNOWN:    "the broker cannot read its own signature",
		C.XUM_NO_TEAM:    "this build of the broker is not signed by a team",
		C.XUM_NO_RUNTIME: "this build of the broker has no hardened runtime",
		C.XUM_ENTITLED:   "this build of the broker has entitlements that weaken it",
	}[C.xum_signature()]
}
