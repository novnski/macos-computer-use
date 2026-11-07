import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function phase1(suiteContext: {
  context: typeof import("./transfers.js").context;
  dir: typeof import("./transfers.js").dir;
  record: typeof import("./transfers.js").record;
  extensionId: typeof import("./transfers.js").extensionId;
  origin: typeof import("./transfers.js").origin;
  until: typeof import("./transfers.js").until;
  client: typeof import("./transfers.js").client;
  js: typeof import("./transfers.js").js;
  digest: typeof import("./transfers.js").digest;
  root: typeof import("./transfers.js").root;
  jsonOutput: typeof import("./transfers.js").jsonOutput;
  bytes: typeof import("./transfers.js").bytes;
  uploadRows: typeof import("./transfers.js").uploadRows;
  download: typeof import("./transfers.js").download;
  plainBytes: typeof import("./transfers.js").plainBytes;
  requests: typeof import("./transfers.js").requests;
  blobBytes: typeof import("./transfers.js").blobBytes;
}) {
  const {
    context,
    dir,
    record,
    extensionId,
    origin,
    until,
    client,
    js,
    digest,
    root,
    jsonOutput,
    bytes,
    uploadRows,
    download,
    plainBytes,
    requests,
    blobBytes,
  } = suiteContext;

  const browser = context.browser();
  assert.ok(browser);
  const setup = await browser.newBrowserCDPSession();
  const processes = await setup.send("SystemInfo.getProcessInfo");
  const browserPid = processes.processInfo.find(
    (row) => row.type === "browser",
  )?.id;
  assert.ok(browserPid);
  const command = execFileSync(
    "ps",
    ["-p", String(browserPid), "-o", "command="],
    { encoding: "utf8" },
  );
  assert.ok(
    command.includes("--use-mock-keychain") &&
      command.includes("--password-store=basic") &&
      command.includes(resolve(dir, "profile")),
  );
  record(
    "isolated managed browser uses mock Keychain and basic test password store",
    { browserPid, headless: true, profile: resolve(dir, "profile") },
  );
  // Playwright configures downloads when launching. Restore defaults only in this isolated test
  // browser so the product cannot pass accidentally through the test controller's download setup.
  await setup.send("Browser.setDownloadBehavior", {
    behavior: "default",
    eventsEnabled: false,
  });
  await setup.detach();
  const workerUrl = `chrome-extension://${extensionId}/background.js`;
  const extension =
    context.serviceWorkers().find((worker) => worker.url() === workerUrl) ??
    (await context.waitForEvent("serviceworker", {
      predicate: (worker) => worker.url() === workerUrl,
    }));
  const aPage = await context.newPage();
  await aPage.goto(`${origin}/target/a`);
  const bPage = await context.newPage();
  await bPage.goto(`${origin}/target/b`);
  const userPage = await context.newPage();
  await userPage.goto(`${origin}/target/user`);
  const instance = await extension.evaluate(async () =>
    String((await chrome.storage.local.get("instanceId")).instanceId),
  );
  const a = await client("transfer-a");
  await until(
    async () =>
      JSON.parse(
        jsonOutput(
          (
            await js(
              a,
              "nodeRepl.write(JSON.stringify({evidence:{browsers:JSON.stringify(await cua.browsers.list())}}))",
            )
          ).text,
        ).evidence.browsers as string,
      ) as { id: string }[],
    (items) => items.some((item) => item.id === instance),
    15000,
  );
  const b = await client("transfer-b");
  const bind = (tab: string) =>
    `var t=await cua.getTab({url:${JSON.stringify(`${origin}/target/${tab}`)}},{browser:${JSON.stringify(instance)}});`;
  await js(a, bind("a"));
  await js(b, bind("b"));
  record("two independent MCP owners connected through the real extension");
  record(
    "runtime bundle hashes",
    Object.fromEntries(
      await Promise.all(
        ["mcu-server", "mcu-browser-host"].map(async (name) => [
          name,
          digest(await readFile(resolve(root, "dist", name))),
        ]),
      ),
    ),
  );
  const nullReply = await js(
    a,
    "await t.playwright.exposeBinding('bridgeNull',()=>null); nodeRepl.write(JSON.stringify({evidence:{direct:await t.playwright.evaluate(()=>null),callback:await t.playwright.evaluate(()=>globalThis.bridgeNull())}}));",
  );
  assert.deepEqual(jsonOutput(nullReply.text).evidence, {
    direct: null,
    callback: null,
  });
  record("explicit null survives browser results and callbacks");
  const fileA = resolve(dir, 'first "quoted" ü.txt');
  const fileB = resolve(dir, "large binary.bin");
  const uploadA = Buffer.from("Upload Unicode: șț 日本語\n");
  const uploadB = Buffer.concat([bytes, bytes, bytes]);
  await writeFile(fileA, uploadA);
  await writeFile(fileB, uploadB);
  await js(
    a,
    `var choose=t.playwright.waitForEvent('filechooser'); await t.playwright.getByRole('button',{name:'Choose files',exact:true}).click(); var chooser=await choose; nodeRepl.write(JSON.stringify({evidence:{multiple:chooser.isMultiple()}})); await chooser.setFiles(${JSON.stringify([fileA, fileB])}); await t.playwright.getByRole('button',{name:'Upload files',exact:true}).click();`,
  );
  await until(
    async () => uploadRows,
    (rows) => rows.length === 1,
  );
  assert.deepEqual(uploadRows[0]?.files, [
    {
      name: fileA.split("/").at(-1),
      size: uploadA.length,
      sha256: digest(uploadA),
    },
    {
      name: fileB.split("/").at(-1),
      size: uploadB.length,
      sha256: digest(uploadB),
    },
  ]);
  record(
    "real multipart upload preserves Unicode names and large binary bytes",
    uploadRows[0],
  );
  await js(
    a,
    "await t.playwright.getByLabel('Files',{exact:true}).setInputFiles([]);",
  );
  assert.equal(
    await aPage
      .locator("#files")
      .evaluate((input: HTMLInputElement) => input.files?.length),
    0,
  );
  record("file selection cleared without a native dialog");
  await js(
    a,
    `await t.playwright.goto(${JSON.stringify(`${origin}/target/a`)}); try { await chooser.setFiles(${JSON.stringify(fileA)}); throw Error('stale chooser accepted'); } catch(error) { if(String(error).includes('stale chooser accepted')) throw error; nodeRepl.write('stale chooser refused'); }`,
  );
  record("stale file chooser refused after navigation");
  await download(a, "Download file");
  const copy = resolve(dir, "saved copy.bin");
  await js(a, `await got.saveAs(${JSON.stringify(copy)});`);
  assert.equal(digest(await readFile(copy)), digest(bytes));
  record("Download.saveAs preserves verified bytes", copy);
  await download(a, "Download redirect");
  const named = await download(a, "Download attribute", plainBytes);
  assert.equal(named.filename, "attribute name.txt");
  const sanitized = await download(a, "Download unsafe name");
  assert.ok(!String(sanitized.filename).includes("/"));
  await download(a, "Download POST", bytes, "button");
  assert.equal(requests.get("post:token=a"), 1);
  record("authenticated POST downloaded once without re-fetch");
  await aPage.evaluate(() => {
    const state = globalThis as unknown as {
      anchorCalls: number;
      testClick: typeof HTMLAnchorElement.prototype.click;
      previousClick: typeof HTMLAnchorElement.prototype.click;
      previousDescriptor?: PropertyDescriptor;
    };
    state.anchorCalls = 0;
    state.previousClick = HTMLAnchorElement.prototype.click;
    state.previousDescriptor = Object.getOwnPropertyDescriptor(
      HTMLAnchorElement.prototype,
      "click",
    );
    state.testClick = function (this: HTMLAnchorElement) {
      state.anchorCalls++;
      state.previousClick.call(this);
    };
    Object.defineProperty(HTMLAnchorElement.prototype, "click", {
      configurable: true,
      writable: true,
      value: state.testClick,
    });
  });
  await download(a, "Download Blob", blobBytes, "button");
  await download(a, "Download detached Blob", blobBytes, "button");
  const restoredClick = await aPage.evaluate(() => {
    const state = globalThis as unknown as {
      anchorCalls: number;
      testClick: typeof HTMLAnchorElement.prototype.click;
      previousDescriptor?: PropertyDescriptor;
    };
    const result = {
      exactImplementation:
        HTMLAnchorElement.prototype.click === state.testClick,
      calls: state.anchorCalls,
    };
    if (state.previousDescriptor)
      Object.defineProperty(
        HTMLAnchorElement.prototype,
        "click",
        state.previousDescriptor,
      );
    else Reflect.deleteProperty(HTMLAnchorElement.prototype, "click");
    return result;
  });
  assert.deepEqual(restoredClick, { exactImplementation: true, calls: 2 });
  record(
    "temporary Blob hook delegates once and restores the page's own click implementation",
    restoredClick,
  );
  return { browserPid, aPage, a, b, bind };
}
