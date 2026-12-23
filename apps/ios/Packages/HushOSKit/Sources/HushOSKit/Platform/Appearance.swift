import Foundation
#if canImport(UIKit)
import UIKit
#endif

/*
 * Settings › Appearance: light, dark, or as the phone is. It belongs to this phone and not to an account, so it stays
 * through a sign-out, and it is kept in the app group: Save to HushOS and the sign-in Files shows follow it too.
 */
public enum Appearance: String, CaseIterable, Sendable {
    case light, dark, phone

    private static let key = "appearance"

    public static var current: Appearance {
        get { AppGroup.defaults.string(forKey: key).flatMap(Appearance.init(rawValue:)) ?? .phone }
        set { AppGroup.defaults.set(newValue == .phone ? nil : newValue.rawValue, forKey: key) }
    }

    #if canImport(UIKit)
    public var style: UIUserInterfaceStyle {
        switch self {
        case .light: .light
        case .dark: .dark
        case .phone: .unspecified
        }
    }
    #endif
}
