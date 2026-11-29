// Called near the end of rust-browser-api in the guest. These cells are the production assertions
// behind the "browser" and "surfaces" rows of contracts/verification/retained-suites.json.
//
// Failure inventory, written before the cells. Retained closures (legacy browser suite): a
// locator, bound method, array element, frame, page, keyboard or tab saved in one cell stops
// working in a later running cell; after its cell returned, failed, or its task ended (js_reset),
// a timer or an event handler still delivers input or reports success instead of
// background_work_refused. Surface gaps (legacy surfaces suite): nameSession leaves the task's tab
// group untitled; tab.url()/title() disagree with the page; an unknown capability is invented;
// readEvents ignores afterSequence or methods; a call issued but not awaited is dropped when its
// cell returns or throws; an unobserved rejection passes the cell; a coordinate media download
// misses the image; history ignores `from`, or silently drops a non-number `from`/`to` (the
// 24-hour default would then apply unseen); a frame's content is missing from the visible DOM; an
// invalid clipboard PNG is accepted or a PNG item is lost; tabs.new() without a URL is not blank.
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { BrowserContext, Worker } from "playwright-core";
import { cellJson, resultText, type ToolResult } from "./rust-js-connection.js";

type Cell = (code: string, error?: RegExp) => Promise<unknown>;
const json = JSON.stringify;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC";

/** Saved Playwright objects across returned, failed and ended cells. */
export async function retainedClosureScenarios(input: {
  cell: Cell;
  client: Client;
  context: BrowserContext;
  rootUrl: string;
  findings: Record<string, unknown>;
}) {
  const { cell, client, context, rootUrl, findings } = input;
  // A claimed user tab, so js_reset (the ended task) does not close the page being watched.
  const url = new URL("/parity?retained-closures", rootUrl).href;
  const page = await context.newPage();
  await page.goto(url);
  const count = () =>
    page.evaluate(() => (window as unknown as { pcount?: number }).pcount ?? 0);
  await cell(
    `var retainedTab=await cua.getTab({url:${json(url)}});var retainedPage=retainedTab.playwright;var retainedLocator=retainedPage.getByRole('button',{name:'Parity count',exact:true});var retainedClick=retainedLocator.click;var retainedArray=await retainedPage.locator('#p-count').all();var retainedFrame=retainedPage.mainFrame();var retainedKeyboard=retainedPage.keyboard;var retainedBox=await retainedLocator.boundingBox();var retainedLate={};var retainedAttempt=async label=>{const out={};for(const [name,act] of [['locator',()=>retainedLocator.click()],['method',()=>retainedClick()],['array',()=>retainedArray[0].click()],['frame',()=>retainedFrame.click('#p-count')],['page',()=>retainedPage.click('#p-count')],['keyboard',()=>retainedKeyboard.press('Enter')],['tab',()=>retainedTab.cua.click({x:retainedBox.x+5,y:retainedBox.y+5})]]){try{await act();out[name]='ALLOWED';}catch(error){out[name]=String(error?.message??error).slice(0,200);}}retainedLate[label]=out;};if(retainedArray.length!==1)throw new Error('array '+retainedArray.length);`,
  );
  const before = await count();
  await cell(
    "await retainedLocator.click();await retainedClick();await retainedArray[0].click();await retainedFrame.click('#p-count');await retainedPage.click('#p-count');await retainedTab.cua.click({x:retainedBox.x+5,y:retainedBox.y+5});",
  );
  assert.equal(
    (await count()) - before,
    6,
    "a later running cell reuses the saved locator, method, array, frame, page and tab",
  );
  const quiet = async (label: string, code: string, error?: RegExp) => {
    const start = await count();
    await cell(code, error);
    await Bun.sleep(800);
    const clicks = (await count()) - start;
    findings[`retained ${label}`] = { clicks };
    assert.equal(clicks, 0, `${label}: no input after the cell ended`);
  };
  await quiet(
    "timer after return",
    "setTimeout(()=>retainedAttempt('timer'),150);nodeRepl.write('returned');",
  );
  await quiet(
    "timer after a failed cell",
    "setTimeout(()=>retainedAttempt('failed'),150);throw new Error('retained-cell-failure');",
    /retained-cell-failure/,
  );
  const handlerStart = await count();
  await cell(
    "retainedPage.on('request',request=>{if(request.url().includes('retained-late-request'))retainedAttempt('handler');});nodeRepl.write('registered');",
  );
  await page.evaluate(() => fetch("/retained-late-request").catch(() => {}));
  await Bun.sleep(800);
  const late = cellJson(
    (await cell("nodeRepl.write(JSON.stringify(retainedLate));")) as ToolResult,
  ) as Record<string, Record<string, string>>;
  findings.retainedLate = late;
  // A late callback may run local JavaScript, but every computer-use call it makes is refused.
  for (const [label, results] of Object.entries(late))
    for (const [name, value] of Object.entries(results))
      assert.match(value, /background_work_refused/, `${label} ${name}`);
  assert.equal(await count(), handlerStart, "no input from a late handler");
  // Ending the task (js_reset) also ends a timer it scheduled, and its references are gone.
  const endStart = await count();
  await cell(
    "setTimeout(()=>retainedAttempt('ended'),300);nodeRepl.write('scheduled');",
  );
  await client.callTool({ name: "js_reset", arguments: {} });
  await Bun.sleep(900);
  assert.equal(await count(), endStart, "no input after the task ended");
  const gone = await cell("nodeRepl.write(typeof retainedLocator);");
  assert.match(resultText(gone as ToolResult), /undefined/);
  await page.close();
}

/** Legacy surfaces scenarios with no earlier production assertion (see the coverage map). */
export async function retainedSurfaceGaps(input: {
  cell: Cell;
  worker: Worker;
  rootUrl: string;
  findings: Record<string, unknown>;
}) {
  const { cell, worker, rootUrl, findings } = input;
  const plainUrl = new URL("/parity-plain?retained-gap", rootUrl).href;
  const framedUrl = new URL("/parity?retained-gap", rootUrl).href;
  await cell(
    `var gapBrowser=await cua.getBrowser();var gapTab=await gapBrowser.tabs.new({url:${json(plainUrl)}});var gap=gapTab.playwright;await gap.waitForLoadState({state:'domcontentloaded',timeoutMs:5000});if(await gapTab.url()!==${json(plainUrl)})throw new Error('tab.url '+await gapTab.url());if(await gapTab.title()!=='Parity plain')throw new Error('tab.title '+await gapTab.title());await gapBrowser.nameSession('retained surfaces');`,
  );
  const titles = await worker.evaluate(async () =>
    (await chrome.tabGroups.query({})).map((group) => group.title ?? ""),
  );
  findings.groupTitles = titles;
  assert.ok(
    titles.some((title) => title.includes("retained surfaces")),
    "nameSession titles the task's tab group",
  );
  await cell(
    "await gapTab.capabilities.get('unknown')",
    /Unsupported capability/,
  );
  await cell(
    "var gapCdp=await gapTab.capabilities.get('cdp');var gapCursor=await gapCdp.readEvents();await gap.evaluate(()=>console.info('retained-event-marker'));var gapEvents;for(let attempt=0;attempt<20;attempt++){gapEvents=await gapCdp.readEvents({afterSequence:gapCursor.cursor,methods:['Runtime.consoleAPICalled'],limit:20});if(gapEvents.events.length)break;await gap.waitForTimeout(100);}if(!gapEvents.events.length||gapEvents.events.some(e=>e.method!=='Runtime.consoleAPICalled'||e.sequence<=gapCursor.cursor))throw new Error('events '+JSON.stringify(gapEvents).slice(0,300));",
  );
  // Issued calls belong to their cell: one not awaited still settles, also after a throw.
  const issued = Date.now();
  await cell("gap.waitForTimeout(220);nodeRepl.write('issued');");
  assert.ok(Date.now() - issued >= 200, "an issued call settles before return");
  await cell(
    "gap.locator('#plain-double').dblclick();throw new Error('after-issued-action');",
    /after-issued-action/,
  );
  await cell(
    "var gapDoubled=await gap.evaluate(()=>window.doubled);if(gapDoubled!==1)throw new Error('issued action '+gapDoubled);",
  );
  const caught = await cell(
    "try{await gap.locator('#missing').click({timeout:100});}catch(error){nodeRepl.write('caught');}",
  );
  assert.match(resultText(caught as ToolResult), /caught/);
  await cell(
    "gap.locator('#missing').click({timeout:100});",
    /locator_not_found/,
  );
  await cell(
    "var gapBox=await gap.locator('#plain-image').boundingBox();var gapMedia=await gapTab.cua.downloadMedia({x:gapBox.x+5,y:gapBox.y+5});if(!/parity-image|\\.png/.test(JSON.stringify(gapMedia)))throw new Error('media '+JSON.stringify(gapMedia).slice(0,300));",
  );
  await cell(
    "var gapRecent=await gapBrowser.history({queries:['parity-plain'],from:Date.now()-1800000,limit:20});if(!gapRecent.some(row=>row.url.includes('/parity-plain')))throw new Error('history from '+JSON.stringify(gapRecent).slice(0,300));if((await gapBrowser.history({queries:['parity-plain'],from:Date.now()+60000,limit:20})).length)throw new Error('history ignores from');",
  );
  await cell(
    "await gapBrowser.history({queries:['parity-plain'],from:'2026-01-01'})",
    /epoch milliseconds/,
  );
  await cell(
    `var gapFramed=await gapBrowser.tabs.new({url:${json(framedUrl)}});await gapFramed.playwright.waitForLoadState('load');var gapDom=await gapFramed.dom_cua.get_visible_dom();if(gapDom.frames.length<2||!gapDom.frames.flatMap(f=>f.nodes).some(n=>n.name==='Inner parity'))throw new Error('frame dom '+JSON.stringify(gapDom.frames.map(f=>f.url)));await gapFramed.close();`,
  );
  await cell(
    `await gapTab.clipboard.write([{entries:[{mimeType:'text/plain',text:'retained plain'},{mimeType:'image/png',base64:${json(png)}}]}]);var gapClip=await gapTab.clipboard.read();if(!gapClip.some(item=>item.entries.some(entry=>entry.mimeType==='image/png'&&entry.base64)))throw new Error('png clipboard '+JSON.stringify(gapClip).slice(0,300));`,
  );
  await cell(
    "await gapTab.clipboard.write([{entries:[{mimeType:'image/png',base64:'invalid'}]}])",
    /./,
  );
  await cell(
    "var gapBlank=await gapBrowser.tabs.new();if(await gapBlank.url()!=='about:blank')throw new Error('blank '+await gapBlank.url());await gapBlank.close();await gapTab.close();",
  );
}
