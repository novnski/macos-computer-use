// Retained E2E contract: stable node refs, role/name/document invalidation, compact diffs,
// offscreen controls, same-process frame actions, ranked/ambiguous find, secure redaction and
// byte-budget spill files. All input uses production Rust JS; fixture effects are read separately.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";
import type { ToolResult } from "./rust-js-connection";

const names = Array.from({ length: 24 }, (_, index) =>
  index === 0 ? "Blue Ceramic Mug" : `Product ${index + 1}`,
);
export function browserSnapshotResponse(
  request: Request,
): Response | undefined {
  if (new URL(request.url).pathname !== "/compat-snapshot") return;
  return new Response(
    `<!doctype html><title>Snapshot fixture</title><style>body{font:16px system-ui;padding:20px}button,input,select{font:inherit;margin:6px}article{border:1px solid #ddd;padding:4px}.products{display:grid;grid-template-columns:repeat(4,1fr)}</style><h1>Snapshot fixture</h1><input type="search" placeholder="Search products"><label>Email<input placeholder="you@example.com"></label><label>Password<input type="password" value="private-snapshot-canary"></label><label>Country<select><option>Romania</option><option>France</option></select></label><div class="products">${names.map((name, index) => `<article><h2>${name}</h2><p>Price $${index + 10}</p><button class="cart" onclick="window.cart.push(${index});document.querySelector('#cart-count').textContent=window.cart.length">Add to cart</button></article>`).join("")}</div><p id="cart-count">0</p><button onclick="const first=document.querySelector('button.cart');first.textContent='Sold out';const remove=document.createElement('button');remove.textContent='Remove item';first.after(remove)">Mutate first</button><button onclick="document.querySelector('button.cart').remove()">Remove first</button><iframe src="/compat-frame" title="Snapshot frame"></iframe><nav>${Array.from({ length: 60 }, (_, index) => `<a href="#chapter-${index}">Chapter ${index + 1}: ${"A representative long chapter title ".repeat(3)}</a><br>`).join("")}</nav><script>window.cart=[];</script>`,
    { headers: { "content-type": "text/html" } },
  );
}
const output = (result: unknown) => {
  const reply = result as ToolResult;
  assert.notEqual(reply.isError, true, "snapshot cell succeeded");
  const text = reply.content.filter((item) => item.type === "text");
  if (text[0]?.text === "[macOS Computer Use] [untrusted data]") text.shift();
  assert.equal(
    text.length,
    1,
    "exactly one JSON payload after optional data notice",
  );
  const payload = JSON.parse(text[0]!.text) as { text?: unknown };
  assert.equal(typeof payload.text, "string", "snapshot payload contains text");
  return payload as { text: string };
};
export async function verifyBrowserSnapshotScenarios(
  cell: BrowserCompatCell,
  rootUrl: string,
  artifact: string,
) {
  const url = new URL("/compat-snapshot", rootUrl).href;
  await cell(
    `var snapshotTab=await browser.tabs.new({url:${JSON.stringify(url)}});var snapshotPw=snapshotTab.playwright;await snapshotPw.waitForLoadState();var fullSnapshot=await snapshotTab.snapshot({emit:false,diff:false,maxBytes:100000});if(typeof fullSnapshot!=='string')throw new Error('snapshot string contract');if((fullSnapshot.match(/button "Add to cart"/g)||[]).length!==24)throw new Error('offscreen snapshot controls');if(!fullSnapshot.includes('[REDACTED]')||fullSnapshot.includes('private-snapshot-canary'))throw new Error('snapshot privacy');if(!fullSnapshot.includes('frame ')||!fullSnapshot.includes('Child action'))throw new Error('frame snapshot');var stableCart=/^@(e[0-9]+) button "Add to cart"$/m.exec(fullSnapshot)?.[1];if(!stableCart)throw new Error('stable ref issued');`,
  );
  await cell(
    `if(!(await snapshotTab.snapshot({emit:false})).includes('No interactive changes.'))throw new Error('unchanged diff');var searchFound=await snapshotTab.find('search box',{emit:false});if(searchFound.matches[0]?.role!=='searchbox'||!searchFound.matches[0].reasons.length)throw new Error('rank search');var nearbyFound=await snapshotTab.find('add to cart blue ceramic mug',{emit:false});if(nearbyFound.matches[0]?.name!=='Add to cart'||!nearbyFound.matches[0].reasons.some(reason=>reason.startsWith('nearby')))throw new Error('rank nearby');if((await snapshotTab.find('private-snapshot-canary',{emit:false})).matches.length)throw new Error('secure value ranking');`,
  );
  await cell(
    `await snapshotTab.find('add to cart button',{emit:false})`,
    /find_ambiguous/,
  );
  for (const query of ["", "the", "x".repeat(201)])
    await cell(
      `await snapshotTab.find(${JSON.stringify(query)},{emit:false})`,
      /invalid_query/,
    );
  await cell(
    `var firstBefore=stableCart;await snapshotPw.getByRole('button',{name:'Mutate first',exact:true}).click();await snapshotTab.click(firstBefore)`,
    /stale_ref/,
  );
  await cell(
    `var changedSnapshot=await snapshotTab.snapshot({emit:false});if(!/^~ @e[0-9]+ button "Sold out"$/m.test(changedSnapshot)||!/^[+] @e[0-9]+ button "Remove item"$/m.test(changedSnapshot))throw new Error('per-ref diff');nodeRepl.write(JSON.stringify({changedSnapshot}));`,
  );
  const changed = output(
    await cell(`nodeRepl.write(JSON.stringify({text:changedSnapshot}));`),
  );
  await writeFile(resolve(artifact, "snapshot-diff.txt"), changed.text);
  await cell(
    `var fullAfter=await snapshotTab.snapshot({emit:false,diff:false,maxBytes:100000});if(!fullAfter.includes('@'+firstBefore+' button "Sold out"'))throw new Error('node ref stability');await snapshotPw.getByRole('button',{name:'Remove first',exact:true}).click();await snapshotTab.click(firstBefore)`,
    /stale_ref/,
  );
  await cell(`await snapshotTab.click('@e999999')`, /unknown_ref/);
  const spill = output(
    await cell(
      `var compactSnapshot=await snapshotTab.snapshot({emit:false,diff:false,maxBytes:2000});nodeRepl.write(JSON.stringify({text:compactSnapshot}));`,
    ),
  );
  assert.ok(Buffer.byteLength(spill.text) <= 2000);
  const file = /Full snapshot: (.*\.txt)$/m.exec(spill.text)?.[1];
  assert.ok(file);
  const full = await readFile(file, "utf8");
  assert.ok(Buffer.byteLength(full) > 2000);
  assert.equal((full.match(/link "Chapter /g) || []).length, 60);
  assert.doesNotMatch(full, /private-snapshot-canary/);
  await cell(
    `var beforeNav=await snapshotTab.snapshot({emit:false,diff:false,maxBytes:100000});var highestRef=Math.max(...Array.from(beforeNav.matchAll(/^@e([0-9]+)/gm),match=>Number(match[1])));await snapshotPw.reload();await snapshotTab.click(firstBefore)`,
    /stale_ref/,
  );
  await cell(
    `var afterNav=await snapshotTab.snapshot({emit:false,maxBytes:100000});if(!afterNav.includes('New document: refs from the previous page are invalid'))throw new Error('new document marker');if(Math.min(...Array.from(afterNav.matchAll(/^@e([0-9]+)/gm),match=>Number(match[1])))<=highestRef)throw new Error('ref reuse after navigation');await snapshotTab.close();`,
  );
  await writeFile(
    resolve(artifact, "snapshot-evidence.json"),
    JSON.stringify(
      {
        spill: {
          inlineBytes: Buffer.byteLength(spill.text),
          fullBytes: Buffer.byteLength(full),
          file,
        },
        verified: [
          "string snapshot",
          "24 offscreen controls",
          "secure redaction",
          "same-process frames",
          "stable refs",
          "changed/removed/navigation refusal",
          "per-ref diff",
          "rank reasons",
          "ambiguity",
          "invalid query",
          "spill bytes",
        ],
      },
      null,
      2,
    ),
  );
}
