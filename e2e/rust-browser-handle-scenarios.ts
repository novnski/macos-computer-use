// Real Rust MCP + Chrome helper, called by the VM browser suite before its compatibility tab
// closes. Failure inventory precedes implementation: primitive wrappers lose null/NaN; argument
// handles serialize as objects; disposed/navigated/cross-owner handles act; descendant queries
// escape their root; screenshots bypass masks; chooser.element is fabricated; context creates
// unowned pages or pretends to enumerate the user's entire browser profile.
// Issued browser promises must finish before success/error replies; caught failures stay caught,
// and an uncalled locator left in a plain timer must not inherit a later cell's authority.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pngPixel } from "../src/png-pixel";
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";
import { resultText, type ToolResult } from "./rust-js-connection";

export async function verifyBrowserHandleScenarios(
  cell: BrowserCompatCell,
  rootUrl: string,
  artifact: string,
) {
  const issuedWaitStarted = Date.now();
  await cell("cpw.waitForTimeout(220); nodeRepl.write('issued-browser-wait')");
  const issuedWaitMs = Date.now() - issuedWaitStarted;
  assert.ok(
    issuedWaitMs >= 200,
    "unawaited real browser wait drains before its cell returns",
  );
  await cell(
    "await cpw.evaluate(()=>{const result=document.createElement('span');result.id='owned-result';document.body.append(result);const button=document.createElement('button');button.textContent='Owned delayed action';button.hidden=true;button.onclick=()=>result.textContent='owned action finished';document.body.append(button);setTimeout(()=>button.hidden=false,250);});cpw.getByRole('button',{name:'Owned delayed action',exact:true}).click();throw new Error('after-issued-browser-action')",
    /after-issued-browser-action/,
  );
  const caughtOwned = await cell(
    "if(await cpw.evaluate(()=>document.querySelector('#owned-result').textContent)!=='owned action finished')throw new Error('issued browser action did not drain');try{await cpw.locator('#owned-missing').click({timeout:100});}catch(error){nodeRepl.write('caught-owned-locator');}",
  );
  assert.match(resultText(caughtOwned as ToolResult), /caught-owned-locator/);
  await cell(
    "cpw.locator('#owned-missing').click({timeout:100});nodeRepl.write('issued-missing-locator')",
    /locator_not_found|wait_timeout|timeout/i,
  );
  await cell(
    "var beforeLateCount=await cpw.evaluate(()=>window.count);var lateOwnedLocator=cpw.getByRole('button',{name:'Add Alpha',exact:true});setTimeout(()=>lateOwnedLocator.click(),50);nodeRepl.write('plain timer returned')",
  );
  await cell(
    "await cpw.waitForTimeout(100);if(await cpw.evaluate(()=>window.count)!==beforeLateCount)throw new Error('expired locator timer acted');",
  );
  await cell(
    "var handleObject=await cpw.evaluateHandle(()=>({answer:42,empty:null,special:NaN}));var handleProperties=await handleObject.getProperties();if(!(handleProperties instanceof Map)||(await handleProperties.get('answer').jsonValue())!==42||(await handleProperties.get('empty').jsonValue())!==null||!Number.isNaN(await handleProperties.get('special').jsonValue()))throw new Error('handle properties');if(handleProperties.get('empty').asElement()!==null)throw new Error('primitive asElement');if(await cpw.evaluate(value=>value.answer,handleObject)!==42)throw new Error('direct handle argument');if(await cpw.evaluate(({nested})=>nested[0].answer,{nested:[handleObject]})!==42)throw new Error('nested handle argument');",
  );
  await cell(
    "var bodyHandle=(await cpw.evaluateHandle(()=>document.body)).asElement();var noteHandle=await bodyHandle.$('#note');if(!noteHandle)throw new Error('element query');await noteHandle.fill('handle input');if(await noteHandle.inputValue()!=='handle input')throw new Error('handle fill');if(await bodyHandle.$eval('#note',node=>node.value)!=='handle input')throw new Error('element eval');if(await bodyHandle.$$eval('article',nodes=>nodes.length)!==2)throw new Error('element array eval');var childHandles=await bodyHandle.$$('article');if(childHandles.length!==2)throw new Error('element queries');if((await noteHandle.ownerFrame()).url()!==cpw.url())throw new Error('owner frame');if(await noteHandle.contentFrame()!==null)throw new Error('noniframe content');await noteHandle.waitForElementState('visible');if(!(await noteHandle.boundingBox()))throw new Error('handle geometry');",
  );
  await cell(
    "var frameElement=await bodyHandle.$('iframe[title=Child]');var contentFrame=await frameElement.contentFrame();if(!contentFrame||!contentFrame.url().includes('/compat-frame'))throw new Error('content frame');if(!((await contentFrame.evaluateHandle(()=>document.body)).asElement()))throw new Error('child frame handle');var handleImage=await noteHandle.screenshot({emit:false});if(!(handleImage instanceof Uint8Array)||handleImage.length===0)throw new Error('element screenshot');await handleObject.dispose();await handleObject.dispose();try{await handleObject.jsonValue();throw new Error('disposed handle accepted');}catch(error){if(String(error).includes('disposed handle accepted'))throw error;}",
  );
  await cell(
    "var scopedContext=cpw.context();if(!scopedContext.pages().includes(cpw))throw new Error('context page ownership');var scopedPage=await scopedContext.newPage();await scopedPage.goto('about:blank');if(scopedPage.context()!==scopedContext||!scopedContext.pages().includes(scopedPage))throw new Error('new page context');await scopedPage.close();",
  );
  const payloadSize = 1024 * 1024 + 47;
  const payloadDigest = createHash("sha256")
    .update(Buffer.alloc(payloadSize, 173))
    .digest("hex");
  await cell(
    `var payloadChoosing=cpw.waitForEvent('filechooser',{timeout:10000});await cpw.getByRole('button',{name:'Choose files',exact:true}).click();var payloadChooser=await payloadChoosing;var payloadNode=payloadChooser.element();if(!payloadNode||payloadNode.asElement()!==payloadNode)throw new Error('real chooser ElementHandle');await payloadNode.setInputFiles({name:'payload "ü".bin',mimeType:'application/x-mcu',lastModified:12345,buffer:Buffer.alloc(${payloadSize},173)});`,
  );
  await cell(
    `var payloadReceipt=await cpw.evaluate(async()=>{const file=document.querySelector('#files').files[0];const bytes=await file.arrayBuffer();const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),value=>value.toString(16).padStart(2,'0')).join('');return {name:file.name,type:file.type,modified:file.lastModified,size:file.size,hash};});if(payloadReceipt.name!=='payload "ü".bin'||payloadReceipt.type!=='application/x-mcu'||payloadReceipt.modified!==12345||payloadReceipt.size!==${payloadSize}||payloadReceipt.hash!==${JSON.stringify(payloadDigest)})throw new Error('Rust staged upload bytes/metadata');nodeRepl.write(JSON.stringify(payloadReceipt));`,
  );
  const directory = resolve(artifact, "handles");
  await mkdir(directory, { recursive: true });
  const capture = (await cell(
    "var handleMaskBox=await bodyHandle.boundingBox();await bodyHandle.evaluate(node=>{const password=document.createElement('input');password.type='password';password.value='private-elementhandle-canary';password.style='position:fixed;left:40px;top:40px;width:200px;height:50px;background:white;z-index:999999';node.append(password);});await nodeRepl.emitImage(await bodyHandle.screenshot({emit:false}));nodeRepl.write(JSON.stringify({handleMask:{x:140-handleMaskBox.x,y:65-handleMaskBox.y,width:handleMaskBox.width}}));",
  )) as ToolResult;
  const image = capture.content.find((item) => item.type === "image");
  assert.ok(
    image,
    "ElementHandle screenshot is emitted through the actual binary path",
  );
  const png = Buffer.from(image.data, "base64");
  await writeFile(resolve(directory, "masked-element-handle.png"), png);
  const mask = JSON.parse(
    resultText(capture)
      .split("\n")
      .find((line) => line.startsWith('{"handleMask":')) ?? "null",
  )?.handleMask;
  assert.ok(mask);
  const scale = png.readUInt32BE(16) / mask.width;
  const pixel = pngPixel(
    png,
    Math.round(mask.x * scale),
    Math.round(mask.y * scale),
  );
  assert.deepEqual(
    [pixel.r, pixel.g, pixel.b, pixel.a],
    [0, 0, 0, 255],
    "ElementHandle screenshot masks the actual password region",
  );
  await cell(
    `await cpw.goto(${JSON.stringify(new URL("/compat", rootUrl).href)});await noteHandle.fill('stale')`,
    /stale_handle|disposed_handle|frame_not_found/,
  );
  await writeFile(
    resolve(directory, "evidence.json"),
    JSON.stringify(
      {
        payload: { bytes: payloadSize, sha256: payloadDigest },
        issuedWaitMs,
        maskedPixel: pixel,
        verified: [
          "primitive values",
          "issued browser wait/action drain on success and error",
          "caught and ignored browser failures",
          "expired plain locator timer",
          "property maps",
          "direct and nested handle arguments",
          "scoped DOM queries",
          "element actions",
          "frame ownership",
          "masked screenshot path",
          "idempotent disposal",
          "task context pages",
          "Rust upload staging over 1 MiB across cells",
          "FileChooser actual ElementHandle",
          "navigation invalidation",
        ],
      },
      null,
      2,
    ),
  );
}
