package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework LocalAuthentication
#import <LocalAuthentication/LocalAuthentication.h>
#include <stdlib.h>

// Shows the system's Touch ID or password dialog, which another program cannot answer.
static int xum_confirm(const char *reason) {
	LAContext *context = [LAContext new];
	NSString *text = [NSString stringWithUTF8String:reason];
	if (![context canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:nil]) return 0;
	dispatch_semaphore_t done = dispatch_semaphore_create(0);
	__block int confirmed = 0;
	[context evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:text reply:^(BOOL success, NSError *error) {
		confirmed = success ? 1 : 0;
		dispatch_semaphore_signal(done);
	}];
	dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
	return confirmed;
}
*/
import "C"

import "unsafe"

const notConfirmed = "the request was not confirmed on this Mac"

func confirmUser(reason string) bool {
	text := C.CString(reason)
	defer C.free(unsafe.Pointer(text))
	return C.xum_confirm(text) == 1
}
