import LocalAuthentication
import Testing
@testable import Xum

/// Issue #8286: the app said Face ID on Touch ID devices.
struct DeviceAuthTests {
    @Test func theEnrolledSensorIsTheOneNamed() {
        #expect(DeviceAuth(biometry: .touchID, enrolled: true) == .touchID)
        #expect(DeviceAuth(biometry: .faceID, enrolled: true) == .faceID)
        #expect(DeviceAuth(biometry: .opticID, enrolled: true) == .opticID)
    }

    @Test func withoutEnrolledBiometryThePasscodeIsAsked() {
        #expect(DeviceAuth(biometry: .faceID, enrolled: false) == .passcode)
        #expect(DeviceAuth(biometry: .touchID, enrolled: false) == .passcode)
        #expect(DeviceAuth(biometry: .none, enrolled: true) == .passcode)
    }
}
