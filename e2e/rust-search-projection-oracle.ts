// Frozen pre-C3 public matching semantics. Do not import the implementation under test.
export type SearchRow = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  parent?: string;
  identifier?: string;
  focused?: boolean;
  [key: string]: unknown;
};
export type SearchQuery = {
  role?: string;
  title?: string;
  value?: string;
  text?: string;
  interactive?: boolean;
  limit?: number;
};
const anchors = [
  "AXApplication",
  "AXWindow",
  "AXSheet",
  "AXDrawer",
  "AXPopover",
  "AXMenuBar",
  "AXMenu",
];
const controls = [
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
];
const actions = [
  "AXPress",
  "AXConfirm",
  "AXPick",
  "AXIncrement",
  "AXDecrement",
  "AXOpen",
  "AXCancel",
];
export function legacySearchOracle(rows: SearchRow[], query: SearchQuery) {
  const contains = (actual: string, expected?: string) =>
    expected === undefined ||
    actual.toLowerCase().includes(expected.toLowerCase());
  return rows.filter((row) => {
    if (
      query.interactive &&
      !(
        anchors.includes(row.role) ||
        controls.includes(row.role) ||
        row.actions.some((action) => actions.includes(action)) ||
        row.focused === true
      )
    )
      return false;
    if (
      query.role !== undefined &&
      row.role.replace(/^(?:AX)+/, "").toLowerCase() !==
        query.role.toLowerCase().replace(/^(?:ax)+/, "")
    )
      return false;
    return (
      contains(row.title, query.title) &&
      contains(row.value, query.value) &&
      (query.text === undefined ||
        [row.title, row.value, row.description].some((field) =>
          contains(field, query.text),
        ))
    );
  });
}
export function normalizeSearchRows(rows: SearchRow[], observed: SearchRow[]) {
  const identity = new Map(
    observed.map((row) => [
      row.elementId,
      row.identifier || `${row.role}/${row.title}`,
    ]),
  );
  return rows.map((row) => {
    const { elementId: _elementId, parent, ...fields } = row;
    return {
      ...fields,
      parent: parent
        ? (identity.get(parent) ?? `UNRESOLVED:${parent}`)
        : undefined,
    };
  });
}
