// Appended to AXActionsFixture.swift only by rust-menus, with MCU_RUST_MENU_PROBES defined.
// Keeps all menu mutation/stall instrumentation out of the fixture's default build.
import AppKit
import Foundation

final class MenuProbeItem: NSMenuItem {
    override func accessibilityPerformPress() -> Bool {
        guard RustMenuProbes.shared.mode == "dispatch-delay" else {
            return super.accessibilityPerformPress()
        }
        // Super may enqueue selector delivery until this callback returns. In this opt-in
        // mode, synchronously send the actual item's selector once; never also call super.
        let before = invocations.count
        guard let command = action,
              NSApp.sendAction(command, to: target, from: self),
              invocations.count == before + 1 else {
            Fixture.shared.record()
            return false
        }
        RustMenuProbes.shared.dispatchStarted = true
        Fixture.shared.record()
        // VM fixture fault after the real command and receipt, never a product checkpoint.
        Thread.sleep(forTimeInterval: 8)
        RustMenuProbes.shared.dispatchCompleted = true
        Fixture.shared.record()
        return true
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
    // Keep the prepared generation readable until the probe ends; revalidation must compare
    // against a distinct live AX command, rather than fail because its old tree was destroyed.
    var retiredAncestor: NSMenuItem?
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
        retiredAncestor = nil
        ancestor?.isEnabled = true
        RustMenuResources.shared.reset()
    }

    private func makeGuardMenu() -> NSMenu {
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
        return guards
    }

    func install(_ bar: NSMenu) {
        let parent = NSMenuItem(title: "Guard Probes", action: nil, keyEquivalent: "")
        parent.submenu = makeGuardMenu()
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
           let old = ancestor, old.submenu != nil {
            let index = bar.index(of: old)
            let replacement = NSMenuItem(title: old.title, action: nil, keyEquivalent: "")
            // A wrapper around the same submenu/leaf can remain the same public AX element.
            // Allocate a new command tree while the prepared generation is still retained.
            replacement.submenu = makeGuardMenu()
            retiredAncestor = old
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
