import type { Json } from "./capture-privacy.js";
export async function scenario1(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  secretBox: typeof import("./capture-privacy.js").secretBox;
  plainBox: typeof import("./capture-privacy.js").plainBox;
  windowId: typeof import("./capture-privacy.js").windowId;
  windowBox: typeof import("./capture-privacy.js").windowBox;
  records: typeof import("./capture-privacy.js").records;
}) {
  const { call, roles, check, records } = suiteContext;

  const observed = await call("macos_observe", {
    app: roles.granted.id,
    format: "json",
  });
  check("granted fixture observes", observed.ok, observed.error);
  const elements = observed.data.elements as Json[];
  const secret = elements.find((element) => element.secure === true);
  const plain = elements.find(
    (element) =>
      element.role === "AXTextField" &&
      !element.secure &&
      String(element.value).includes("visible-text"),
  );
  suiteContext.secretBox = secret?.bounds;
  suiteContext.plainBox = plain?.bounds;
  const window = observed.data.windows?.[0];
  suiteContext.windowId = window?.windowId;
  suiteContext.windowBox = window && {
    x: window.bounds.X,
    y: window.bounds.Y,
    width: window.bounds.Width,
    height: window.bounds.Height,
  };
  check(
    "the secure field is observed with bounds",
    !!suiteContext.secretBox,
    secret,
  );
  check(
    "its value is redacted in the observation",
    secret?.value === "[REDACTED]",
  );
  records.fixture = {
    secretBox: suiteContext.secretBox,
    plainBox: suiteContext.plainBox,
    windowBox: suiteContext.windowBox,
    windowId: suiteContext.windowId,
  };
}
