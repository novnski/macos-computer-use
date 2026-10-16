import AppKit
import SwiftUI

// The settings every Settings design edits. Phase 2 persists these in the worker's own defaults
// domain (dev.novnski.macos-computer-use.worker), readable by MCP callers through feedback/status
// but never writable by them, like the foreground policy. Keys are listed next to each value.

enum MenuBarVisibility: String, CaseIterable, Identifiable { case always, whileActive; var id: String { rawValue }
    var title: String { self == .always ? "Always" : "Only while agents are working" } }

enum SoundEvent: String, CaseIterable, Identifiable {
    case taskStarted, taskFinished, actionFailed, blocked, stopped
    var id: String { rawValue }
    var title: String {
        switch self {
        case .taskStarted: return "An agent starts using an app"
        case .taskFinished: return "An agent finishes"
        case .actionFailed: return "An action fails"
        case .blocked: return "A blocked app or website is refused"
        case .stopped: return "You stop or pause computer use"
        }
    }
}

enum ForegroundMode: String, CaseIterable, Identifiable { case never, whenIdle, always; var id: String { rawValue }
    var title: String {
        switch self {
        case .never: return "Never"
        case .whenIdle: return "Only when I'm away"
        case .always: return "Always"
        }
    }
}

enum CursorStyle: String, CaseIterable, Identifiable { case dart, classic, pin; var id: String { rawValue }
    var title: String {
        switch self {
        case .dart: return "Dart"
        case .classic: return "Arrow"
        case .pin: return "Name tag"
        }
    }
    var polygon: RoundedPolygon {
        switch self {
        case .dart: return PointerArt.dart
        case .classic: return PointerArt.classic
        case .pin: return PointerArt.pin
        }
    }
}

enum CursorColorMode: String, CaseIterable, Identifiable { case wallpaper, accent, palette; var id: String { rawValue }
    var title: String {
        switch self {
        case .wallpaper: return "From wallpaper"
        case .accent: return "Accent color"
        case .palette: return "Per session"
        }
    }
}

enum LabelContent: String, CaseIterable, Identifiable { case client, clientAndApp, hidden; var id: String { rawValue }
    var title: String {
        switch self {
        case .client: return "Client name"
        case .clientAndApp: return "Client and app"
        case .hidden: return "No label"
        }
    }
}

enum NoticePosition: String, CaseIterable, Identifiable { case topCenter, topRight, bottomCenter, nearWindow; var id: String { rawValue }
    var title: String {
        switch self {
        case .topCenter: return "Top center"
        case .topRight: return "Top right"
        case .bottomCenter: return "Bottom center"
        case .nearWindow: return "On the window"
        }
    }
}

enum NoticeEvent: String, CaseIterable, Identifiable { case started, finished, blocked, stopped; var id: String { rawValue }
    var title: String {
        switch self {
        case .started: return "Starts using an app"
        case .finished: return "Finishes"
        case .blocked: return "Is refused a blocked app or website"
        case .stopped: return "Is stopped by you"
        }
    }
}

enum Retention: Int, CaseIterable, Identifiable { case day = 1, week = 7, month = 30, quarter = 90, year = 365; var id: Int { rawValue }
    var title: String {
        switch self {
        case .day: return "1 day"
        case .week: return "1 week"
        case .month: return "30 days"
        case .quarter: return "90 days"
        case .year: return "1 year"
        }
    }
}

struct BlockedApp: Identifiable, Hashable {
    let name: String
    let bundleId: String
    let path: String
    var reason = ""
    var id: String { bundleId }
}

struct BlockedSite: Identifiable, Hashable {
    let pattern: String
    var note = ""
    var id: String { pattern }
}

/// Every user setting. Phase 2: `@AppStorage`-style persistence under the keys in comments.
final class ProductSettings: ObservableObject {
    // General
    @Published var launchAtLogin = true                       // SMAppService.mainApp
    @Published var menuBarItem = MenuBarVisibility.always       // menuBar.visibility
    @Published var soundsEnabled = true                         // sounds.enabled
    @Published var soundEvents: Set<SoundEvent> = [.taskFinished, .blocked, .stopped]  // sounds.events
    @Published var soundName = "Tink"                           // sounds.name
    @Published var foreground = ForegroundMode.whenIdle         // ForegroundPolicy (existing)
    @Published var idleSeconds = 60.0                           // ForegroundPolicy.idleSeconds
    // Cursor
    @Published var cursorStyle = CursorStyle.dart               // cursor.style
    @Published var cursorSize = 1.0                             // cursor.scale (0.75…1.75)
    @Published var cursorColor = CursorColorMode.wallpaper      // cursor.color
    @Published var thinking = true                              // cursor.thinking
    @Published var labels = LabelContent.client                 // cursor.label
    @Published var clickRipples = true                          // cursor.clickRipples
    @Published var trail = false                                // cursor.trail
    // Notices
    @Published var noticesEnabled = true                        // notices.enabled
    @Published var noticePosition = NoticePosition.topCenter    // notices.position
    @Published var noticeDuration = 4.0                         // notices.seconds (2…10)
    @Published var noticeEvents: Set<NoticeEvent> = [.started, .finished, .blocked]  // notices.events
    @Published var announce = true                              // notices.voiceOver
    @Published var hideWhileSharing = true                      // notices.hideWhileSharing
    // Blocked
    @Published var blockedApps: [BlockedApp] = [
        BlockedApp(name: "Passwords", bundleId: "com.apple.Passwords", path: Sample.path("Passwords"), reason: "Added by you"),
        BlockedApp(name: "Terminal", bundleId: "com.apple.Terminal", path: Sample.path("Terminal"), reason: "Added by you"),
        BlockedApp(name: "Messages", bundleId: "com.apple.MobileSMS", path: Sample.path("Messages"), reason: "Added by you"),
    ]
    @Published var blockedSites: [BlockedSite] = [
        BlockedSite(pattern: "*.bank.com", note: "All subdomains"),
        BlockedSite(pattern: "mail.google.com"),
        BlockedSite(pattern: "accounts.google.com", note: "Sign-in pages"),
        BlockedSite(pattern: "*.1password.com"),
    ]
    // Activity & privacy
    @Published var historyEnabled = true                        // activity.enabled
    @Published var retention = Retention.month                  // activity.maxAgeDays
    @Published var thumbnails = false                           // activity.thumbnails (existing)
    @Published var displayAwake = false                         // activity.displayAwakeAllowed (existing)
    // Advanced
    @Published var gatewayIdleHours = 8.0                       // gateway idle limit
    @Published var debugOverlays = false                        // cursor coverage, hit targets
    @Published var verboseLogging = false

    static let sample = ProductSettings()
}

enum SettingsPane: String, CaseIterable, Identifiable {
    case general, cursor, notices, blockedApps, blockedSites, activity, permissions, clients, advanced
    var id: String { rawValue }
    var title: String {
        switch self {
        case .general: return "General"
        case .cursor: return "Agent Cursor"
        case .notices: return "Notices"
        case .blockedApps: return "Blocked Apps"
        case .blockedSites: return "Blocked Websites"
        case .activity: return "Activity & Privacy"
        case .permissions: return "Permissions"
        case .clients: return "Clients"
        case .advanced: return "Advanced"
        }
    }
    var symbol: String {
        switch self {
        case .general: return "gearshape.fill"
        case .cursor: return "cursorarrow"
        case .notices: return "bell.badge.fill"
        case .blockedApps: return "hand.raised.fill"
        case .blockedSites: return "globe"
        case .activity: return "clock.arrow.circlepath"
        case .permissions: return "lock.shield.fill"
        case .clients: return "puzzlepiece.extension.fill"
        case .advanced: return "wrench.and.screwdriver.fill"
        }
    }
    var tint: Color {
        switch self {
        case .general: return Color(white: 0.55)
        case .cursor: return Color(red: 0.16, green: 0.47, blue: 1.0)
        case .notices: return Color(red: 1.0, green: 0.27, blue: 0.27)
        case .blockedApps: return Color(red: 1.0, green: 0.42, blue: 0.20)
        case .blockedSites: return Color(red: 0.95, green: 0.33, blue: 0.40)
        case .activity: return Color(red: 0.42, green: 0.36, blue: 0.95)
        case .permissions: return Color(red: 0.13, green: 0.55, blue: 0.95)
        case .clients: return Color(red: 0.10, green: 0.70, blue: 0.55)
        case .advanced: return Color(white: 0.45)
        }
    }
    /// Sidebar groups, System Settings style.
    static let groups: [[SettingsPane]] = [[.general, .cursor, .notices], [.blockedApps, .blockedSites, .activity], [.permissions, .clients, .advanced]]
}
