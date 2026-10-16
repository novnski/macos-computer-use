import AppKit
import SwiftUI

// 6A/6B/6C presence notices ("<client> is using <app>" and "finished"). All live in the worker's
// own non-activating, click-through NSPanel (native/Presence.swift): never key, never main, never
// Notification Center, announced to VoiceOver. `appear` 0→1 is the entrance; the exit plays it
// backwards. Reduce Motion: a 0.2 s fade, no travel or growth.

struct NoticeContent {
    enum Kind { case started, finished }
    var kind: Kind
    var client: String
    var color: Color
    var apps: [String]
    var actions = 12
    var minutes = 2

    var title: String {
        switch kind {
        case .started: return "\(client) is using \(apps[0])"
        case .finished: return "\(client) finished"
        }
    }
    var detail: String {
        switch kind {
        case .started: return "to stop all computer use"
        case .finished: return "\(actions) actions in \(apps.joined(separator: " and ")) · \(minutes) min"
        }
    }

    static let started = NoticeContent(kind: .started, client: "Claude", color: Sample.sessions[0].color, apps: ["Safari"])
    static let startedCodex = NoticeContent(kind: .started, client: "Codex", color: Sample.sessions[1].color, apps: ["TextEdit"])
    static let finished = NoticeContent(kind: .finished, client: "Claude", color: Sample.sessions[0].color, apps: ["Safari", "TextEdit"])
}

/// A small disc in the session colour carrying the dart: the session's avatar in notices.
struct SessionAvatar: View {
    let color: Color
    var size: CGFloat = 22
    var finished = false
    var body: some View {
        ZStack {
            Circle().fill(finished ? Color.green : color)
            if finished {
                Image(systemName: "checkmark").font(.system(size: size * 0.48, weight: .bold)).foregroundStyle(.white)
            } else {
                PolygonShape(polygon: PointerArt.dart, centered: true).fill(.white).frame(width: size * 0.36, height: size * 0.5).offset(x: size * 0.03)
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: 6A · Island

/// A black capsule that grows out of the top centre of the screen (hugging the notch where there
/// is one), like the iPhone's Dynamic Island. Always dark, in both appearances and generations.
struct Notice6A: View {
    let content: NoticeContent
    var appear: Double = 1
    var reduceMotion = false
    var body: some View {
        let grow = reduceMotion ? 1 : Ease.spring(appear, bounce: 0.18)
        let textIn = reduceMotion ? 1 : Ease.window(appear, 0.35, 0.8)
        HStack(spacing: 10) {
            SessionAvatar(color: content.color, size: 24, finished: content.kind == .finished)
            VStack(alignment: .leading, spacing: 1) {
                Text(content.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(.white)
                if content.kind == .finished {
                    Text(content.detail).font(.system(size: 11)).foregroundStyle(.white.opacity(0.6))
                }
            }
            Spacer(minLength: 8)
            if content.kind == .started {
                KeyCaps(keys: ["⌃", "⌥", "⌘", "."], size: 10.5, dark: true)
                Text("stops").font(.system(size: 11, weight: .medium)).foregroundStyle(.white.opacity(0.6))
            }
            AppIconView(path: Sample.path(content.apps[0]), size: 24)
        }
        .opacity(textIn)
        .padding(.leading, 9).padding(.trailing, 10)
        .frame(width: 420 * (0.32 + 0.68 * grow), height: content.kind == .finished ? 48 : 42)
        .background(Capsule().fill(Color.black))
        .overlay(Capsule().strokeBorder(.white.opacity(0.10), lineWidth: 0.5))
        .shadow(color: .black.opacity(0.35), radius: 12, y: 6)
        .scaleEffect(reduceMotion ? 1 : 0.6 + 0.4 * grow, anchor: .top)
        .opacity(reduceMotion ? appear : min(1, appear * 4))
    }
}

// MARK: 6B · Glass banner

/// A Notification Center-shaped banner in the top-right corner: app icon with the session
/// avatar badged on it, a title and one line of detail. Slides in from the right edge.
struct Notice6B: View {
    let content: NoticeContent
    var appear: Double = 1
    var reduceMotion = false
    var body: some View {
        let slide = reduceMotion ? 1 : Ease.spring(appear, bounce: 0.12)
        HStack(spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                AppIconView(path: Sample.path(content.apps[0]), size: 38)
                SessionAvatar(color: content.color, size: 18, finished: content.kind == .finished)
                    .overlay(Circle().strokeBorder(.white, lineWidth: 1.5))
                    .offset(x: 4, y: 4)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(content.title).font(.system(size: 13, weight: .semibold))
                    Spacer()
                    Text("now").font(.system(size: 11)).foregroundStyle(.secondary)
                }
                if content.kind == .started {
                    HStack(spacing: 4) {
                        Text("Press").foregroundStyle(.secondary)
                        KeyCaps(keys: ["⌃", "⌥", "⌘", "."], size: 9.5)
                        Text(content.detail).foregroundStyle(.secondary)
                    }
                    .font(.system(size: 11.5))
                } else {
                    Text(content.detail).font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(width: 370)
        .glassSurface(RoundedRectangle(cornerRadius: 22, style: .continuous), weight: .regular, legacyMaterial: .regularMaterial)
        .offset(x: (1 - slide) * 420)
        .opacity(reduceMotion ? appear : 1)
    }
}

// MARK: 6C · Window tag

/// A capsule centred on the target window's top edge, plus a soft outline in the session colour
/// around that window while the agent works in it: presence exactly where the work happens.
struct Notice6C: View {
    let content: NoticeContent
    var appear: Double = 1
    var reduceMotion = false
    var body: some View {
        let drop = reduceMotion ? 1 : Ease.spring(appear, bounce: 0.2)
        HStack(spacing: 7) {
            SessionAvatar(color: content.color, size: 18, finished: content.kind == .finished)
            Text(content.kind == .started ? "\(content.client) is working here" : "\(content.client) finished here").font(.system(size: 12, weight: .semibold))
            if content.kind == .started {
                Rectangle().fill(Color.primary.opacity(0.15)).frame(width: 1, height: 14)
                KeyCaps(keys: ["⌃", "⌥", "⌘", "."], size: 9.5)
            }
        }
        .padding(.leading, 5).padding(.trailing, 10).frame(height: 28)
        .glassSurface(Capsule(), weight: .regular, tint: nil, legacyMaterial: .regularMaterial)
        .overlay(Capsule().strokeBorder(content.kind == .finished ? Color.green.opacity(0.6) : content.color.opacity(0.7), lineWidth: 1.5))
        .fixedSize()
        .offset(y: (1 - drop) * -16)
        .opacity(reduceMotion ? appear : min(1, appear * 2.5))
    }
}

/// The outline drawn around the target window while the session works there (its own
/// click-through panel, ordered just above the window, like the cursor).
struct WindowOutline: View {
    let color: Color
    var cornerRadius: CGFloat = 16
    var strength: Double = 1
    var body: some View {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            .strokeBorder(color.opacity(0.85 * strength), lineWidth: 2.5)
            .shadow(color: color.opacity(0.55 * strength), radius: 8)
    }
}
