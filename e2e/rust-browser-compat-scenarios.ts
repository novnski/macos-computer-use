import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { eventually } from "./rust-action-settle-helpers.js";
import {
  browserFileMarkup,
  browserFileResponse,
  verifyBrowserFileScenarios,
} from "./rust-browser-file-scenarios";
import { verifyBrowserHandleScenarios } from "./rust-browser-handle-scenarios";
import {
  browserSnapshotResponse,
  verifyBrowserSnapshotScenarios,
} from "./rust-browser-snapshot-scenarios";
// Failure inventory written before the compatibility implementation. This helper runs only in
// the VM's real Chrome/Rust API suite, whose repeatable JSON artifact retains every cell.
// 1. Chaining escapes its parent; nth/filter order, regex, has/hasNot or shadow roots drift.
// 2. Navigation detaches a frame/ref; an iframe enters a blocked URL; another task reuses it.
// 3. Evaluation or a handle leaks password content, survives navigation, or escapes its tab.
// 4. Input reaches a covered/secure/blocked element; selection/drag lose state; keys remain down.
// 5. Routes outlive their client; requests stay paused; event loss or expired callbacks act.
export type BrowserCompatCell = (
  code: string,
  error?: RegExp,
) => Promise<unknown>;
export function browserCompatResponse(
  request: Request,
): Response | Promise<Response> | undefined {
  const snapshots = browserSnapshotResponse(request);
  if (snapshots) return snapshots;
  const upload = browserFileResponse(request);
  if (upload) return upload;
  const url = new URL(request.url);
  if (url.pathname === "/compat-api")
    return Response.json({ source: "network", url: url.pathname });
  const html = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html" } });
  if (url.pathname === "/compat-frame")
    return html(
      `<!doctype html><title>Compatibility child</title><button onclick="this.textContent='Child done'">Child action</button><iframe title="Nested" src="/compat-nested"></iframe>`,
    );
  if (url.pathname === "/compat-nested")
    return html(
      `<!doctype html><button onclick="this.textContent='Nested done'">Nested action</button>`,
    );
  if (url.pathname !== "/compat") return;
  return html(`<!doctype html><title>Browser compatibility</title>
<style>body{font:18px system-ui;padding:20px}button,input,select{font:inherit;margin:8px}#drag{position:absolute;left:40px;top:500px;background:green;width:100px;height:60px}iframe{display:block;width:550px;height:150px}</style>
<section><article data-testid="row"><h2>Alpha</h2><button onclick="window.count++;document.querySelector('#count').textContent=window.count">Add Alpha</button></article><article data-testid="row"><h2>Beta</h2><button>Add Beta</button></article></section>
<label>Note <input id="note" aria-label="Note"></label><select multiple aria-label="Choices"><option value="one">One</option><option value="two">Two</option></select><input id="check" type="checkbox" aria-label="Enabled"><div id="editor" contenteditable="true" aria-label="Editor"></div>
<button id="event" onclick="console.log('compat-event');fetch('/compat-api').then(r=>r.json()).then(v=>document.querySelector('#response').textContent=v.source)">Fetch data</button><span id="response"></span><span id="count">0</span><div id="host"></div>${browserFileMarkup}
<iframe title="Child" name="child" src="/compat-frame"></iframe><div id="drag" role="button" aria-label="Drag item">Drag item</div>
<script>window.count=0;document.querySelector('#host').attachShadow({mode:'open'}).innerHTML='<button>Shadow action</button>';let drag;const box=document.querySelector('#drag');box.onmousedown=e=>drag={x:e.clientX-box.offsetLeft,y:e.clientY-box.offsetTop};onmousemove=e=>{if(drag){box.style.left=(e.clientX-drag.x)+'px';box.style.top=(e.clientY-drag.y)+'px'}};onmouseup=()=>drag=null;</script>`);
}
export async function browserCompatScenarios(
  cell: BrowserCompatCell,
  rootUrl: string,
  artifact: string,
  page: Page,
) {
  await cell(
    `var pw=tab.playwright; if(await pw.locator('label').filter({has:pw.locator('#name')}).count()!==1)throw new Error('has scope'); if(await pw.locator('label').filter({hasNot:pw.locator('#name')}).count()!==1)throw new Error('hasNot scope'); if(await pw.getByRole('button',{name:/Increm/}).count()!==1)throw new Error('regex'); if(await pw.locator('body').locator('button').first().textContent()!=='Increment')throw new Error('chain');`,
  );
  await cell(
    `if((await pw.locator('#name').getAttribute('aria-label'))!=='Name')throw new Error('attribute'); if(!(await pw.locator('#increment').boundingBox()))throw new Error('geometry');`,
  );
  await page.evaluate(() => {
    (window as unknown as { privacyProbe: number }).privacyProbe = 0;
  });
  await cell(
    `var privacyError; try { await pw.evaluate(()=>{window.privacyProbe++; return document.querySelector('input[type=password]').value}); } catch(error) { privacyError={code:error.code,delivery:error.details?.delivery}; throw error; }`,
    /secure_field/,
  );
  await cell(
    `if(privacyError.code!=='browser_error'||privacyError.delivery!=='not_delivered')throw new Error('privacy refusal delivery');`,
  );
  assert.equal(
    await page.evaluate(
      () => (window as unknown as { privacyProbe: number }).privacyProbe,
    ),
    0,
    "the refused evaluation never entered page code",
  );
  const url = new URL("/compat", rootUrl).href;
  await cell(
    `var compatTab=await browser.tabs.new({url:${JSON.stringify(url)}});var cpw=compatTab.playwright;await cpw.waitForURL(${JSON.stringify(url)});await cpw.waitForLoadState();`,
  );
  const compatPage = await eventually(
    async () =>
      page
        .context()
        .pages()
        .find((candidate) => candidate.url() === url),
    Boolean,
    "compatibility fixture page is observable",
  );
  assert(compatPage);
  await cell(
    `var partialEvalError;try{await cpw.evaluate(()=>{window.partialEvalRuns=(window.partialEvalRuns??0)+1;throw new Error('secure_field')});}catch(error){partialEvalError={message:String(error),delivery:error.details?.delivery};}if(!partialEvalError||!partialEvalError.message.includes('evaluation_failed')||partialEvalError.message.includes('secure_field')||partialEvalError.delivery!=='unknown')throw new Error('partial evaluation classification');`,
  );
  assert.equal(
    await compatPage.evaluate(
      () => (window as unknown as { partialEvalRuns: number }).partialEvalRuns,
    ),
    1,
    "a page exception can follow one delivered effect and is not reclassified as secure_field",
  );
  await cell(
    `if(await cpw.getByTestId('row').filter({hasText:/Alpha/}).getByRole('button').textContent()!=='Add Alpha')throw new Error('regex chain');if(await cpw.getByTestId('row').filter({hasNotText:'Alpha'}).count()!==1)throw new Error('hasNotText');if(await cpw.getByRole('button',{name:'Shadow action'}).count()!==1)throw new Error('shadow');await cpw.getByTestId('row').nth(0).getByRole('button').click();if(await cpw.evaluate(()=>window.count)!==1)throw new Error('evaluate');`,
  );
  await cell(
    `await cpw.getByLabel('Note',{exact:true}).fill('prefix selected suffix');var noteState=await compatTab.snapshotData({emit:false});await compatTab.selectText(noteState.elements.find(e=>e.name==='Note').ref,'selected');await cpw.keyboard.insertText('replacement');if(await cpw.getByLabel('Note',{exact:true}).inputValue()!=='prefix replacement suffix')throw new Error('selection');await cpw.getByLabel('Choices').selectOption([{label:'Two'},{value:'one'}]);if((await cpw.getByLabel('Choices').evaluate(e=>Array.from(e.selectedOptions).map(o=>o.value))).join(',')!=='one,two')throw new Error('multi select');await cpw.getByLabel('Enabled').check();if(!(await cpw.getByLabel('Enabled').isChecked()))throw new Error('check');`,
  );
  await cell(
    `await cpw.frameLocator('iframe[title=Child]').getByRole('button',{name:'Child action'}).click();await cpw.frameLocator('iframe[title=Child]').frameLocator('iframe[title=Nested]').getByRole('button',{name:'Nested action'}).click();if(await cpw.frameLocator('iframe[title=Child]').frameLocator('iframe[title=Nested]').getByRole('button').textContent()!=='Nested done')throw new Error('nested frame');`,
  );
  await cell(
    `await cpw.exposeBinding('compatBinding',(_source,value)=>value===null?null:{value});if(await cpw.evaluate(()=>globalThis.compatBinding(null))!==null)throw new Error('binding null');await cpw.exposeFunction('compatFunction',value=>value+1);if(await cpw.evaluate(()=>globalThis.compatFunction(41))!==42)throw new Error('exposeFunction');`,
  );
  await cell(
    `var evaluated=await cpw.evaluateHandle(()=>({answer:42}));if((await evaluated.getProperty('answer').then(h=>h.jsonValue()))!==42)throw new Error('handle');await evaluated.dispose();`,
  );
  await cell(
    `var consoleSeen=[];cpw.on('console',message=>consoleSeen.push(message.text()));await cpw.route('**/compat-api',route=>route.fulfill({json:{source:'route'}}));var responsePromise=cpw.waitForResponse('**/compat-api');await cpw.getByRole('button',{name:'Fetch data'}).click();var compatResponse=await responsePromise;if(compatResponse.status()!==200)throw new Error('response event');await cpw.getByText('route',{exact:true}).waitFor();if(!consoleSeen.includes('compat-event'))throw new Error('console event');await cpw.unrouteAll();await cpw.removeAllListeners();`,
  );
  await cell(
    `var domState=await compatTab.dom_cua.get_visible_dom();var alphaDom=domState.frames.flatMap(f=>f.nodes).find(e=>e.name==='Add Alpha');await compatTab.dom_cua.click({node_id:alphaDom.node_id});if(await cpw.evaluate(()=>window.count)!==2)throw new Error('dom action');var dragBox=await cpw.getByRole('button',{name:'Drag item'}).boundingBox();await compatTab.cua.drag({path:[{x:dragBox.x+20,y:dragBox.y+20},{x:dragBox.x+70,y:dragBox.y+40}]});if((await cpw.getByRole('button',{name:'Drag item'}).boundingBox()).x<=dragBox.x)throw new Error('coordinate drag');`,
  );
  await cell(
    `var oldFrame=cpw.frameLocator('iframe[title=Child]').getByRole('button');await cpw.locator('iframe[title=Child]').evaluate(e=>e.remove());await oldFrame.click()`,
    /frame_not_found/,
  );
  await verifyBrowserSnapshotScenarios(cell, rootUrl, artifact);
  await verifyBrowserFileScenarios(cell, url, artifact, compatPage, page);
  await verifyBrowserHandleScenarios(cell, rootUrl, artifact);
  await cell(`await compatTab.close();`);
}
