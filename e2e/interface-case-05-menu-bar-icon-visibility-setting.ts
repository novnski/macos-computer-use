export async function scenario5(suiteContext: {
  call: typeof import("./interface.js").call;
  until: typeof import("./interface.js").until;
  feedback: typeof import("./interface.js").feedback;
  check: typeof import("./interface.js").check;
  writeSettings: typeof import("./interface.js").writeSettings;
}) {
  const { call, until, feedback, check, writeSettings } = suiteContext;

  await call("turn_ended");
  const idle = await until(
    feedback,
    (value) => value.statusItemVisible === false,
  );
  check("idle: icon hidden by default", idle.ok);
  await writeSettings({ menuBarAlways: true });
  const always = await until(
    feedback,
    (value) => value.statusItemVisible === true,
  );
  check("always: icon shown while idle", always.ok);
  await writeSettings({ menuBarAlways: false });
  const hiddenAgain = await until(
    feedback,
    (value) => value.statusItemVisible === false,
  );
  check("back to while-active: hidden while idle", hiddenAgain.ok);
}
