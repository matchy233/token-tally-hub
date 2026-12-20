import SwiftUI

/// T3 visual tokens matching Token Tally Web Dashboard (`apps/web/src/theme.ts`).
public struct T3Palette {
    public let surface0: Color
    public let surface1: Color
    public let surface2: Color
    public let border: Color
    public let foreground: Color
    public let foregroundMuted: Color
    public let quotaBlue: Color
    public let statusSuccess: Color
    public let statusDanger: Color

    public static func forScheme(_ scheme: ColorScheme) -> T3Palette {
        switch scheme {
        case .light:
            return T3Palette(
                surface0: Color(hex: 0xFFFFFF),
                surface1: Color(hex: 0xF9FAFB),
                surface2: Color(hex: 0xF4F4F5),
                border: Color(hex: 0xE4E4E7),
                foreground: Color(hex: 0x09090B),
                foregroundMuted: Color(hex: 0x71717A),
                quotaBlue: Color(hex: 0x2596FF),
                statusSuccess: Color(hex: 0x16A34A),
                statusDanger: Color(hex: 0xDC2626)
            )
        default:
            return T3Palette(
                surface0: Color(hex: 0x09090B),
                surface1: Color(hex: 0x111114),
                surface2: Color(hex: 0x18181B),
                border: Color(hex: 0x27272A),
                foreground: Color(hex: 0xF4F4F5),
                foregroundMuted: Color(hex: 0xA1A1AA),
                quotaBlue: Color(hex: 0x2596FF),
                statusSuccess: Color(hex: 0x22C55E),
                statusDanger: Color(hex: 0xEF4444)
            )
        }
    }
}

public extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}
