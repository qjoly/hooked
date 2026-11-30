import SwiftUI
import UIKit

extension Color {
    init(hex: UInt32) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255)
    }

    /// Light/dark pair resolved by the trait collection.
    init(light: UInt32, dark: UInt32) {
        self.init(UIColor { t in
            let hex = t.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
        })
    }
}

/// The web dashboard's colour schemes, light and dark (src/app.css). Coffee is the default.
struct Palette: Identifiable {
    let id: String
    let label: String
    let swatch: Color
    let ground, card, panel, line, ink, muted, accent, onAccent, userBubble, userText, code, codeFg, crema, link: Color

    static let all: [Palette] = [
        Palette(id: "default", label: "Coffee", swatch: Color(hex: 0x96684f),
                ground: .init(light: 0xe9ebdf, dark: 0x18110e),
                card: .init(light: 0xffffff, dark: 0x261b18),
                panel: .init(light: 0xf2f3ec, dark: 0x1e1512),
                line: .init(light: 0xdadacd, dark: 0x3a2d27),
                ink: .init(light: 0x18110e, dark: 0xf2f3ec),
                muted: .init(light: 0x6e6056, dark: 0xaaa497),
                accent: .init(light: 0x261b18, dark: 0xe4cdb1),
                onAccent: .init(light: 0xfbfbf8, dark: 0x1e1512),
                userBubble: .init(light: 0x261b18, dark: 0x3a2d27),
                userText: .init(light: 0xfbfbf8, dark: 0xfbfbf8),
                code: .init(light: 0x1e1512, dark: 0x110a09),
                codeFg: .init(light: 0xe8e1d6, dark: 0xe8e1d6),
                crema: .init(light: 0xf3e5d9, dark: 0x3a2a1f),
                link: .init(light: 0x76482d, dark: 0xd9ad8a)),
        Palette(id: "indigo", label: "Indigo", swatch: Color(hex: 0x7d74f5),
                ground: .init(light: 0xe7eaef, dark: 0x101013),
                card: .init(light: 0xffffff, dark: 0x1a1a1e),
                panel: .init(light: 0xe3e6ec, dark: 0x212127),
                line: .init(light: 0xd3d8e0, dark: 0x34343c),
                ink: .init(light: 0x181b20, dark: 0xececee),
                muted: .init(light: 0x5c636e, dark: 0xa7a7b2),
                accent: .init(light: 0x4f46e5, dark: 0x7d74f5),
                onAccent: .init(light: 0xffffff, dark: 0x13111d),
                userBubble: .init(light: 0x4f46e5, dark: 0x7d74f5),
                userText: .init(light: 0xffffff, dark: 0xffffff),
                code: .init(light: 0x0f1218, dark: 0x0b0b0d),
                codeFg: .init(light: 0xc9cedb, dark: 0xc9cedb),
                crema: .init(light: 0xeceafe, dark: 0x26243a),
                link: .init(light: 0x4f46e5, dark: 0x7d74f5)),
        Palette(id: "legacy", label: "Legacy", swatch: Color(hex: 0xa07a55),
                ground: .init(light: 0xe9e3d4, dark: 0x15110d),
                card: .init(light: 0xffffff, dark: 0x201a14),
                panel: .init(light: 0xece6d8, dark: 0x2a231b),
                line: .init(light: 0xe2dccd, dark: 0x342c23),
                ink: .init(light: 0x2f2b23, dark: 0xece5d8),
                muted: .init(light: 0x7d7362, dark: 0xa89e8d),
                accent: .init(light: 0xb05a34, dark: 0xcf6f45),
                onAccent: .init(light: 0xffffff, dark: 0x13111d),
                userBubble: .init(light: 0xb05a34, dark: 0xcf6f45),
                userText: .init(light: 0xffffff, dark: 0xffffff),
                code: .init(light: 0x201a14, dark: 0x15110d),
                codeFg: .init(light: 0xc9cedb, dark: 0xc9cedb),
                crema: .init(light: 0xf6ebe7, dark: 0x3c281c),
                link: .init(light: 0xb05a34, dark: 0xcf6f45)),
        Palette(id: "datadog", label: "Datadog", swatch: Color(hex: 0x632ca6),
                ground: .init(light: 0xf2f2f6, dark: 0x14141c),
                card: .init(light: 0xffffff, dark: 0x1c1c26),
                panel: .init(light: 0xe9e9f0, dark: 0x24242f),
                line: .init(light: 0xdcdce6, dark: 0x33333f),
                ink: .init(light: 0x1c1c22, dark: 0xe9e9f0),
                muted: .init(light: 0x5c5c73, dark: 0x9d9db3),
                accent: .init(light: 0x632ca6, dark: 0xa78bfa),
                onAccent: .init(light: 0xffffff, dark: 0x13111d),
                userBubble: .init(light: 0x632ca6, dark: 0xa78bfa),
                userText: .init(light: 0xffffff, dark: 0xffffff),
                code: .init(light: 0x14141c, dark: 0x0d0d13),
                codeFg: .init(light: 0xc9cedb, dark: 0xc9cedb),
                crema: .init(light: 0xf1eaf9, dark: 0x272040),
                link: .init(light: 0x632ca6, dark: 0xa78bfa)),
        Palette(id: "gruvbox", label: "Gruvbox", swatch: Color(hex: 0xd65d0e),
                ground: .init(light: 0xebdbb2, dark: 0x1d2021),
                card: .init(light: 0xfbf1c7, dark: 0x282828),
                panel: .init(light: 0xebdbb2, dark: 0x3c3836),
                line: .init(light: 0xd5c4a1, dark: 0x3c3836),
                ink: .init(light: 0x3c3836, dark: 0xebdbb2),
                muted: .init(light: 0x7c6f64, dark: 0xa89984),
                accent: .init(light: 0xaf3a03, dark: 0xfe8019),
                onAccent: .init(light: 0xfbf1c7, dark: 0x282828),
                userBubble: .init(light: 0xaf3a03, dark: 0xfe8019),
                userText: .init(light: 0xffffff, dark: 0xffffff),
                code: .init(light: 0x282828, dark: 0x1d2021),
                codeFg: .init(light: 0xc9cedb, dark: 0xc9cedb),
                crema: .init(light: 0xf2dbaf, dark: 0x423326),
                link: .init(light: 0xaf3a03, dark: 0xfe8019)),
        Palette(id: "claude", label: "Claude", swatch: Color(hex: 0xb14f32),
                ground: .init(light: 0xf0eee6, dark: 0x1f1e1d),
                card: .init(light: 0xffffff, dark: 0x30302e),
                panel: .init(light: 0xeae7dc, dark: 0x3a3a37),
                line: .init(light: 0xe8e5db, dark: 0x3d3d3a),
                ink: .init(light: 0x141413, dark: 0xf5f4ef),
                muted: .init(light: 0x6b6760, dark: 0xa8a39a),
                accent: .init(light: 0xb14f32, dark: 0xd97757),
                onAccent: .init(light: 0xffffff, dark: 0x1f1e1d),
                userBubble: .init(light: 0xb14f32, dark: 0xd97757),
                userText: .init(light: 0xffffff, dark: 0xffffff),
                code: .init(light: 0x262624, dark: 0x171716),
                codeFg: .init(light: 0xc9cedb, dark: 0xc9cedb),
                crema: .init(light: 0xf6e8e1, dark: 0x3a2a24),
                link: .init(light: 0xb14f32, dark: 0xd97757)),
        Palette(id: "hermes", label: "Hermes", swatch: Color(hex: 0x0053fd),
                ground: .init(light: 0xf3f7ff, dark: 0x050a15),
                card: .init(light: 0xffffff, dark: 0x161b22),
                panel: .init(light: 0xe8edf6, dark: 0x21262d),
                line: .init(light: 0xdfe4ec, dark: 0x30363d),
                ink: .init(light: 0x1f2328, dark: 0xe6edf3),
                muted: .init(light: 0x656d76, dark: 0x7d8590),
                accent: .init(light: 0x0053fd, dark: 0x4a84fe),
                onAccent: .init(light: 0xffffff, dark: 0x161616),
                userBubble: .init(light: 0xdae7fd, dark: 0x07162c),
                userText: .init(light: 0x1f2328, dark: 0xe6edf3),
                code: .init(light: 0x0d1117, dark: 0x010409),
                codeFg: .init(light: 0xe6edf3, dark: 0xe6edf3),
                crema: .init(light: 0xe3edff, dark: 0x17243a),
                link: .init(light: 0x0053fd, dark: 0x4a84fe)),
    ]

    static func named(_ id: String?) -> Palette { all.first { $0.id == id } ?? all[0] }
}

/// How the app picks light or dark.
enum Appearance: String, CaseIterable, Identifiable {
    case system, light, dark
    var id: String { rawValue }
    var label: String { rawValue.capitalized }
    var scheme: ColorScheme? { self == .light ? .light : self == .dark ? .dark : nil }
}

/// Six tag hues per scheme (--tag-0…5 in src/app.css): Coffee has its own, the other schemes share one set.
extension Palette {
    private static let coffeeTags: [Color] = [
        .init(light: 0x665d00, dark: 0xc6c17c), .init(light: 0x006f5d, dark: 0x78d1c0), .init(light: 0x006c7b, dark: 0x71cfd9),
        .init(light: 0x005f99, dark: 0x8cc4f4), .init(light: 0x41559e, dark: 0xa7bbf9), .init(light: 0x8a3a64, dark: 0xeba6c6),
    ]
    private static let schemeTags: [Color] = [0xc27a12, 0x0f8a7e, 0x2a9d63, 0xc62a9e, 0x7c4bd0, 0xd1493a].map { Color(hex: $0) }

    var tags: [Color] { id == "default" ? Self.coffeeTags : Self.schemeTags }
}

enum Theme {
    static let schemeKey = "themeScheme"
    static let appearanceKey = "themeAppearance"

    /// Read at every render; the root view is rebuilt when the scheme changes (see RootView).
    nonisolated(unsafe) static var palette = Palette.named(UserDefaults.standard.string(forKey: schemeKey))

    static var ground: Color { palette.ground }
    static var card: Color { palette.card }
    static var panel: Color { palette.panel }
    static var line: Color { palette.line }
    static var ink: Color { palette.ink }
    static var muted: Color { palette.muted }
    static var accent: Color { palette.accent }
    static var onAccent: Color { palette.onAccent }
    static var userBubble: Color { palette.userBubble }
    static var userText: Color { palette.userText }
    static var code: Color { palette.code }
    static var codeFg: Color { palette.codeFg }
    static var crema: Color { palette.crema }
    static var link: Color { palette.link }

    /// A tag's stable colour, as the web's tagColor(): a few fixed names, else a hash of the name.
    static func tag(_ name: String) -> Color {
        let n = name.lowercased()
        let fixed = ["chart": 0, "constant": 1, "azure": 3, "infra": 4, "urgent": 5]
        var h: UInt32 = 0
        for u in n.utf16 { h = h &* 31 &+ UInt32(u) }
        return palette.tags[fixed[n] ?? Int(h % 6)]
    }
}

/// Session tags as small tinted capsules; past `limit`, a "+n".
struct TagChips: View {
    let tags: [String]
    var limit = 4

    var body: some View {
        HStack(spacing: 4) {
            ForEach(tags.prefix(limit), id: \.self) { t in
                Text(t)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
                    .foregroundStyle(Theme.tag(t))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Theme.tag(t).opacity(0.13), in: Capsule())
            }
            if tags.count > limit {
                Text("+\(tags.count - limit)").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Tags: \(tags.joined(separator: ", "))")
    }
}

enum MarkShape {
    case diamond, disc, ring, hairline, square
}

/// A state family: label + shape + hue, never hue alone.
struct StateStyle {
    let label: String
    let shape: MarkShape
    let hue: Color
    let ink: Color
    let pulses: Bool

    var soft: Color { hue.opacity(0.14) }

    static func of(_ s: SessionState) -> StateStyle {
        switch s {
        case .attention: return .init(label: "Attention", shape: .diamond, hue: Color(light: 0xc43d4d, dark: 0xed737b), ink: Color(light: 0xa12437, dark: 0xed737b), pulses: true)
        case .waiting: return .init(label: "Waiting", shape: .disc, hue: Color(light: 0xe1901f, dark: 0xf5ad5a), ink: Color(light: 0x8b5500, dark: 0xf5ad5a), pulses: true)
        case .working: return .init(label: "Working", shape: .disc, hue: Color(light: 0x418d50, dark: 0x70c47e), ink: Color(light: 0x256b35, dark: 0x70c47e), pulses: true)
        case .background: return .init(label: "Background", shape: .ring, hue: Color(light: 0x9e59b3, dark: 0xca92dc), ink: Color(light: 0x804293, dark: 0xca92dc), pulses: true)
        case .idle, .unknown: return .init(label: "Idle", shape: .hairline, hue: Color(light: 0x92a1a9, dark: 0x6f7d84), ink: Color(light: 0x6e6056, dark: 0xaaa497), pulses: false)
        case .ended: return .init(label: "Ended", shape: .square, hue: Color(light: 0x96684f, dark: 0xbe947d), ink: Color(light: 0x724a34, dark: 0xbe947d), pulses: false)
        case .past: return .init(label: "Past", shape: .square, hue: Color(light: 0x96684f, dark: 0xbe947d), ink: Color(light: 0x724a34, dark: 0xbe947d), pulses: false)
        }
    }

    /// Pending question, permission or plan: the attention family, as on the web.
    static let decision = of(.attention)
}

struct StateDot: View {
    let style: StateStyle
    var size: CGFloat = 8
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let mark = shape.frame(width: size, height: size)
        if style.pulses && !reduceMotion {
            PhaseAnimator([false, true]) { on in
                mark.opacity(on ? 0.35 : 1)
            } animation: { _ in .easeInOut(duration: 0.9) }
        } else {
            mark
        }
    }

    @ViewBuilder private var shape: some View {
        switch style.shape {
        case .diamond: Rectangle().fill(style.hue).rotationEffect(.degrees(45)).scaleEffect(0.78)
        case .disc: Circle().fill(style.hue)
        case .ring: Circle().strokeBorder(style.hue, lineWidth: size * 0.3)
        case .hairline: Circle().strokeBorder(style.hue, lineWidth: 1)
        case .square: Rectangle().fill(style.hue).scaleEffect(0.85)
        }
    }
}

struct StatePill: View {
    let style: StateStyle
    var label: String?

    var body: some View {
        HStack(spacing: 5) {
            StateDot(style: style)
            Text((label ?? style.label).uppercased())
                .font(.system(size: 11, weight: .heavy))
                .monospacedDigit()
        }
        .foregroundStyle(style.ink)
        .padding(.vertical, 3)
        .padding(.leading, 8)
        .padding(.trailing, 9)
        .background(style.soft, in: Capsule())
        .accessibilityElement(children: .combine)
    }
}

/// The machine a hub session runs on (`nodeLabel`), as the web's and desktop's machine badge.
struct MachineBadge: View {
    let label: String

    var body: some View {
        Label(label, systemImage: "desktopcomputer")
            .font(.system(size: 11, weight: .semibold))
            .lineLimit(1)
            .foregroundStyle(Theme.link)
            .padding(.vertical, 2)
            .padding(.horizontal, 7)
            .background(Theme.crema, in: Capsule())
            .accessibilityLabel("On \(label)")
    }
}

struct CardBackground: ViewModifier {
    var radius: CGFloat = 16
    func body(content: Content) -> some View {
        content
            .background(Theme.card, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.5))
            .shadow(color: .black.opacity(0.06), radius: 1, y: 1)
    }
}

extension View {
    func card(radius: CGFloat = 16) -> some View { modifier(CardBackground(radius: radius)) }
}

extension Date {
    /// "now", "4m", "3h", "2d".
    var shortAge: String {
        let s = max(0, Date().timeIntervalSince(self))
        if s < 60 { return "now" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h" }
        return "\(Int(s / 86400))d"
    }
}
