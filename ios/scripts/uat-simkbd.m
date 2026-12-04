// Turns a booted simulator's hardware keyboard on or off (Simulator's I/O > Keyboard > Connect
// Hardware Keyboard). With it on, iOS shows no software keyboard, so keyboard UI tests see nothing.
// CoreSimulator has a setter but no getter for this.
// usage: uat-simkbd <udid> <0|1>   (1 = hardware keyboard, 0 = software keyboard)
#import <Foundation/Foundation.h>
#import <objc/message.h>
#include <dlfcn.h>

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 3) { fprintf(stderr, "usage: uat-simkbd <udid> <0|1>\n"); return 2; }
        dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW);
        NSError *err = nil;
        NSString *dev = [NSString stringWithFormat:@"%s", getenv("DEVELOPER_DIR") ?: "/Applications/Xcode.app/Contents/Developer"];
        id ctx = ((id (*)(id, SEL, NSString *, NSError **))objc_msgSend)(NSClassFromString(@"SimServiceContext"),
            sel_registerName("sharedServiceContextForDeveloperDir:error:"), dev, &err);
        id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(ctx, sel_registerName("defaultDeviceSetWithError:"), &err);
        NSDictionary *byUDID = ((id (*)(id, SEL))objc_msgSend)(set, sel_registerName("devicesByUDID"));
        id device = byUDID[[[NSUUID alloc] initWithUUIDString:[NSString stringWithUTF8String:argv[1]]]];
        if (!device) { fprintf(stderr, "device %s not found\n", argv[1]); return 1; }
        BOOL on = atoi(argv[2]) != 0;
        BOOL ok = ((BOOL (*)(id, SEL, BOOL, unsigned int, NSError **))objc_msgSend)(device,
            sel_registerName("setHardwareKeyboardEnabled:keyboardType:error:"), on, 0, &err);
        if (!ok) fprintf(stderr, "failed: %s\n", err.description.UTF8String);
        return ok ? 0 : 1;
    }
}
