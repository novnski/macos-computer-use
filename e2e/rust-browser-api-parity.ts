// RM-053 parity cells, run only inside the guest by rust-browser-api against real Chrome.
//
// Failure inventory, written before the implementation. "Gap" names what main actually did.
// 1. Collection: cua.browsers.getForUrl did not exist. A missing URL, two tabs with one URL or a
//    non-string must refuse, never pick a browser.
// 2. Download listeners: on('download') registered a callback that never fired, so a task waited
//    forever. It must refuse immediately and name the awaited pattern.
// 3. domSnapshot: it returned an accessibility diff on the second call and skipped frames. It must
//    be complete every time, include same-process frames, work on a Frame, and name a frame it
//    could not read instead of dropping it.
// 4. ariaSnapshot: did not exist. It must never reveal a password value, must stay bounded and
//    must scope to its locator.
// 5. dom_cua: `tag` was the role; a click that opened a dialog blocked instead of reporting
//    dialog_pending; a click expired its own node id although the node was still present.
// 6. Capabilities: browser viewport/visibility lacked the documented documentation().
// 7. Handles: page.$, page.$$, locator.elementHandle(s) and frame.frameElement did not exist. A
//    missing selector gives null or [], an ambiguous elementHandle is a strict-mode refusal, and a
//    handle must not survive navigation.
// 8. Redirects: every hop shared one Request, so url() reported the first hop forever and a route
//    could match the wrong URL. Each hop needs its own Request linked both ways, and a redirect
//    response must not return the final body.
// 9. Headers: headerValue/headerValues/headersArray did not exist; lookup is case-insensitive.
// 10. setContent/addScriptTag/addStyleTag did not exist. Old refs must expire after setContent, a
//     failed external load must reject, `path` (a host file read) must refuse.
// 11. Viewport/media: setViewportSize/viewportSize/emulateMedia did not exist. Invalid values
//     refuse before CDP; the new size is read back from the page, not assumed.
// 12. isClosed did not exist; page.tap/setChecked and locator.frameLocator/page were missing.
import assert from "node:assert/strict";
import {
  browserSurfaceResponse,
  verifyDocumentedSurface,
} from "./rust-browser-api-surface";
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";
import { resultText, type ToolResult } from "./rust-js-connection";

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html" } });

export function browserParityResponse(request: Request): Response | undefined {
  const surface = browserSurfaceResponse(request);
  if (surface) return surface;
  const url = new URL(request.url);
  if (url.pathname === "/parity-frame")
    return html(
      `<!doctype html><title>Parity child</title><button>Inner parity</button>`,
    );
  if (url.pathname === "/parity-start")
    return new Response(null, {
      status: 302,
      headers: { location: "/parity-end", "x-parity-hop": "first" },
    });
  if (url.pathname === "/parity-end")
    return new Response("final-body", {
      headers: { "X-Parity-Value": "end", "content-type": "text/plain" },
    });
  // Evaluation is refused on a page with a password field, so secure reads use their own page.
  if (url.pathname === "/parity-secret")
    return html(
      `<!doctype html><title>Parity secret</title><h1>Secret</h1><input id="p-secret" type="password" aria-label="Parity secret" value="parity-secret-value">`,
    );
  if (url.pathname !== "/parity") return;
  return html(`<!doctype html><title>Parity</title><h1>Parity heading</h1>
<input id="p-name" aria-label="Parity name" value="visible-value">
<input id="p-check" type="checkbox" aria-label="Parity check">
<button id="p-count" onclick="window.pcount=(window.pcount??0)+1">Parity count</button>
<button id="p-dialog" onclick="window.answer=confirm('parity dialog')">Parity dialog</button>
<button class="twin">Twin</button><button class="twin">Twin</button>
<iframe title="Parity child" src="/parity-frame"></iframe>`);
}

export async function verifyBrowserParity(
  cell: BrowserCompatCell,
  rootUrl: string,
) {
  const url = new URL("/parity", rootUrl).href;
  const text = async (code: string) =>
    resultText((await cell(code)) as ToolResult);
  await cell(
    `var parityTab=await browser.tabs.new({url:${JSON.stringify(url)}});var par=parityTab.playwright;await par.waitForURL(${JSON.stringify(url)});await par.waitForLoadState();`,
  );

  // 1. Collection access.
  await cell(
    `var byUrl=await cua.browsers.getForUrl(${JSON.stringify(url)});if(byUrl.id!==browser.id)throw new Error('getForUrl browser');`,
  );
  await cell(
    `await cua.browsers.getForUrl(${JSON.stringify(`${url}?absent`)})`,
    /browser_url_not_found/,
  );
  await cell(`await cua.browsers.getForUrl(7)`, /exact text/);
  await cell(
    `var parityTwin=await browser.tabs.new({url:${JSON.stringify(url)}});await parityTwin.playwright.waitForURL(${JSON.stringify(url)});`,
  );
  await cell(
    `await cua.browsers.getForUrl(${JSON.stringify(url)})`,
    /ambiguous_browser_url/,
  );
  await cell(`await parityTwin.close();`);

  // 2. Download listeners.
  await cell(`par.on('download',()=>{})`, /download_listener_unsupported/);
  await cell(
    `par.prependListener('download',()=>{})`,
    /download_listener_unsupported/,
  );

  // 3 and 4. Snapshots.
  const first = await text(
    `var dom1=await par.domSnapshot();var dom2=await par.domSnapshot();if(dom1!==dom2)throw new Error('domSnapshot must not diff');nodeRepl.write(dom1);`,
  );
  assert.match(first, /heading "Parity heading" \[level=1\]/);
  assert.match(first, /textbox "Parity name": "visible-value"/);
  assert.match(first, /Frame .*\/parity-frame:\n/);
  assert.match(first, /button "Inner parity"/);
  assert.match(
    await text(`nodeRepl.write(await par.frames()[1].domSnapshot())`),
    /Inner parity/,
  );
  const scoped = await text(
    `nodeRepl.write(await par.locator('#p-count').ariaSnapshot())`,
  );
  assert.equal(scoped.trim().split("\n").at(-1), '- button "Parity count"');
  const secretUrl = new URL("/parity-secret", rootUrl).href;
  const secret = await text(
    `var secretTab=await browser.tabs.new({url:${JSON.stringify(secretUrl)}});var sec=secretTab.playwright;await sec.waitForURL(${JSON.stringify(secretUrl)});await sec.waitForLoadState();nodeRepl.write(await sec.domSnapshot());`,
  );
  assert.ok(!secret.includes("parity-secret-value"), "secure value leaked");
  assert.match(secret, /textbox "Parity secret"/);
  await cell(`await sec.locator('#p-secret').ariaSnapshot()`, /secure_field/);
  await cell(`await secretTab.close();`);

  // 5. dom_cua.
  await cell(
    `var parDom=await parityTab.dom_cua.get_visible_dom();var parNodes=parDom.frames.flatMap(f=>f.nodes);var nameNode=parNodes.find(n=>n.name==='Parity name');if(nameNode.tag!=='input')throw new Error('dom tag '+nameNode.tag);var countNode=parNodes.find(n=>n.name==='Parity count');if(countNode.tag!=='button')throw new Error('button tag');await parityTab.dom_cua.click({node_id:countNode.node_id});await parityTab.dom_cua.click({node_id:countNode.node_id});if(await par.evaluate(()=>window.pcount)!==2)throw new Error('id must survive its own click');`,
  );
  await cell(
    `await parityTab.dom_cua.click({node_id:parNodes.find(n=>n.name==='Parity dialog').node_id})`,
    /dialog_pending/,
  );
  await cell(
    `var parDialog=await parityTab.getJsDialog();if(parDialog?.type!=='confirm')throw new Error('dialog');await parDialog.accept();if(await par.evaluate(()=>window.answer)!==true)throw new Error('dialog answer');`,
  );
  await cell(
    `await parityTab.dom_cua.get_visible_dom();await parityTab.dom_cua.click({node_id:countNode.node_id})`,
    /stale/,
  );

  // 6. Capabilities.
  await cell(
    `for(const id of (await browser.capabilities.list()).map(c=>c.id)){const capability=await browser.capabilities.get(id);if(typeof await capability.documentation()!=='string')throw new Error('capability docs '+id);}for(const id of (await parityTab.capabilities.list()).map(c=>c.id)){const capability=await parityTab.capabilities.get(id);if(typeof await capability.documentation()!=='string')throw new Error('tab capability docs '+id);}`,
  );

  // 7 and 12. Handles and small members.
  await cell(
    `if(await par.$('#absent')!==null)throw new Error('$ null');if((await par.$$('#absent')).length!==0)throw new Error('$$ empty');if((await par.$$('.twin')).length!==2)throw new Error('$$ count');var parHandle=await par.$('#p-count');await parHandle.click();if(await par.evaluate(()=>window.pcount)!==3)throw new Error('handle click');var ownerFrame=par.frames()[1];var ownerHandle=await ownerFrame.frameElement();if(await ownerHandle.getAttribute('title')!=='Parity child')throw new Error('frameElement');if(ownerFrame.page()!==par)throw new Error('frame page');if(par.locator('#p-count').page()!==par)throw new Error('locator page');if(await par.locator('body').frameLocator('iframe').getByRole('button').textContent()!=='Inner parity')throw new Error('locator frameLocator');await par.setChecked('#p-check',true);if(!(await par.isChecked('#p-check')))throw new Error('setChecked');await par.tap('#p-count');if(await par.evaluate(()=>window.pcount)!==4)throw new Error('tap');if(par.isClosed())throw new Error('isClosed');`,
  );
  await cell(
    `await par.locator('.twin').elementHandle()`,
    /strict_mode_violation/,
  );

  // 8 and 9. Redirect hops and headers.
  const start = new URL("/parity-start", rootUrl).href;
  const end = new URL("/parity-end", rootUrl).href;
  await cell(
    `var parEnd=par.waitForResponse(${JSON.stringify(end)});await par.evaluate(u=>{fetch(u)},${JSON.stringify(start)});var parFinal=await parEnd;var endRequest=parFinal.request();if(endRequest.url()!==${JSON.stringify(end)})throw new Error('final hop url '+endRequest.url());var startRequest=endRequest.redirectedFrom();if(startRequest?.url()!==${JSON.stringify(start)})throw new Error('first hop');if(startRequest.redirectedTo()!==endRequest)throw new Error('hop link');var firstResponse=await startRequest.response();if(firstResponse?.status()!==302)throw new Error('redirect response');if(await firstResponse.headerValue('X-PARITY-HOP')!=='first')throw new Error('headerValue');if((await firstResponse.headerValues('x-parity-hop'))[0]!=='first')throw new Error('headerValues');if(!(await firstResponse.headersArray()).some(h=>h.name.toLowerCase()==='x-parity-hop'))throw new Error('headersArray');if(await parFinal.text()!=='final-body')throw new Error('final body');`,
  );
  await cell(`await firstResponse.body()`, /response_body_unavailable/);

  // 10. Injected content.
  await cell(
    `var styleTag=await par.addStyleTag({content:'#p-count{color:rgb(1,2,3)}'});if(await styleTag.evaluate(e=>e.tagName)!=='STYLE')throw new Error('style tag');if(await par.locator('#p-count').evaluate(e=>getComputedStyle(e).color)!=='rgb(1, 2, 3)')throw new Error('style effect');await par.addScriptTag({content:'window.parityScript=7'});if(await par.evaluate(()=>window.parityScript)!==7)throw new Error('script tag');`,
  );
  await cell(
    `await par.addScriptTag({path:'/etc/hosts'})`,
    /unsupported browser option/,
  );
  await cell(`await par.addStyleTag({})`, /exactly one/);
  await cell(
    `await par.addScriptTag({url:${JSON.stringify(new URL("/parity-missing.js", rootUrl).href)}})`,
    /script_tag_load_failed|evaluation|Failed/,
  );

  // 11. Viewport and media.
  await cell(
    `if(par.viewportSize()!==null)throw new Error('initial viewport');await par.setViewportSize({width:811,height:613});if(par.viewportSize().width!==811)throw new Error('viewportSize');if((await par.evaluate(()=>innerWidth))!==811)throw new Error('readback');await par.emulateMedia({colorScheme:'dark'});if(!(await par.evaluate(()=>matchMedia('(prefers-color-scheme: dark)').matches)))throw new Error('dark');await par.emulateMedia({media:'print'});if(!(await par.evaluate(()=>matchMedia('print').matches&&matchMedia('(prefers-color-scheme: dark)').matches)))throw new Error('media keeps colorScheme');await par.emulateMedia({media:null,colorScheme:null});if(await par.evaluate(()=>matchMedia('print').matches))throw new Error('media reset');`,
  );
  await cell(`await par.setViewportSize({width:0,height:10})`, /integers/);
  await cell(
    `await par.emulateMedia({colorScheme:'blue'})`,
    /invalid colorScheme/,
  );

  // setContent runs last because it replaces the document the earlier cells use.
  await cell(
    `var beforeContent=await parityTab.snapshotData({emit:false});var oldRef=beforeContent.elements.find(e=>e.name==='Parity count').ref;await par.setContent('<title>Replaced</title><button>Replaced button</button>');if(await par.getByRole('button',{name:'Replaced button'}).count()!==1)throw new Error('setContent');`,
  );
  await cell(`await parityTab.click(oldRef)`, /stale_ref|unknown_ref/);
  await cell(
    `await parHandle.textContent()`,
    /stale|detached|not_found|disposed|unavailable/i,
  );
  await cell(
    `await parityTab.close();if(!par.isClosed())throw new Error('isClosed after close');`,
  );
  await verifyDocumentedSurface(cell, rootUrl);
}
