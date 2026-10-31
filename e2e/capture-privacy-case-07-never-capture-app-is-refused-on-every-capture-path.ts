import type { Json } from "./capture-privacy.js";
export async function scenario7(suiteContext: {
  call: typeof import("./capture-privacy.js").call;
  roles: typeof import("./capture-privacy.js").roles;
  check: typeof import("./capture-privacy.js").check;
  dir: typeof import("./capture-privacy.js").dir;
}) {
  const { call, roles, check, dir } = suiteContext;

  const ax = await call("macos_observe", { app: roles.sensitive.id });
  check("its accessibility tree is still readable", ax.ok, ax.error);
  const expectExcluded = async (label: string, tool: string, args: Json) => {
    const result = await call(tool, args);
    check(
      `${label}: capture_excluded (user_list)`,
      !result.ok &&
        result.error?.code === "capture_excluded" &&
        result.error?.details?.reason === "user_list",
      result.error,
    );
  };
  await expectExcluded("screenshot", "macos_screenshot", {
    app: roles.sensitive.id,
  });
  await expectExcluded("paired capture", "macos_observe", {
    app: roles.sensitive.id,
    includeScreenshot: true,
  });
  await expectExcluded("OCR", "macos_read_text", { app: roles.sensitive.id });
  await expectExcluded("recording", "macos_record", {
    action: "start",
    app: roles.sensitive.id,
    directory: dir,
  });
  await expectExcluded("visual wait", "macos_wait", {
    app: roles.sensitive.id,
    conditions: [{ kind: "visualSettle", quietMs: 200 }],
    timeoutMs: 3000,
    observe: false,
  });
  const consent = await call("macos_consent", {
    classify: [
      roles.sensitive.id,
      roles.granted.id,
      "com.1password.1password",
      "com.apple.keychainaccess",
      "com.apple.Passwords",
    ],
  });
  const rows = (consent.data.classified ?? []) as Json[];
  const by = (id: string) =>
    rows.find((row) => row.bundleId === id || row.key === id);
  check(
    "macos_consent reports the never-capture list and its defaults",
    by(roles.sensitive.id)?.neverCaptureReason === "user_list" &&
      by(roles.granted.id)?.neverCapture === false &&
      by("com.1password.1password")?.neverCaptureReason ===
        "password_manager" &&
      by("com.apple.Passwords")?.neverCaptureReason === "password_manager" &&
      by("com.apple.keychainaccess")?.neverCaptureReason === "keychain" &&
      (consent.data.neverCapture?.apps ?? []).includes(roles.sensitive.id),
    {
      rows: rows.map((row) => [
        row.key,
        row.neverCapture,
        row.neverCaptureReason,
      ]),
      neverCapture: consent.data.neverCapture,
    },
  );
}
