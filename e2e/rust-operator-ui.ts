// The production operator UI against the real GPUI app: the 6C status menu with its real items,
// Pause, per-app Stop with an unrelated session surviving, Stop all and the global chord, Settings
// and its sound setting, the Timeline, Capture Privacy, setup, cursors, and Quit. Pixels are read
// back from retained screenshots. VM only: it opens the status menu, which takes the user's input.
import { execFileSync, spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { queryWorker } from "../src/native.js";
import { foregroundTests, frontmostApp } from "./focus-guard.js";
import {
  apps,
  ax,
  call,
  check,
  checks,
  connect,
  deleteDomain,
  directory,
  driver,
  feedback,
  fixtureDir,
  imageText,
  native,
  place,
  press,
  presses,
  records,
  refused,
  roles,
  screenshot,
  settled,
  setWorkerPid,
  sleep,
  socket,
  titles,
  until,
  watch,
  workerPid,
} from "./rust-operator-ui-harness.js";
import { endFixtureProcesses, removeStoppedSocket } from "./test-worker.js";

const userFront = frontmostApp();
const agentA = await connect("Operator Agent A");
const agentB = await connect("Operator Agent B");
let outcome = "failed";
let stepFailed = false;
const step = async (name: string, body: () => Promise<void>) => {
  const started = Date.now();
  try {
    await body();
  } catch (error) {
    stepFailed = true;
    const text = error instanceof Error ? (error.stack ?? "") : String(error);
    // A request the worker never answered: keep every thread's stack as evidence of what
    // held it, instead of guessing from the timeout alone.
    let sample: string | undefined;
    if (/timed out/i.test(text) && workerPid > 1) {
      sample = resolve(directory, `sample-${name.replace(/\W+/g, "-")}.txt`);
      const run = spawnSync(
        "/usr/bin/sample",
        [String(workerPid), "3", "-file", sample],
        { encoding: "utf8", timeout: 20_000 },
      );
      if (run.status !== 0) sample = `unavailable: ${run.stderr || run.error}`;
    }
    check(`${name} (threw)`, false, {
      error: text,
      elapsedMs: Date.now() - started,
      sample,
    });
  }
};
try {
  check("runs with foreground tests enabled", foregroundTests);
  await step("startup is passive", async () => {
    const permissions = (await call(agentA, "macos_permissions")).data;
    setWorkerPid(Number(permissions.pid));
    records.permissions = permissions;
    check("the worker reports its pid", workerPid > 1, permissions);
    const state = await feedback();
    check("no setup window at startup", state.setupWindowShown === false);
    check(
      "the status item stays hidden while idle",
      state.statusItemVisible === false,
    );
    check(
      "the global Stop chord is registered",
      state.abortHotkey.registered === true,
      state.abortHotkey,
    );
    const front = frontmostApp();
    check("startup did not activate an app", front.pid === userFront.pid, {
      front,
      userFront,
    });
  });

  await step("the menu lists real agents and apps", async () => {
    // Clear of each other and of the guest's Terminal, so both cursors are on screen.
    await place("a", 1200, 120);
    await place("b", 1200, 460);
    check("agent A acts", (await press(agentA, "a")).ok);
    check("agent B acts", (await press(agentB, "b")).ok);
    const { value: state, ok } = await settled(
      (s) =>
        s.statusItemVisible &&
        titles(s.menu).includes("Operator Agent A") &&
        titles(s.menu).includes("Operator Agent B"),
    );
    records.menu = state.menu;
    check(
      "the status item appears for the task, with both agents listed",
      ok,
      titles(state.menu),
    );
    check(
      "the header shows the state and Pause is a standard item",
      state.menu[0]?.title === "Computer Use" &&
        state.menu[0]?.customView === true &&
        state.menu[0]?.detail === "2 agents working" &&
        state.menu[1]?.title === "Pause computer use" &&
        state.menu[1]?.customView === undefined,
      state.menu.slice(0, 2),
    );
    check(
      "each app row has Stop using in its submenu",
      (Object.values(roles) as { name: string }[]).every(({ name }) =>
        state.menu.some(
          (row) =>
            row.title === name &&
            row.submenu?.some(
              (item) => item.title === `Stop using ${name}` && item.enabled,
            ),
        ),
      ),
    );
    const cursors = await until(feedback, (s) =>
      ["Operator Agent A", "Operator Agent B"].every((label) =>
        s.cursors.some(
          (cursor) => cursor.label.startsWith(label) && cursor.visible,
        ),
      ),
    );
    check(
      "each agent has a visible labelled cursor",
      cursors.ok,
      cursors.value.cursors,
    );
    // Cursor panels are excluded from capture by design (sharing state none), so the fixtures are
    // what this retained picture can show; `cursors` above is the cursors' own readback.
    await screenshot("cursors", /Interface operator/);
    const live = driver("dump", resolve(directory, "menu-open.png"));
    await writeFile(
      resolve(directory, "menu-ax.json"),
      JSON.stringify(live, null, 2),
    );
    const shown = JSON.stringify(live.rows ?? []);
    for (const title of [
      "Pause computer use",
      "Stop all computer use",
      "Agents",
      "Operator Target A",
      "Activity Timeline…",
      "Settings…",
      "Capture Privacy…",
      "Permissions and setup…",
      "Quit Computer Use",
    ])
      check(
        `the live menu shows ${title} to Accessibility`,
        shown.includes(`"${title}"`),
        live.error,
      );
    const menuText = JSON.parse(
      execFileSync(imageText, [resolve(directory, "menu-open.png")], {
        encoding: "utf8",
        timeout: 30_000,
      }),
    ) as string[];
    check(
      "the open menu is in real pixels",
      menuText.some((line) => /Pause computer use/.test(line)) &&
        menuText.some((line) => /Stop all computer use/.test(line)),
      menuText,
    );
  });

  await step("Pause and Resume", async () => {
    const before = await presses("a");
    const pressed = driver("press", "Pause computer use");
    check("Pause pressed in the real menu", pressed.pressed === true, pressed);
    const { value: state, ok } = await settled(
      (s) => s.paused && s.operatorActionProbe?.last === "pause",
    );
    check("Pause applied", ok, {
      paused: state.paused,
      probe: state.operatorActionProbe,
    });
    check(
      "the menu offers Resume and shows the state",
      state.menu[1]?.title === "Resume computer use" &&
        /^Paused/.test(state.menu[0]?.detail ?? ""),
      state.menu.slice(0, 2),
    );
    const blocked = await press(agentA, "a");
    check(
      "a paused agent is refused",
      refused(blocked, /paused/i),
      blocked.error,
    );
    check(
      "nothing reached the app while paused",
      (await presses("a")) === before,
    );
    const resumed = driver("press", "Resume computer use");
    check("Resume pressed in the real menu", resumed.pressed === true, resumed);
    const after = await settled(
      (s) => !s.paused && s.operatorActionProbe?.last === "resume",
    );
    check("Resume applied", after.ok, after.value.paused);
    check("the agent works again", (await press(agentA, "a")).ok);
    check("the press reached the app", (await presses("a")) === before + 1);
  });

  await step("Stop using one app keeps the other session working", async () => {
    // Pause ended the tasks: new work brings the rows back.
    check("agent A acts again", (await press(agentA, "a")).ok);
    check("agent B acts again", (await press(agentB, "b")).ok);
    await settled((s) => titles(s.menu).includes(roles.a.name));
    const beforeA = await presses("a");
    const beforeB = await presses("b");
    const name = roles.a.name;
    const pressed = driver("press-sub", name, `Stop using ${name}`);
    check(
      "Stop using pressed in the real submenu",
      pressed.pressed === true,
      pressed,
    );
    const { value: state, ok } = await settled((s) =>
      s.stoppedTargets.some((target) => target.key === roles.a.id),
    );
    records.stoppedTargets = state.stoppedTargets;
    check("the app is stopped", ok, state.stoppedTargets);
    const section = titles(state.menu).indexOf("Stopped by you");
    check(
      "the menu lists it under Stopped by you",
      section >= 0 && state.menu[section + 1]?.title === name,
      titles(state.menu),
    );
    const stopped = await press(agentA, "a");
    check(
      "the stopped app is refused",
      refused(stopped, /stopped/i),
      stopped.error,
    );
    check("nothing reached the stopped app", (await presses("a")) === beforeA);
    check("the unrelated session keeps working", (await press(agentB, "b")).ok);
    check("its press reached its app", (await presses("b")) === beforeB + 1);
  });

  await step("Settings and sounds through the real controls", async () => {
    const opened = driver("press", "Settings…");
    check("Settings pressed in the real menu", opened.pressed === true, opened);
    await screenshot("settings-general", /General/);
    for (const [page, expected] of [
      ["appearance", /Appearance|Cursor/i],
      ["blocked", /Blocked/i],
      ["advanced", /Advance|Reset/i],
    ] as const) {
      const shown = (await native.request("activity", {
        operation: "open_settings",
        page,
      })) as {
        page: string;
      };
      check(`Settings shows ${page}`, shown.page === page, shown);
      await screenshot(`settings-${page}`, expected);
    }
    for (const page of ["general", "appearance", "advanced"]) {
      await native.request("activity", { operation: "open_settings", page });
      if (ax("value", "soundsEnabled").status === 0) break;
    }
    const toggled = ax("press", "soundsEnabled");
    check(
      "the Sounds checkbox is a real control",
      toggled.status === 0,
      toggled.stderr,
    );
    const { ok } = await settled((s) => s.settings.soundsEnabled === true);
    check("the setting took effect", ok);
    // Keeps the item available for the rest of the suite, after the agents' tasks end.
    await native.request("activity", {
      operation: "open_settings",
      page: "general",
    });
    const always = ax("press", "menuBarAlways");
    check(
      "the menu-bar checkbox is a real control",
      always.status === 0,
      always.stderr,
    );
    check(
      "the icon setting took effect",
      (
        await settled(
          (s) => s.settings.menuBarAlways === true && s.statusItemVisible,
        )
      ).ok,
    );
  });

  await step("Stop all, the sound, and the global chord", async () => {
    const before = await presses("b");
    const pressed = driver("press", "Stop all computer use");
    check(
      "Stop all pressed in the real menu",
      pressed.pressed === true,
      pressed,
    );
    const { value: state, ok } = await settled(
      (s) => s.paused && s.stoppedAll && s.operatorActionProbe?.last === "stop",
    );
    check("Stop all applied", ok, {
      paused: state.paused,
      stoppedAll: state.stoppedAll,
    });
    check(
      "the header says it stopped",
      /^Stopped/.test(state.menu[0]?.detail ?? ""),
      state.menu[0],
    );
    const hidden = await until(feedback, (s) =>
      s.cursors.every((cursor) => !cursor.visible),
    );
    check("every cursor is hidden", hidden.ok, hidden.value.cursors);
    const sound = await until(
      feedback,
      (s) => s.soundProbe?.event === "stopped",
    );
    records.sound = sound.value.soundProbe;
    check(
      "the chosen stop sound was asked for once",
      sound.ok && sound.value.soundProbe?.count === 1,
      sound.value.soundProbe,
    );
    await sleep(1500);
    check(
      "the sound is not replayed",
      (await feedback()).soundProbe?.count === 1,
    );
    const blocked = await press(agentB, "b");
    check(
      "every agent is refused",
      refused(blocked, /paused|stopped/i),
      blocked.error,
    );
    check(
      "nothing reached the app after Stop",
      (await presses("b")) === before,
    );
    const resumed = driver("press", "Resume computer use");
    check("Resume pressed after Stop all", resumed.pressed === true, resumed);
    check(
      "Resume cleared Stop all",
      (await settled((s) => !s.paused && !s.stoppedAll)).ok,
    );
    const chord = driver("hotkey");
    check("the global chord was posted", chord.pressed === true, chord);
    check(
      "the global chord leaves no modifier held for later suites",
      chord.modifiersReleased === true,
      chord,
    );
    check(
      "the global chord stops everything",
      (await settled((s) => s.paused && s.stoppedAll)).ok,
    );
    const again = driver("press", "Resume computer use");
    check("Resume pressed after the chord", again.pressed === true, again);
    check(
      "Resume cleared the chord",
      (await settled((s) => !s.paused && !s.stoppedAll)).ok,
    );
  });

  await step("Timeline, Capture Privacy and setup from the menu", async () => {
    const timeline = driver("press", "Activity Timeline…");
    check(
      "Timeline pressed in the real menu",
      timeline.pressed === true,
      timeline,
    );
    await screenshot("timeline", /Activity Timeline|Record activity/i);
    const state = (await native.request("activity", {
      operation: "window_state",
    })) as {
      open: boolean;
      rows: number;
    };
    check("the Timeline window is open", state.open === true, state);
    const dump = JSON.parse(ax("dump").stdout || "[]") as {
      id: string;
      role: string;
    }[];
    check(
      "the Timeline is a native accessible table",
      dump.some((row) => row.id === "activity.table" && row.role === "AXTable"),
    );
    const privacy = driver("press", "Capture Privacy…");
    check(
      "Capture Privacy pressed in the real menu",
      privacy.pressed === true,
      privacy,
    );
    await screenshot("capture-privacy", /Capture Privacy|Never capture/i);
    const setup = driver("press", "Permissions and setup…");
    check(
      "Permissions and setup pressed in the real menu",
      setup.pressed === true,
      setup,
    );
    await screenshot("setup", /Accessibility/i);
    check(
      "setup reports itself shown",
      (await settled((s) => s.setupWindowShown)).ok,
    );
    await native.request("activity", { operation: "close_settings" });
    await screenshot("closed", /.*/);
  });

  await step("Quit through the real menu", async () => {
    await agentA.close();
    await agentB.close();
    native.close();
    const running = () => {
      try {
        process.kill(workerPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // One press: an uncertain Quit is reported, never repeated.
    const quit = driver("press", "Quit Computer Use");
    check("Quit pressed in the real menu", quit.pressed === true, quit);
    const gone = await until(
      async () => running(),
      (value) => !value,
      10_000,
    );
    check("the app exits on Quit", gone.ok);
    const answered = await queryWorker("permissions", socket).then(
      () => true,
      () => false,
    );
    check("nothing answers on the socket after Quit", !answered);
  });

  const seen = await watch.stop();
  records.screen = seen;
  check("the screen watcher ran for the whole suite", seen.started);
  check(
    "no permission or security window appeared",
    seen.prompts.length === 0,
    seen.prompts,
  );
  outcome =
    !stepFailed && checks.every((entry) => entry.ok) ? "passed" : "failed";
} finally {
  await watch.stop().catch(() => undefined);
  await agentA.close().catch(() => {});
  await agentB.close().catch(() => {});
  native.close();
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(
    socket,
    () => queryWorker("permissions", socket),
    5000,
  ).catch(() => false);
  for (const app of apps) app.kill();
  records.endedFixtures = endFixtureProcesses(fixtureDir);
  deleteDomain();
  const passed = checks.filter((entry) => entry.ok).length;
  const failed = checks.length - passed;
  await writeFile(
    resolve(directory, "result.json"),
    JSON.stringify({ outcome, passed, failed, checks, records }, null, 2),
  );
  process.stdout.write(
    `${outcome}: ${passed} passed, ${failed} failed. ${directory}/result.json\n`,
  );
  process.exit(outcome === "passed" ? 0 : 1);
}
