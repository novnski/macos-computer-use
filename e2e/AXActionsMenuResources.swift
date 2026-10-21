// AppKit AX callbacks expose a large logical menu without allocating its full child list.
// These counters distinguish a bounded AX range request from a full AXChildren fetch.
final class MenuResourceMenu: NSMenu {
    override func accessibilityChildren() -> [Any]? {
        if RustMenuResources.shared.resourceMode { return RustMenuResources.shared.fullChildren() }
        return super.accessibilityChildren()
    }
    override func accessibilityArrayAttributeCount(_ attribute: NSAccessibility.Attribute) -> Int {
        if attribute.rawValue == "AXChildren", RustMenuResources.shared.resourceMode {
            return RustMenuResources.shared.childCount()
        }
        return super.accessibilityArrayAttributeCount(attribute)
    }

    override func accessibilityArrayAttributeValues(_ attribute: NSAccessibility.Attribute, index: Int, maxCount: Int) -> [Any] {
        if attribute.rawValue == "AXChildren", RustMenuResources.shared.resourceMode {
            return RustMenuResources.shared.children(index: index, maxCount: maxCount)
        }
        return super.accessibilityArrayAttributeValues(attribute, index: index, maxCount: maxCount)
    }

    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        if attribute.rawValue == "AXChildren", RustMenuResources.shared.resourceMode {
            return RustMenuResources.shared.fullChildren()
        }
        return super.accessibilityAttributeValue(attribute)
    }
}

final class MenuResourceShortcut: NSMenuItem {
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        let probes = RustMenuResources.shared
        let mode = RustMenuProbes.shared.mode
        if ["oversized-shortcut", "multiple-shortcut", "control-shortcut", "unicode-shortcut"].contains(mode) {
            switch attribute.rawValue {
            case "AXMenuItemCmdChar":
                probes.shortcutReads += 1
                Fixture.shared.record()
                if mode == "oversized-shortcut" { return String(repeating: "shortcut-private-8361", count: 4096) }
                return ["multiple-shortcut": "ab", "control-shortcut": "\u{1}", "unicode-shortcut": "😀"][mode]
            case "AXMenuItemCmdVirtualKey": return -1
            case "AXMenuItemCmdModifiers": return 0
            default: break
            }
        }
        return super.accessibilityAttributeValue(attribute)
    }
}

final class RustMenuResources {
    static let shared = RustMenuResources()
    var countReads = 0
    var fullReads = 0
    var rangeReads: [[String: Int]] = []
    var shortcutReads = 0
    var leaf: NSMenuItem?
    var resourceMode: Bool { ["wide-children", "changing-children"].contains(RustMenuProbes.shared.mode) }
    var logicalCount: Int { RustMenuProbes.shared.mode == "wide-children" ? 100_000 : 1 }

    var state: [String: Any] {
        ["menuChildCountReads": countReads, "menuFullChildrenReads": fullReads,
         "menuChildRangeReads": rangeReads, "menuShortcutReads": shortcutReads]
    }

    func reset() {
        countReads = 0; fullReads = 0; rangeReads = []; shortcutReads = 0
    }

    func install(_ bar: NSMenu) {
        let menu = MenuResourceMenu(title: "Resource Probes")
        menu.autoenablesItems = false
        let command = MenuResourceShortcut(title: "Resource Command", action: #selector(Fixture.delegateCommand(_:)), keyEquivalent: "r")
        command.target = Fixture.shared
        menu.addItem(command)
        leaf = command
        let parent = NSMenuItem(title: "Resource Probes", action: nil, keyEquivalent: "")
        parent.submenu = menu
        bar.addItem(parent)
    }

    func childCount() -> Int {
        countReads += 1
        Fixture.shared.record()
        return RustMenuProbes.shared.mode == "changing-children" && countReads > 1 ? 2 : logicalCount
    }

    func children(index: Int, maxCount: Int) -> [Any] {
        rangeReads.append(["index": index, "maxCount": maxCount])
        Fixture.shared.record()
        guard let leaf, index >= 0, maxCount >= 0 else { return [] }
        return Array(repeating: leaf, count: min(maxCount, max(0, logicalCount - index)))
    }

    func fullChildren() -> [Any] {
        fullReads += 1
        Fixture.shared.record()
        guard let leaf else { return [] }
        // A deliberately capped fixture fallback: old clients still fail the no-full-fetch check.
        return Array(repeating: leaf, count: min(logicalCount, 4001))
    }
}
