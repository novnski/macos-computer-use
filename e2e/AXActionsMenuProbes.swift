// Appended to AXActionsFixture.swift only by rust-menus, with MCU_RUST_MENU_PROBES defined.
// Keeps all menu mutation/stall instrumentation out of the fixture's default build.
import AppKit
import Foundation

final class MenuProbeItem: NSMenuItem {
    override func accessibilityPerformPress() -> Bool {
        let pressed = super.accessibilityPerformPress()
        if RustMenuProbes.shared.mode == "dispatch-delay" {
            RustMenuProbes.shared.dispatchStarted = true
            Fixture.shared.record()
            // VM fixture fault after the real command and receipt, never a product checkpoint.
            Thread.sleep(forTimeInterval: 8)
            RustMenuProbes.shared.dispatchCompleted = true
            Fixture.shared.record()
        }
        return pressed
    }
    override func accessibilityTitle() -> String? {
        RustMenuProbes.shared.titleRead()
        return super.accessibilityTitle()
    }
}

// AppKit normally projects a disabled ancestor onto every child's AXEnabled value. This probe
// deliberately exposes an enabled leaf so the product must inspect and refuse the ancestor too.
final class EnabledChildMenuProbeItem: NSMenuItem {
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        if attribute.rawValue == "AXEnabled" { return true }
        return super.accessibilityAttributeValue(attribute)
    }
}

final class RustMenuProbes {
    static let shared = RustMenuProbes()
    var mode = "normal"
    var reads = 0
    var started = false
    var completed = false
    var ancestor: NSMenuItem?
    var replacedAncestor = false
    var dispatchStarted = false
    var dispatchCompleted = false

    var state: [String: Any] {
        ["menuProbeMode": mode, "menuProbeReads": reads, "menuProbeStarted": started,
         "menuProbeCompleted": completed, "menuProbeReplacedAncestor": replacedAncestor,
         "menuDispatchStarted": dispatchStarted, "menuDispatchCompleted": dispatchCompleted]
            .merging(RustMenuResources.shared.state) { _, resource in resource }
    }

    func arm(_ requested: String) {
        mode = requested
        reads = 0; started = false; completed = false; replacedAncestor = false
        dispatchStarted = false; dispatchCompleted = false
        ancestor?.isEnabled = true
        RustMenuResources.shared.reset()
    }

    func install(_ bar: NSMenu) {
        let guards = NSMenu(title: "Guard Probes")
        guards.autoenablesItems = false
        guards.delegate = Fixture.shared
        let disabled = NSMenuItem(title: "Disabled Submenu", action: nil, keyEquivalent: "")
        let disabledMenu = NSMenu(title: "Disabled Submenu")
        disabledMenu.autoenablesItems = false
        let enabledChild = EnabledChildMenuProbeItem(title: "Enabled Child", action: #selector(Fixture.delegateCommand(_:)), keyEquivalent: "")
        enabledChild.keyEquivalentModifierMask = []
        enabledChild.target = Fixture.shared
        disabledMenu.addItem(enabledChild)
        disabled.submenu = disabledMenu
        disabled.isEnabled = false
        guards.addItem(disabled)
        let probe = MenuProbeItem(title: "Stalled Command", action: #selector(Fixture.delegateCommand(_:)), keyEquivalent: "")
        probe.target = Fixture.shared
        guards.addItem(probe)
        let parent = NSMenuItem(title: "Guard Probes", action: nil, keyEquivalent: "")
        parent.submenu = guards
        bar.addItem(parent)
        ancestor = parent
        RustMenuResources.shared.install(bar)
    }

    func titleRead() {
        guard ["stall-first", "stall-second", "replace-ancestor", "disable-ancestor"].contains(mode) else { return }
        reads += 1
        let threshold = mode == "stall-second" ? 2 : 1
        guard reads == threshold else { Fixture.shared.record(); return }
        if mode == "replace-ancestor", let bar = NSApp.mainMenu,
           let old = ancestor, let submenu = old.submenu {
            let index = bar.index(of: old)
            old.submenu = nil
            let replacement = NSMenuItem(title: old.title, action: nil, keyEquivalent: "")
            replacement.submenu = submenu
            bar.removeItem(old)
            bar.insertItem(replacement, at: index)
            ancestor = replacement
            replacedAncestor = true
            Fixture.shared.record()
            return
        }
        if mode == "disable-ancestor" {
            NSApp.mainMenu?.autoenablesItems = false
            ancestor?.isEnabled = false
            Fixture.shared.record()
            return
        }
        started = true
        Fixture.shared.record()
        // Deliberate native fixture fault, never a test synchronization sleep.
        Thread.sleep(forTimeInterval: 4)
        completed = true
        Fixture.shared.record()
    }
}
