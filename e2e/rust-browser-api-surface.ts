// Called by rust-browser-api-parity in the guest's real Chrome suite only.
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html" } });

// The spacer keeps a full-page capture inside the product's 8192 device-pixel bound at the
// guest's devicePixelRatio of 2 (4000 px measured 8400 and was refused, correctly).
export function browserSurfaceResponse(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (url.pathname === "/parity-image")
    return new Response(
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
        ),
        (char) => char.charCodeAt(0),
      ),
      { headers: { "content-type": "image/png" } },
    );
  if (url.pathname === "/parity-plain")
    return html(`<!doctype html><title>Parity plain</title><h1>Plain</h1>
<input id="plain-field" aria-label="Plain field">
<button id="plain-double" ondblclick="window.doubled=(window.doubled??0)+1">Plain double</button>
<button id="plain-prompt" onclick="window.promptResult=prompt('parity prompt','seed')">Plain prompt</button>
<a id="plain-nav" href="/parity-frame">Plain navigation</a>
<img id="plain-image" alt="Plain image" src="/parity-image" width="40" height="40">
<div style="height:2000px"></div>
<script>addEventListener('pointermove',()=>{window.moved=true});</script>`);
  return undefined;
}

// Documented members of docs/BROWSER-API.md that no Rust E2E exercised before RM-053. A failure
// here is a product gap, so these cells assert the documented result, not just the absence of a
// throw. Failure inventory: a member is absent, returns the wrong shape, reports success without
// the effect (coordinates, wheel, keys, viewport), or lets a dialog stall instead of reporting it.
// The members BROWSER-API.md lists as not implemented must stay absent, so calling one throws: a
// silent stand-in would pretend to persist headers/scripts, claim the user's profile or take the
// screen. They are only looked up, never called.
export async function verifyDocumentedSurface(
  cell: BrowserCompatCell,
  rootUrl: string,
) {
  const url = new URL("/parity-plain", rootUrl).href;
  const next = new URL("/parity-frame", rootUrl).href;
  await cell(
    `var plainTab=await browser.tabs.new({url:${JSON.stringify(url)}});var plain=plainTab.playwright;await plain.waitForURL(${JSON.stringify(url)});await plain.waitForLoadState();`,
  );

  // Documented as not implemented (BROWSER-API.md): absent, so a call throws instead of pretending.
  await cell(
    `var unported=[];for(const name of ['addInitScript','setExtraHTTPHeaders','routeFromHAR','routeWebSocket','bringToFront','pause','pdf','video','opener','workers','clock','coverage','touchscreen','request','addLocatorHandler'])if(plain[name]!==undefined)unported.push('page.'+name);var plainContext=plain.context();for(const name of ['addInitScript','setExtraHTTPHeaders','routeFromHAR','routeWebSocket','cookies','addCookies','clearCookies','storageState','grantPermissions','clearPermissions','setGeolocation','setOffline','setHTTPCredentials','newContext'])if(plainContext[name]!==undefined)unported.push('context.'+name);if(plain.locator('#plain-field').highlight!==undefined)unported.push('locator.highlight');if(unported.length)throw new Error('documented as not implemented but present: '+unported.join(','));`,
  );

  // Collections and session naming.
  await cell(
    `var page1=await browser.tabs.listPage({limit:1});if(page1.tabs.length!==1||!Number.isInteger(page1.total))throw new Error('listPage');if((await cua.browsers.getDefault()).id!==browser.id)throw new Error('getDefault');await browser.nameSession('rm053 parity');var open=await browser.user.openTabs();if(!Array.isArray(open))throw new Error('openTabs');var byId=await browser.user.claimTab(plainTab.id);if(byId!==plainTab)throw new Error('claimTab must return the bound tab');if((await cua.getTab({url:${JSON.stringify(url)}})).id!==plainTab.id)throw new Error('getTab by URL');`,
  );
  await cell(
    `var chosen;try{chosen=await browser.tabs.selected();}catch(error){if(!/ambiguous_tab/.test(String(error)))throw error;}if(chosen&&!(await browser.tabs.list()).some(row=>row.id===chosen.id))throw new Error('selected tab is not listed');`,
  );
  await cell(
    `var visits=[];for(let attempt=0;attempt<40&&!visits.length;attempt++){visits=await browser.history({queries:['parity-plain'],limit:5});if(!visits.length)await plain.waitForTimeout(250);}if(!visits.some(row=>row.url===${JSON.stringify(url)}))throw new Error('history '+JSON.stringify(visits));if(!Number.isFinite(Date.parse(visits[0].dateVisited)))throw new Error('history timestamp '+JSON.stringify(visits[0]));if((await browser.history({queries:['absent-rm053-query'],limit:5})).length!==0)throw new Error('history filter');`,
  );

  // Capabilities.
  await cell(
    `var viewportCap=await browser.capabilities.get('viewport');await viewportCap.set({width:823,height:617});if((await plain.evaluate(()=>innerWidth))!==823)throw new Error('viewport capability');await viewportCap.reset();if((await plain.evaluate(()=>innerWidth))===823)throw new Error('viewport reset');var visibilityCap=await browser.capabilities.get('visibility');if(typeof await visibilityCap.get()!=='boolean')throw new Error('visibility');`,
  );
  await cell(
    `var cdpCap=await plainTab.capabilities.get('cdp');var two=await cdpCap.send('Runtime.evaluate',{expression:'1+1',returnByValue:true});if(two.result.value!==2)throw new Error('cdp send');var cdpEvents=await cdpCap.readEvents({limit:5});if(!Array.isArray(cdpEvents.events)||!Number.isInteger(cdpEvents.cursor))throw new Error('cdp events '+JSON.stringify(cdpEvents).slice(0,200));`,
  );
  await cell(
    `await cdpCap.send('Runtime.evaluate',{},{target:'child'})`,
    /child_target_unavailable/,
  );

  // Page inspection helpers and logs.
  await cell(
    `var imageBox=await plain.locator('#plain-field').boundingBox();var probe={x:imageBox.x+4,y:imageBox.y+4};var infos=await plain.elementInfo(probe);if(!infos.some(row=>row.tagName==='input'))throw new Error('elementInfo');var overlay=await plain.elementScreenshot(probe);if(overlay[0]!==0x89)throw new Error('elementScreenshot png');if(await plain.locator('[data-macos-computer-use-probe]').count()!==0)throw new Error('probe overlay left behind');await plain.evaluate(()=>console.warn('parity-log-marker'));var logs=[];for(let attempt=0;attempt<20&&!logs.length;attempt++){logs=await plainTab.dev.logs({filter:'parity-log-marker',levels:['warn'],limit:5});if(!logs.length)await plain.waitForTimeout(100);}if(logs.at(-1)?.level!=='warn')throw new Error('dev.logs');if((await plainTab.dev.logs({limit:0})).length!==0)throw new Error('logs limit');var site=await plainTab.sensitiveSite();if(site.sensitive!==false)throw new Error('sensitiveSite');`,
  );
  await cell(
    `var pngSize=bytes=>{const view=new DataView(bytes.buffer,bytes.byteOffset);return {width:view.getUint32(16),height:view.getUint32(20)};};var pageShot=pngSize(await plainTab.screenshot({emit:false,fullPage:true}));var viewShot=pngSize(await plainTab.screenshot({emit:false}));if(pageShot.height<=viewShot.height)throw new Error('fullPage '+JSON.stringify([pageShot,viewShot]));var clipShot=pngSize(await plainTab.screenshot({emit:false,clip:{x:0,y:0,width:40,height:30}}));if(clipShot.width>=viewShot.width||clipShot.height>=viewShot.height)throw new Error('clip '+JSON.stringify(clipShot));`,
  );

  // Coordinate and DOM input must have a real effect.
  await cell(
    `var fieldBox=await plain.locator('#plain-field').boundingBox();await plainTab.cua.move({x:fieldBox.x+5,y:fieldBox.y+5});await plain.waitForFunction(()=>window.moved===true);await plainTab.cua.click({x:fieldBox.x+5,y:fieldBox.y+5});await plainTab.cua.type({text:'coordinate text'});await plain.waitForFunction(()=>document.querySelector('#plain-field').value==='coordinate text');await plainTab.cua.keypress({keys:['CMD','A']});await plainTab.cua.type({text:'replaced'});await plain.waitForFunction(()=>document.querySelector('#plain-field').value==='replaced');var doubleBox=await plain.locator('#plain-double').boundingBox();await plainTab.cua.double_click({x:doubleBox.x+5,y:doubleBox.y+5});await plain.waitForFunction(()=>window.doubled===1);`,
  );
  await cell(
    `var plainDom=await plainTab.dom_cua.get_visible_dom();var plainNodes=plainDom.frames.flatMap(frame=>frame.nodes);await plainTab.dom_cua.double_click({node_id:plainNodes.find(node=>node.name==='Plain double').node_id});await plain.waitForFunction(()=>window.doubled===2);var mediaResult=await plainTab.dom_cua.downloadMedia({node_id:plainNodes.find(node=>node.tag==='img').node_id});if(!/parity-image|\\.png/.test(JSON.stringify(mediaResult)))throw new Error('dom media '+JSON.stringify(mediaResult).slice(0,300));`,
  );
  await cell(
    `await plainTab.cua.scroll({x:100,y:100,scrollY:300});await plain.waitForFunction(()=>scrollY>0);var afterWheel=await plain.evaluate(()=>scrollY);await plainTab.dom_cua.scroll({x:0,y:200});await plain.waitForFunction(before=>scrollY>before,afterWheel);await plain.evaluate(()=>scrollTo(0,0));`,
  );
  await cell(
    `var coordinateMedia=await plainTab.cua.downloadMedia({selector:'#plain-image'});if(!/parity-image|\\.png/.test(JSON.stringify(coordinateMedia)))throw new Error('media '+JSON.stringify(coordinateMedia).slice(0,300));`,
  );

  // Navigation helper, provider refusal on an unrelated page, and cleanup.
  await cell(
    `await plain.expectNavigation(()=>plain.locator('#plain-nav').click(),{url:${JSON.stringify(next)}});if(plain.url()!==${JSON.stringify(next)})throw new Error('expectNavigation');await plain.goBack();await plain.waitForURL(${JSON.stringify(url)});`,
  );
  await cell(
    `await plainTab.content.exportYouTubeTranscript()`,
    /expected_youtube_watch_page/,
  );
  // Dialogs: both answers, with the observed value, and no replay of the input.
  await cell(`await plain.locator('#plain-prompt').click()`, /dialog_pending/);
  await cell(
    `var plainDialog=await plainTab.getJsDialog();if(plainDialog?.type!=='prompt'||plainDialog.message!=='parity prompt')throw new Error('dialog '+JSON.stringify(plainDialog));await plainDialog.dismiss();if(await plain.evaluate(()=>window.promptResult)!==null)throw new Error('dismiss result');if(await plainTab.getJsDialog()!==undefined)throw new Error('dialog cleared');`,
  );
  await cell(`await plain.locator('#plain-prompt').click()`, /dialog_pending/);
  await cell(
    `var staleToken=plainDialog;await (await plainTab.getJsDialog()).accept('typed answer');if(await plain.evaluate(()=>window.promptResult)!=='typed answer')throw new Error('accept result');`,
  );

  // Dialogs run last: on main a native click reports success before its dialog is noticed,
  // and that open gap must not hide the cells above. A dom_cua click must report it too.
  await cell(
    `var promptNode=(await plainTab.dom_cua.get_visible_dom()).frames.flatMap(frame=>frame.nodes).find(node=>node.name==='Plain prompt');await plainTab.dom_cua.click({node_id:promptNode.node_id})`,
    /dialog_pending/,
  );
  await cell(`await (await plainTab.getJsDialog()).dismiss();`);
  await cell(`await plainTab.close();`);
}
