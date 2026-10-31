export async function scenario3(suiteContext: {
  command: typeof import("./interface.js").command;
  fixtureState: typeof import("./interface.js").fixtureState;
  until: typeof import("./interface.js").until;
  agentCursor: typeof import("./interface.js").agentCursor;
  near: typeof import("./interface.js").near;
  check: typeof import("./interface.js").check;
  sleep: typeof import("./interface.js").sleep;
  press: typeof import("./interface.js").press;
}) {
  const {
    command,
    fixtureState,
    until,
    agentCursor,
    near,
    check,
    sleep,
    press,
  } = suiteContext;

  await command("target", "move 260 240");
  let target = await fixtureState("target");
  let followed = await until(
    agentCursor,
    (value) =>
      value?.shadow?.visible === true &&
      near(value.shadow.targetBounds, target.frame),
  );
  check("moved: shadow returns at the new frame", followed.ok, {
    shadow: followed.value?.shadow,
    frame: target.frame,
  });
  check(
    "moved: still directly below the window",
    followed.value?.shadow.directlyBelowTarget === true,
  );
  await command("target", "resize 560 320");
  target = await fixtureState("target");
  followed = await until(
    agentCursor,
    (value) =>
      value?.shadow?.visible === true &&
      near(value.shadow.targetBounds, target.frame),
  );
  check("resized: shadow returns at the new size", followed.ok, {
    shadow: followed.value?.shadow,
    frame: target.frame,
  });
  await command("target", "cover");
  const covered = await agentCursor();
  check(
    "covered: shadow stays directly below the target",
    covered?.shadow.directlyBelowTarget === true,
    covered?.shadow,
  );
  await command("target", "raise");
  followed = await until(
    agentCursor,
    (value) => value?.shadow?.directlyBelowTarget === true,
  );
  check(
    "raised: shadow re-ordered below the window",
    followed.ok,
    followed.value?.shadow,
  );
  await command("target", "uncover");
  await command("target", "minimize");
  const hidden = await until(
    agentCursor,
    (value) => value?.shadow?.visible === false,
  );
  check("minimized: shadow hidden", hidden.ok, hidden.value?.shadow);
  await command("target", "restore");
  await sleep(800);
  const again = await press("target");
  const back = await until(
    agentCursor,
    (value) => value?.shadow?.visible === true,
  );
  check(
    "restored and used again: shadow back",
    again.ok && back.ok,
    back.value?.shadow,
  );
}
