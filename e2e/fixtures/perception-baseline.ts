// Independent legacy SDK oracle from d8fe0c541244b411ac20efe93672d0248421c57f.
// Fixture expectations are not imported from the Rust implementation or retired product code.
const anchorRoles = new Set([
  "AXApplication",
  "AXWindow",
  "AXSheet",
  "AXDrawer",
  "AXPopover",
  "AXMenuBar",
  "AXMenu",
]);
const controlRoles = new Set([
  "AXButton",
  "AXCheckBox",
  "AXRadioButton",
  "AXPopUpButton",
  "AXMenuButton",
  "AXComboBox",
  "AXTextField",
  "AXTextArea",
  "AXSearchField",
  "AXSlider",
  "AXIncrementor",
  "AXStepper",
  "AXLink",
  "AXMenuItem",
  "AXMenuBarItem",
  "AXDisclosureTriangle",
  "AXColorWell",
  "AXDateField",
  "AXRow",
  "AXTab",
  "AXDockItem",
]);
const controlActions = new Set([
  "AXPress",
  "AXConfirm",
  "AXPick",
  "AXIncrement",
  "AXDecrement",
  "AXOpen",
  "AXCancel",
]);
export function isInteractive(element: {
  role: string;
  actions: string[];
  focused?: boolean;
}): boolean {
  return (
    anchorRoles.has(element.role) ||
    controlRoles.has(element.role) ||
    element.actions.some((action) => controlActions.has(action)) ||
    element.focused === true
  );
}
