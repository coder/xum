import LocalAuthentication

/// What `.deviceOwnerAuthentication` asks for on this device, so the text and icon name it.
enum DeviceAuth: Equatable {
    case faceID, touchID, opticID, passcode

    static func current() -> DeviceAuth {
        let context = LAContext()
        // biometryType is set only once canEvaluatePolicy ran.
        let enrolled = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        return DeviceAuth(biometry: context.biometryType, enrolled: enrolled)
    }

    /// Without enrolled biometry the policy asks for the passcode, whatever sensor the device has.
    init(biometry: LABiometryType, enrolled: Bool) {
        switch enrolled ? biometry : .none {
        case .faceID: self = .faceID
        case .touchID: self = .touchID
        case .opticID: self = .opticID
        default: self = .passcode
        }
    }

    /// Fits "Asks for …".
    var name: String {
        switch self {
        case .faceID: "Face ID"
        case .touchID: "Touch ID"
        case .opticID: "Optic ID"
        case .passcode: "your passcode"
        }
    }

    var systemImage: String {
        switch self {
        case .faceID: "faceid"
        case .touchID: "touchid"
        case .opticID: "opticid"
        case .passcode: "lock"
        }
    }

    var notConfirmed: String {
        switch self {
        case .passcode: "The passcode was not entered."
        default: "\(name) did not confirm."
        }
    }
}
