import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { productRuntime } from "../scripts/product-entrypoints.js";
import { launchInBackground } from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
export async function phase1(suiteContext: {
  mcu: typeof import("./cli.js").mcu;
  check: typeof import("./cli.js").check;
  code: typeof import("./cli.js").code;
  socket: typeof import("./cli.js").socket;
  directory: typeof import("./cli.js").directory;
  data: typeof import("./cli.js").data;
  app: typeof import("./cli.js").app;
  blocked: typeof import("./cli.js").blocked;
  fixtureSignature: typeof import("./cli.js").fixtureSignature;
  fixture: typeof import("./cli.js").fixture;
  fixtureBundle: typeof import("./cli.js").fixtureBundle;
  statePath: typeof import("./cli.js").statePath;
  fixtureState: typeof import("./cli.js").fixtureState;
  signingError: typeof import("./cli.js").signingError;
}) {
  const {
    mcu,
    check,
    code,
    socket,
    directory,
    data,
    app,
    blocked,
    fixtureBundle,
    statePath,
    fixtureState,
  } = suiteContext;

  const runtimeSocket =
    productRuntime() === "rust" ? `${socket}.engine` : socket;
  // ------------------------------------------------------------- usage and reachability
  const usage = await mcu(["click"]);
  check(
    "usage error: missing argument exits 64 before any worker request",
    usage.exit === 64 &&
      code(usage) === "usage_error" &&
      !existsSync(runtimeSocket),
  );
  const badNumber = await mcu(["observe", "Finder", "--limit", "many"]);
  check(
    "usage error: a bad number exits 64 before any worker launch",
    badNumber.exit === 64 && !existsSync(runtimeSocket),
    { exit: badNumber.exit, socketExists: existsSync(runtimeSocket) },
  );
  const down = await mcu(["permissions", "--no-launch"]);
  check(
    "--no-launch with no worker exits 2 and launches nothing",
    down.exit === 2 &&
      code(down) === "worker_unreachable" &&
      !existsSync(runtimeSocket),
    down.json,
  );
  const noApp = await mcu(["permissions"], {
    env: {
      MACOS_COMPUTER_USE_APP_PATH: resolve(directory, "missing.app"),
      MACOS_COMPUTER_USE_SOCKET_PATH: socketPath("cli-none.sock"),
    },
  });
  check("a missing worker app exits 2", noApp.exit === 2, noApp.json);

  // ------------------------------------------------------------- read commands
  const version = await mcu(["version"]);
  check(
    "version reports the layout and the worker build",
    version.exit === 0 &&
      data(version).app === app &&
      typeof data(version).appBuildId === "string",
    data(version),
  );
  const permissions = await mcu(["permissions"]);
  check(
    "permissions launches the worker through LaunchServices and reads it",
    permissions.exit === 0 && existsSync(runtimeSocket),
    {
      accessibility: data(permissions).accessibility,
      screenRecording: data(permissions).screenRecording,
      bundlePath: data(permissions).bundlePath,
    },
  );
  // Doctor reads the app-rules setting from the same worker: it must run with the test-only grants,
  // so the fixture never raises an approval prompt on the user's screen.
  const rules = await mcu(["doctor", "--passive", "--no-launch"]);
  const consent = (
    (data(rules).checks as {
      id: string;
      detail?: Record<string, unknown>;
    }[]) ?? []
  ).find((item) => item.id === "consent");
  check(
    "the worker mcu launched runs with the suites' test-only grants",
    consent?.detail?.testMode === true &&
      typeof consent.detail.enforced === "boolean",
    consent,
  );
  const accessible = data(permissions).accessibility === true;
  const capturable = data(permissions).screenRecording === true;
  if (!accessible)
    blocked.push({
      check: "UI commands",
      reason: "the staged test worker has no Accessibility grant",
    });

  check(
    "the fixture verifies with certificate signing, or the explicit VM-only fixture policy",
    !!suiteContext.fixtureSignature &&
      (process.env.MACOS_COMPUTER_USE_E2E_VM === "1" ||
        !/Signature=adhoc/.test(suiteContext.fixtureSignature)),
    suiteContext.fixtureSignature?.match(
      /^(Identifier|Authority|TeamIdentifier)=.*$/gm,
    ),
  );
  if (suiteContext.fixtureSignature)
    suiteContext.fixture = await launchInBackground(
      resolve(fixtureBundle, ".."),
      [statePath],
      async () => {
        const pid = (await fixtureState()).pid;
        return typeof pid === "number" ? pid : undefined;
      },
    );
  else
    blocked.push({
      check: "fixture commands",
      reason: `the fixture could not be signed with the build's identity (${suiteContext.signingError}); an unsigned fixture could make Gatekeeper show an alert, so it was not launched`,
    });
  const pid = String(suiteContext.fixture?.pid ?? 0);

  const apps = await mcu(["apps"]);
  const listed =
    (data(apps).apps as { pid: number; bundleId: string }[] | undefined) ?? [];
  check(
    "apps lists the fixture by PID",
    apps.exit === 0 &&
      (!suiteContext.fixture ||
        listed.some((item) => item.pid === suiteContext.fixture?.pid)),
  );
  const layout = await mcu(["layout"]);
  check(
    "layout returns displays and windows",
    layout.exit === 0 &&
      (data(layout).displays as unknown[]).length >= 1 &&
      Array.isArray(data(layout).windows),
  );
  return { accessible, capturable, pid };
}
