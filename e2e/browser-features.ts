import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { decodePng } from "../src/gif.js";
import { socketPath } from "./socket-dir.js";

// Section 6 browser features (docs/features/browser.md): ref snapshots and diffs, find, the
// isolated managed profile, the sensitive-site guard, traces/network and tab recordings, on real
// fixture pages in a headless Chrome for Testing with an isolated profile.
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// Child mode: a separate task that launches an isolated browser and is then killed, so the parent
// can prove a crashed owner's browser and profile are swept.
if (process.argv[2] === "--isolated-child") {
  const { BrowserAPI } = await import("../src/browser.js");
  const api = new BrowserAPI(() => {});
  const browser = await api.getBrowser({ isolated: true });
  console.log(JSON.stringify({ id: browser.browserId }));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const artifacts = resolve(root, `artifacts/browser-features-${stamp}`);
await mkdir(artifacts, { recursive: true });
const exportsDir = resolve(artifacts, "exports");
process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR = exportsDir;
const sensitiveFile = resolve(artifacts, "sensitive-sites.txt");
await writeFile(
  sensitiveFile,
  "# E2E list: the fixture bank and its embedded card frame\n127.0.0.1/bank\nnot a valid entry\n-chase.com\n",
);
process.env.MACOS_COMPUTER_USE_SENSITIVE_SITES = sensitiveFile;
const socket = socketPath();

const { launchBrowserHarness } = await import("./browser-harness.js");
const { BrowserAPI, endBrowserTask } = await import("../src/browser.js");
const { isolatedRoot } = await import("../src/browser-isolated.js");
const { queryWorker, NativeWorker } = await import("../src/native.js");
const { removeStoppedSocket } = await import("./test-worker.js");

// ------------------------------------------------------------------------------------------
// Fixture pages, modelled on real sites (a shop, a sign-up form, a docs article, a bank).
const products = [
  "Blue Ceramic Mug",
  "Red Wool Scarf",
  "Green Tea Sampler",
  "Walnut Cutting Board",
  "Linen Apron",
  "Copper Kettle",
  "Cast Iron Skillet",
  "Bamboo Spatula Set",
  "Glass Storage Jars",
  "Stoneware Bowl",
  "Olive Wood Spoon",
  "French Press",
  "Espresso Cups",
  "Cotton Napkins",
  "Marble Mortar",
  "Silicone Baking Mat",
  "Chef Knife",
  "Pepper Mill",
  "Salad Spinner",
  "Herb Keeper",
  "Wine Decanter",
  "Butter Dish",
  "Cheese Grater",
  "Tea Towel Pack",
];
const shop = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Kitchen Goods – Shop</title><style>body{font:15px system-ui;margin:0}header,footer{background:#f4f4f5;padding:12px}nav a{margin-right:12px}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:12px}article{border:1px solid #ddd;padding:8px}</style></head><body>
<header><a href="/shop" aria-label="Kitchen Goods home">KG</a><nav aria-label="Main">${["New", "Cookware", "Tableware", "Storage", "Tea & Coffee", "Gifts", "Sale", "Brands", "Journal", "Help"].map((item) => `<a href="/shop?c=${encodeURIComponent(item)}">${item}</a>`).join("")}</nav>
<form role="search" onsubmit="event.preventDefault()"><input type="search" placeholder="Search products" name="q"><button>Search</button></form>
<button id="cart" onclick="void 0">Cart (0)</button><a href="/account">Account</a></header>
<main><h1>Kitchen goods</h1><section aria-label="Filters"><h2>Filters</h2><label><input type="checkbox" checked> In stock</label><label><input type="checkbox"> On sale</label><label>Sort by <select><option>Featured</option><option>Price: low to high</option><option>Price: high to low</option><option>Newest</option></select></label></section>
<div class="grid">${products.map((name, index) => `<article><h3>${name}</h3><p>$${(index * 3.5 + 9).toFixed(2)}</p><p>Free delivery over $50.</p><button class="add" data-name="${name}" onclick="add(this)">Add to cart</button><a href="/shop/p/${index}">Details</a></article>`).join("")}</div></main>
<footer>${["About", "Careers", "Press", "Stores", "Shipping", "Returns", "Warranty", "Contact", "Privacy", "Terms", "Cookies", "Accessibility", "Sitemap", "Gift cards", "Affiliates"].map((item) => `<a href="/shop/${item.toLowerCase()}">${item}</a> `).join("")}</footer>
<script>window.cart=[];function add(button){cart.push(button.dataset.name);document.querySelector('#cart').textContent='Cart ('+cart.length+')'}</script></body></html>`;
const countries = [
  "Argentina",
  "Australia",
  "Austria",
  "Belgium",
  "Brazil",
  "Canada",
  "Chile",
  "Denmark",
  "Finland",
  "France",
  "Germany",
  "Greece",
  "India",
  "Ireland",
  "Italy",
  "Japan",
  "Mexico",
  "Netherlands",
  "Norway",
  "Poland",
  "Portugal",
  "Romania",
  "Spain",
  "Sweden",
  "Switzerland",
  "United Kingdom",
  "United States",
];
const form = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Create your account</title><style>body{font:15px system-ui;padding:20px}label{display:block;margin:8px 0}</style></head><body>
<h1>Create your account</h1><form onsubmit="event.preventDefault();document.querySelector('#done').textContent='Created'">
<label>Full name <input name="name" autocomplete="name"></label>
<label>Email <input type="email" placeholder="you@example.com"></label>
<label>Password <input id="password" type="password"></label>
<label>Country <select>${countries.map((country) => `<option>${country}</option>`).join("")}</select></label>
<fieldset><legend>Plan</legend><label><input type="radio" name="plan" checked> Free</label><label><input type="radio" name="plan"> Pro</label><label><input type="radio" name="plan"> Team</label></fieldset>
<label>Message <textarea placeholder="Anything we should know?"></textarea></label>
<label><input type="checkbox" required> I agree to the terms</label>
<button>Create account</button></form><p id="done" role="status"></p>
<iframe title="Help widget" src="/frame-widget" style="height:90px"></iframe></body></html>`;
const article = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Guide: Event loops – Docs</title></head><body>
<nav aria-label="Docs">${Array.from({ length: 60 }, (_, index) => `<a href="/article?p=${index}">Chapter ${index + 1}: ${["Basics", "Timers", "Promises", "Workers", "Streams", "Errors"][index % 6]} in depth</a><br>`).join("")}</nav>
<main><h1>Understanding event loops</h1>${Array.from({ length: 12 }, (_, section) => `<h2>Section ${section + 1}</h2>${Array.from({ length: 4 }, () => `<p>The event loop takes the next task from the queue, runs it to completion, then performs a microtask checkpoint before rendering. See <a href="/article?ref=${section}">the reference</a> for details on scheduling and starvation.</p>`).join("")}<button>Copy code</button>`).join("")}</main></body></html>`;
const bank = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture Bank – Transfers</title></head><body><h1>Transfers</h1><p>Balance: $1,234.56</p>
<label>Amount <input id="amount" aria-label="Amount"></label><button id="transfer" onclick="window.transfers=(window.transfers||0)+1">Transfer</button>
<div style="height:1600px">Statement lines…</div></body></html>`;
const card = `<!doctype html><meta charset="utf-8"><title>Card</title><body style="margin:0"><button id="pay" style="width:180px;height:60px" onclick="parent.postMessage('paid','*');window.paid=(window.paid||0)+1">Pay</button></body>`;
const merchant = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Merchant checkout</title></head><body style="margin:0;padding:20px"><h1>Checkout</h1>
<button id="coupon" onclick="window.coupons=(window.coupons||0)+1">Apply coupon</button><br>
<iframe id="card" title="Card payment" src="/bank/card" style="width:300px;height:100px;border:0"></iframe>
<script>window.paid=0;addEventListener('message',e=>{if(e.data==='paid')window.paid++})</script></body></html>`;
const perf = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Perf fixture</title><style>body{font:16px system-ui;margin:0}#banner{height:0;overflow:hidden;background:#fde68a}.hero{display:block;width:640px;height:360px}</style></head><body>
<div id="banner">Promotional banner</div><h1>Performance fixture</h1><img class="hero" src="/slow-image" alt="Hero image"><p>Article text for the performance fixture.</p><button id="busy" onclick="block(160)">Busy</button>
<script>function block(ms){const t=performance.now();while(performance.now()-t<ms){}}block(130);
const shifted=new Promise(r=>setTimeout(()=>{document.getElementById('banner').style.height='220px';r()},500));
const slow=fetch('/api/slow?token=secret-token-123').catch(()=>{});
Promise.all([shifted,slow]).then(()=>{const b=document.createElement('button');b.textContent='Perf work done';document.body.append(b)});fetch('/api/missing').catch(()=>{});fetch('/api/error').catch(()=>{});fetch('http://127.0.0.1:9/unreachable').catch(()=>{});</script></body></html>`;
const recordPage = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Recording fixture</title><style>body{font:20px system-ui;margin:0;padding:24px;background:#fff}button{font:bold 20px system-ui;color:#fff;background:#3b82f6;border:0;padding:18px 32px;border-radius:10px;margin:8px}#box{position:absolute;left:60px;top:300px;width:140px;height:90px;background:#22c55e;border-radius:12px;color:#fff;display:flex;align-items:center;justify-content:center;user-select:none}input{font:20px system-ui;padding:10px;border:2px solid #93c5fd;border-radius:8px;margin:8px}</style></head><body>
<button id="inc" onclick="document.querySelector('#count').textContent=++window.n">Increment</button><span id="count" style="color:#3b82f6">0</span><br>
<input id="note" aria-label="Note" placeholder="Note"><input id="secret" type="password" aria-label="Secret">
<div id="box" role="button" tabindex="0" aria-label="Drag box">Drag me</div>
<script>window.n=0;const box=document.getElementById('box');let drag;box.onmousedown=e=>{drag={x:e.clientX-box.offsetLeft,y:e.clientY-box.offsetTop}};onmousemove=e=>{if(drag){box.style.left=(e.clientX-drag.x)+'px';box.style.top=(e.clientY-drag.y)+'px'}};onmouseup=()=>{drag=null}</script></body></html>`;

function png(width: number, height: number, rgb: [number, number, number]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (data: Buffer) => {
    let c = 0xffffffff;
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(kind, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rows.set(rgb, y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const hero = png(640, 360, [99, 102, 241]);

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  const html = (body: string, status = 200) => {
    response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    response.end(body);
  };
  switch (url.pathname) {
    case "/shop":
      return html(shop);
    case "/form":
      return html(form);
    case "/frame-widget":
      return html(
        '<!doctype html><meta charset="utf-8"><title>Widget</title><button onclick="document.title=\'Frame clicked\'">Frame action</button><input placeholder="Frame field">',
      );
    case "/article":
      return html(article);
    case "/bank":
      return html(bank);
    case "/bank/card":
      return html(card);
    case "/merchant":
      return html(merchant);
    case "/perf":
      return html(perf);
    case "/record":
      return html(recordPage);
    case "/set-cookie":
      response.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "session=harness-signed-in; Path=/; Max-Age=3600",
      });
      return response.end("<!doctype html><title>Signed in</title>signed in");
    case "/cookie-check":
      return html(
        `<!doctype html><title>Cookie check</title><p id="cookies">${(request.headers.cookie ?? "").replace(/[<>&]/g, "")}</p><button>Continue</button>`,
      );
    case "/slow-image":
      setTimeout(() => {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(hero);
      }, 300);
      return;
    case "/api/slow":
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"ok":true}');
      }, 800);
      return;
    case "/api/missing":
      response.writeHead(404, { "content-type": "application/json" });
      return response.end('{"error":"missing"}');
    case "/api/error":
      response.writeHead(500, { "content-type": "application/json" });
      return response.end('{"error":"server"}');
    default:
      return html(
        `<!doctype html><title>Fixture ${url.pathname}</title><h1>${url.pathname.replace(/[<>&]/g, "")}</h1><button>Continue</button>`,
      );
  }
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

// ------------------------------------------------------------------------------------------
const results: {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
  skipped?: string;
}[] = [];
const data: Record<string, unknown> = {};
async function check(name: string, run: () => Promise<unknown>) {
  const started = Date.now();
  try {
    const value = await run();
    if (typeof value === "string" && value.startsWith("skipped:")) {
      results.push({
        name,
        ok: true,
        ms: Date.now() - started,
        skipped: value,
      });
      console.log(`- ${name} (${value})`);
      return;
    }
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`✓ ${name}`);
  } catch (error) {
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    results.push({ name, ok: false, ms: Date.now() - started, error: message });
    console.log(`✗ ${name}\n  ${message.split("\n").slice(0, 3).join("\n  ")}`);
  }
}
const rejects = async (promise: Promise<unknown>, pattern: RegExp) => {
  const outcome = await promise.then(
    () => "resolved",
    (error) => String(error instanceof Error ? error.message : error),
  );
  assert.match(outcome, pattern);
  return outcome;
};
const tokens = (bytes: number) => Math.ceil(bytes / 4);

// Built-in list hosts resolve to the fixture server, so the check never reaches the network. Hosts
// on Chrome's HSTS preload list cannot load over plain HTTP; the check uses the first that does.
const mappedDefaults = [
  "www.remitly.com",
  "www.payoneer.com",
  "www.zellepay.com",
  "www.affirm.com",
  "www.klarna.com",
  "www.westernunion.com",
  "www.paypal.com",
];
const harness = await launchBrowserHarness({
  root,
  artifacts,
  socket,
  args: [
    `--host-resolver-rules=${mappedDefaults.map((host) => `MAP ${host} 127.0.0.1:${port}`).join(",")}`,
  ],
});
const logs: { type: string; text?: string }[] = [];
const api = new BrowserAPI((item) => logs.push(item));
let mcp: Client | undefined;
let isolatedChild: ReturnType<typeof spawn> | undefined;
try {
  const browserId = await harness.browserId(api);
  data.browserId = browserId;
  const pages = new Map<string, import("playwright-core").Page>();
  const open = async (path: string) => {
    const page = await harness.context.newPage();
    await page.goto(`${base}${path}`);
    pages.set(path, page);
    return page;
  };
  for (const path of [
    "/shop",
    "/form",
    "/article",
    "/bank",
    "/merchant",
    "/perf",
    "/record",
  ])
    await open(path);
  // The user's own tab stays in front; agent tabs are background tabs.
  const front = await open("/front");
  await front.bringToFront();
  const tab = (path: string) =>
    api.getTab({ url: `${base}${path}` }, { browser: browserId });

  // ---------------------------------------------------------------- 1. Snapshots
  const shopTab = await tab("/shop");
  const formTab = await tab("/form");
  const articleTab = await tab("/article");
  const shopPage = pages.get("/shop") as import("playwright-core").Page;
  await pages.get("/form")?.locator("#password").fill("hunter22");

  await check(
    "measure snapshot bytes against AX, ARIA and visible-DOM outputs",
    async () => {
      const rows = [];
      for (const [name, current] of [
        ["shop", shopTab],
        ["form", formTab],
        ["article", articleTab],
      ] as const) {
        const ax = await current.getAXState({
          emit: false,
          disableDiffing: true,
        });
        const aria = await current.playwright.domSnapshot();
        const dom = JSON.stringify(await current.dom_cua.get_visible_dom());
        const full = await current.snapshot({
          emit: false,
          diff: false,
          maxBytes: 100000,
        });
        const budgeted = await current.snapshot({ emit: false, diff: false });
        const bytes = (text: string) => Buffer.byteLength(text);
        rows.push({
          page: name,
          interactive: (full.match(/^@e\d+ /gm) ?? []).length,
          getAXState: { bytes: bytes(ax), tokens: tokens(bytes(ax)) },
          domSnapshot: { bytes: bytes(aria), tokens: tokens(bytes(aria)) },
          visibleDom: { bytes: bytes(dom), tokens: tokens(bytes(dom)) },
          snapshot: { bytes: bytes(full), tokens: tokens(bytes(full)) },
          snapshotBudgeted: {
            bytes: bytes(budgeted),
            tokens: tokens(bytes(budgeted)),
          },
          savingVsAX: `${Math.round((1 - bytes(full) / bytes(ax)) * 100)}%`,
        });
        await writeFile(resolve(artifacts, `snapshot-${name}.txt`), full);
        await writeFile(resolve(artifacts, `ax-${name}.txt`), ax);
        assert.ok(
          bytes(full) < bytes(ax),
          `${name}: snapshot is smaller than getAXState`,
        );
      }
      data.measurements = rows;
    },
  );

  let shopSnapshot = "";
  await check(
    "shop snapshot lists interactive elements with refs",
    async () => {
      shopSnapshot = await shopTab.snapshot({
        emit: false,
        diff: false,
        maxBytes: 100000,
      });
      assert.match(shopSnapshot, /^@e\d+ searchbox "Search products"$/m);
      assert.equal(
        (shopSnapshot.match(/ button "Add to cart"$/gm) ?? []).length,
        24,
      );
      assert.match(shopSnapshot, /^@e\d+ checkbox "In stock" \[checked\]$/m);
      assert.match(shopSnapshot, /^@e\d+ combobox "Sort by"/m);
      assert.match(shopSnapshot, /^## Filters$/m);
      assert.doesNotMatch(shopSnapshot, /StaticText|InlineTextBox|generic/);
    },
  );

  await check("secure values are redacted and iframes expanded", async () => {
    const text = await formTab.snapshot({
      emit: false,
      diff: false,
      maxBytes: 100000,
    });
    assert.match(text, /textbox "Password" value="\[REDACTED\]"/);
    assert.doesNotMatch(text, /hunter22|•/);
    assert.match(text, /^frame ".*\/frame-widget"$/m);
    assert.match(text, /^@e\d+ button "Frame action"$/m);
    assert.match(text, /textbox "Email" placeholder="you@example.com"/);
    // A ref inside a same-process iframe acts on that frame's element.
    const frameRef = /^@(e\d+) button "Frame action"$/m.exec(
      text,
    )?.[1] as string;
    await formTab.click(frameRef);
    const widget = pages
      .get("/form")
      ?.frames()
      .find((frame) => frame.url().endsWith("/frame-widget"));
    assert.equal(await widget?.title(), "Frame clicked");
  });

  await check(
    "unchanged page diffs to nothing; changes diff by ref",
    async () => {
      assert.match(
        await shopTab.snapshot({ emit: false }),
        /No interactive changes\./,
      );
      await shopPage.evaluate(() => {
        const button =
          document.querySelectorAll<HTMLButtonElement>("button.add")[2];
        button.textContent = "Added ✓";
        const remove = document.createElement("button");
        remove.textContent = "Remove Green Tea Sampler";
        button.after(remove);
      });
      const diff = await shopTab.snapshot({ emit: false });
      await writeFile(resolve(artifacts, "snapshot-shop-diff.txt"), diff);
      assert.match(diff, /^~ @e\d+ button "Added ✓"$/m);
      assert.match(diff, /^\+ @e\d+ button "Remove Green Tea Sampler"$/m);
      assert.ok(
        Buffer.byteLength(diff) < 600,
        `diff is small (${Buffer.byteLength(diff)} B)`,
      );
      data.diffBytes = Buffer.byteLength(diff);
    },
  );

  await check("ref actions click the named element", async () => {
    const text = await shopTab.snapshot({
      emit: false,
      diff: false,
      maxBytes: 100000,
    });
    const refs = [...text.matchAll(/^@(e\d+) button "Add to cart"$/gm)].map(
      (m) => m[1],
    );
    // The fourth button still named "Add to cart" (an earlier check renamed the third card's).
    const expected = await shopPage.evaluate(
      () =>
        [...document.querySelectorAll<HTMLButtonElement>("button.add")].filter(
          (button) => button.textContent === "Add to cart",
        )[3].dataset.name,
    );
    await shopTab.click(`@${refs[3]}`);
    const cart = await shopPage.evaluate(
      () => (window as unknown as { cart: string[] }).cart,
    );
    assert.deepEqual(cart, [expected]);
    const search = /^@(e\d+) searchbox/m.exec(text)?.[1];
    await shopTab.setValue(search as string, "kettle");
    assert.equal(
      await shopPage.locator("input[type=search]").inputValue(),
      "kettle",
    );
  });

  await check(
    "stale refs: changed in place, removed, after reload; unknown refs",
    async () => {
      const text = await shopTab.snapshot({
        emit: false,
        diff: false,
        maxBytes: 100000,
      });
      const ref = /^@(e\d+) button "Add to cart"$/m.exec(text)?.[1] as string;
      await shopPage.evaluate(() => {
        const button = document.querySelector<HTMLButtonElement>("button.add");
        if (button) button.textContent = "Sold out";
      });
      await rejects(
        shopTab.click(ref),
        /stale_ref: e\d+ changed from button "Add to cart" to button "Sold out"/,
      );
      const link = /^@(e\d+) link "Details"$/m.exec(text)?.[1] as string;
      await shopPage.evaluate(() =>
        document.querySelector("article a")?.remove(),
      );
      await rejects(shopTab.click(link), /stale_ref: .*no longer in the page/);
      const before = Math.max(
        ...[...text.matchAll(/@e(\d+)/g)].map((m) => Number(m[1])),
      );
      const anyRef = /^@(e\d+) searchbox/m.exec(text)?.[1] as string;
      await shopPage.reload();
      await rejects(
        shopTab.click(anyRef),
        /stale_ref: .*document that was replaced/,
      );
      await rejects(shopTab.click("@e999999"), /unknown_ref/);
      await rejects(shopTab.click("x5"), /unknown_ref/);
      const after = await shopTab.snapshot({ emit: false });
      assert.match(
        after,
        /New document: refs from the previous page are invalid/,
      );
      const lowest = Math.min(
        ...[...after.matchAll(/^@e(\d+)/gm)].map((m) => Number(m[1])),
      );
      assert.ok(lowest > before, "refs are never reused after navigation");
    },
  );

  await check("snapshot over the byte budget goes to a file", async () => {
    const text = await articleTab.snapshot({
      emit: false,
      diff: false,
      maxBytes: 2000,
    });
    assert.ok(
      Buffer.byteLength(text) <= 2000,
      `inline ${Buffer.byteLength(text)} B`,
    );
    const file = /Full snapshot: (.*\.txt)$/m.exec(text)?.[1];
    assert.ok(file && existsSync(file), "full snapshot file exists");
    assert.ok(
      file.startsWith(exportsDir),
      "saved under the artifact directory",
    );
    const full = await readFile(file, "utf8");
    assert.ok(Buffer.byteLength(full) > 2000);
    assert.equal((full.match(/ link "Chapter /g) ?? []).length, 60);
    data.budget = {
      inline: Buffer.byteLength(text),
      full: Buffer.byteLength(full),
      file,
    };
  });

  // ---------------------------------------------------------------- 2. find
  await check("find ranks the search box first", async () => {
    const result = await shopTab.find("search box", { emit: false });
    assert.equal(result.matches[0].role, "searchbox");
    assert.ok(result.matches[0].reasons.length > 0);
    data.findSearch = result.matches.slice(0, 3);
  });
  await check("find refuses an ambiguous query beyond the limit", async () => {
    await shopPage.reload();
    const outcome = await rejects(
      shopTab.find("add to cart button", { emit: false }),
      /find_ambiguous: 24 elements match "add to cart button" equally well \(limit 20\)/,
    );
    data.findAmbiguous = outcome;
  });
  await check("find uses nearby text to pick one card's button", async () => {
    const result = await shopTab.find("add to cart blue ceramic mug", {
      emit: false,
    });
    const top = result.matches[0];
    assert.equal(top.role, "button");
    assert.equal(top.name, "Add to cart");
    assert.ok(top.score > (result.matches[1]?.score ?? 0));
    assert.ok(top.reasons.some((reason) => reason.startsWith("nearby")));
    await shopTab.click(top.ref);
    const cart = await shopPage.evaluate(
      () => (window as unknown as { cart: string[] }).cart,
    );
    assert.deepEqual(cart, ["Blue Ceramic Mug"]);
    data.findNearby = result.matches.slice(0, 3);
  });
  await check("find matches roles, labels and placeholders", async () => {
    const expectations: [typeof shopTab, string, string, RegExp][] = [
      [shopTab, "sort by dropdown", "combobox", /Sort by/],
      [shopTab, "in stock checkbox", "checkbox", /In stock/],
      [formTab, "email field", "textbox", /Email/],
      [formTab, "password", "textbox", /Password/],
      [formTab, "create account", "button", /Create account/],
      [formTab, "country picker", "combobox", /Country/],
      [formTab, "message box", "textbox", /Message/],
    ];
    const found = [];
    for (const [current, query, role, name] of expectations) {
      const result = await current.find(query, { emit: false });
      found.push({ query, top: result.matches[0] });
      assert.equal(result.matches[0]?.role, role, query);
      assert.match(result.matches[0]?.name ?? "", name, query);
      assert.ok(!JSON.stringify(result).includes("hunter22"));
    }
    data.findExamples = found;
  });
  await check("find: invalid, empty and deterministic", async () => {
    await rejects(shopTab.find("", { emit: false }), /invalid_query/);
    await rejects(shopTab.find("the", { emit: false }), /invalid_query/);
    await rejects(
      shopTab.find("x".repeat(201), { emit: false }),
      /invalid_query/,
    );
    const none = await shopTab.find("zebra unicorn", { emit: false });
    assert.equal(none.matches.length, 0);
    assert.ok(none.hint);
    const a = await formTab.find("terms checkbox", { emit: false });
    const b = await formTab.find("terms checkbox", { emit: false });
    assert.deepEqual(a, b);
    await rejects(
      shopTab.find("details", { emit: false, limit: 5 }),
      /find_ambiguous/,
    );
  });

  // ---------------------------------------------------------------- 4. Sensitive sites
  const bankTab = await tab("/bank");
  const bankPage = pages.get("/bank") as import("playwright-core").Page;
  const transfers = () =>
    bankPage.evaluate(
      () => (window as unknown as { transfers?: number }).transfers ?? 0,
    );
  await check(
    "sensitive page: rule from the user's list, warnings for bad lines",
    async () => {
      const info = await bankTab.sensitiveSite();
      assert.equal(info.sensitive, true);
      assert.equal(info.rule, "127.0.0.1/bank");
      assert.equal(info.source, "user");
      assert.ok(info.warnings.some((warning) => warning.startsWith("line 3")));
    },
  );
  await check("sensitive page: reads stay allowed", async () => {
    const text = await bankTab.snapshot({ emit: false, diff: false });
    assert.match(text, /button "Transfer"/);
    assert.equal(
      (await bankTab.find("transfer button", { emit: false })).matches[0].name,
      "Transfer",
    );
    await bankTab.getAXState({ emit: false });
    assert.ok((await bankTab.getScreenshot({ emit: false })).length > 1000);
    assert.equal(await bankTab.title(), "Fixture Bank – Transfers");
    await bankTab.dom_cua.get_visible_dom();
    await bankTab.dev.logs();
    await bankTab.scroll([200, 200], "down");
  });
  await check(
    "sensitive page: every input path is refused before dispatch",
    async () => {
      const text = await bankTab.snapshot({ emit: false, diff: false });
      const transfer = /^@(e\d+) button "Transfer"$/m.exec(text)?.[1] as string;
      const amount = /^@(e\d+) textbox "Amount"$/m.exec(text)?.[1] as string;
      const code =
        /site_blocked_by_user: 127\.0\.0\.1 matches the explicit site block "127\.0\.0\.1\/bank"/;
      const box = await bankPage.locator("#transfer").boundingBox();
      assert.ok(box);
      const point: [number, number] = [box.x + 5, box.y + 5];
      const dom = await bankTab.dom_cua.get_visible_dom();
      const node = dom.frames
        .flatMap(
          (frame: { nodes: { node_id: string; name: string }[] }) =>
            frame.nodes,
        )
        .find((item: { name: string }) => item.name === "Transfer");
      const cdp = (await bankTab.capabilities.get("cdp")) as {
        send: (method: string, params?: unknown) => Promise<unknown>;
      };
      const attempts: [string, () => Promise<unknown>][] = [
        ["ref click", () => bankTab.click(transfer)],
        ["coordinate click", () => bankTab.click(point)],
        ["set value", () => bankTab.setValue(amount, "999")],
        ["type", () => bankTab.typeText(amount, "999")],
        ["key", () => bankTab.pressKey(null, "Enter")],
        ["paste", () => bankTab.paste(amount, "999")],
        ["cua click", () => bankTab.cua.click({ x: point[0], y: point[1] })],
        [
          "dom click",
          () => bankTab.dom_cua.click({ node_id: node?.node_id ?? "" }),
        ],
        [
          "playwright click",
          () =>
            bankTab.playwright
              .getByRole("button", { name: "Transfer" })
              .click(),
        ],
        [
          "playwright fill",
          () => bankTab.playwright.locator("#amount").fill("999"),
        ],
        ["playwright evaluate", () => bankTab.playwright.evaluate(() => 1)],
        [
          "playwright mouse",
          () => bankTab.playwright.mouse.click(point[0], point[1]),
        ],
        [
          "cdp input",
          () =>
            cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a" }),
        ],
      ];
      const outcomes: Record<string, string> = {};
      for (const [name, attempt] of attempts)
        outcomes[name] = await rejects(attempt(), code);
      assert.equal(await transfers(), 0, "no transfer happened");
      assert.equal(
        await bankPage.locator("#amount").inputValue(),
        "",
        "amount untouched",
      );
      // Navigation is allowed (a read), and the CDP read path still works.
      await cdp.send("Page.getLayoutMetrics");
      data.sensitiveOutcomes = outcomes;
    },
  );
  await check(
    "explicit site block can be removed by the user without an approval API",
    async () => {
      const original = await readFile(sensitiveFile, "utf8");
      try {
        await writeFile(sensitiveFile, "# no explicit site blocks\n");
        assert.equal((await bankTab.sensitiveSite()).sensitive, false);
        await bankTab.playwright.locator("#transfer").click();
        assert.equal(await transfers(), 1);
      } finally {
        await writeFile(sensitiveFile, original);
      }
    },
  );
  await check(
    "embedded sensitive frame: frame actions refused, page actions allowed",
    async () => {
      const merchantTab = await tab("/merchant");
      const merchantPage = pages.get(
        "/merchant",
      ) as import("playwright-core").Page;
      const text = await merchantTab.snapshot({ emit: false, diff: false });
      const coupon = /^@(e\d+) button "Apply coupon"$/m.exec(
        text,
      )?.[1] as string;
      const pay = /^@(e\d+) button "Pay"$/m.exec(text)?.[1] as string;
      assert.ok(coupon && pay, text);
      await merchantTab.click(coupon);
      assert.equal(
        await merchantPage.evaluate(
          () => (window as unknown as { coupons: number }).coupons,
        ),
        1,
      );
      const frameBox = await merchantPage.locator("#card").boundingBox();
      assert.ok(frameBox);
      const code =
        /site_blocked_by_user: 127\.0\.0\.1 matches .*"127\.0\.0\.1\/bank"/;
      await rejects(merchantTab.click(pay), code);
      await rejects(
        merchantTab.click([frameBox.x + 20, frameBox.y + 20]),
        code,
      );
      await rejects(
        merchantTab.playwright
          .frameLocator("#card")
          .getByRole("button", { name: "Pay" })
          .click(),
        code,
      );
      assert.equal(
        await merchantPage.evaluate(
          () => (window as unknown as { paid: number }).paid,
        ),
        0,
      );
    },
  );
  await check(
    "former built-in finance domains add no second approval gate",
    async () => {
      const loaded: string[] = [];
      for (const host of mappedDefaults) {
        if (loaded.length === 2) break;
        const page = await harness.context.newPage();
        const ok = await page
          .goto(`http://${host}/checkout`, { timeout: 8000 })
          .then(
            () => page.url() === `http://${host}/checkout`,
            () => false,
          );
        if (!ok) {
          await page.close();
          continue;
        }
        loaded.push(host);
        const target = await api.getTab(
          { url: page.url() },
          { browser: browserId },
        );
        const info = await target.sensitiveSite();
        assert.equal(info.sensitive, false);
        await target.click([50, 50]);
        await target.playwright.evaluate(() => {
          document.body.dataset.harnessApproval = "dispatched";
        });
        assert.equal(
          await page.getAttribute("body", "data-harness-approval"),
          "dispatched",
        );
      }
      data.defaultHosts = loaded;
      assert.ok(
        loaded.length >= 1,
        "at least one fixture-mapped former built-in domain must run",
      );
    },
  );

  // The user's blocked websites (docs/features/interface.md): set in the test worker's own
  // settings domain, forwarded by the host, refused by the extension without a prompt.
  await check(
    "blocked websites are refused at once, other tabs keep working",
    async () => {
      const domain = "dev.novnski.macos-computer-use.worker.e2e";
      const setSites = async (sites: string[]) => {
        let current: Record<string, unknown> = {};
        try {
          current = JSON.parse(
            execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
              input: execFileSync("defaults", ["export", domain, "-"], {
                stdio: ["ignore", "pipe", "pipe"],
              }),
            }).toString(),
          );
        } catch {}
        const settings = {
          ...((current.InterfaceSettings as Record<string, unknown>) ?? {}),
          blockedSites: sites,
        };
        const json = resolve(artifacts, "settings-domain.json");
        const plist = resolve(artifacts, "settings-domain.plist");
        await writeFile(
          json,
          JSON.stringify({ ...current, InterfaceSettings: settings }),
        );
        execFileSync("plutil", ["-convert", "xml1", "-o", plist, json]);
        execFileSync("defaults", ["import", domain, plist]);
        // The worker re-reads settings at most once a second; the host polls every 500 ms.
        await sleep(1800);
      };
      await setSites(["127.0.0.1/article"]);
      try {
        const started = Date.now();
        await rejects(
          tab("/article").then((blocked) => blocked.click([40, 40])),
          /site_blocked_by_user: 127\.0\.0\.1\/article/,
        );
        data.blockedSiteMs = Date.now() - started;
        assert.ok(
          Date.now() - started < 5000,
          "refused without waiting on a prompt",
        );
        await (await tab("/shop")).click([40, 40]);
      } finally {
        await setSites([]);
      }
    },
  );

  // ---------------------------------------------------------------- 5. Traces and network
  const perfTab = await tab("/perf");
  await check(
    "trace: start, navigate, long task, stop with a compact summary",
    async () => {
      await perfTab.dev.trace.start();
      await rejects(perfTab.dev.trace.start(), /trace_already_running/);
      await perfTab.reload();
      // The reloaded page says when its scripted work (the layout shift, the slow request) is done
      // (10 s at most): the trace must contain both.
      let busy: string | undefined;
      for (const end = Date.now() + 10000; Date.now() < end; ) {
        const snapshot = await perfTab.snapshot({ emit: false, diff: false });
        busy = /^@(e\d+) button "Busy"$/m.exec(snapshot)?.[1];
        if (busy && /button "Perf work done"/.test(snapshot)) break;
        busy = undefined;
        await sleep(100);
      }
      assert.ok(busy, "the reloaded page finished its scripted work");
      await perfTab.click(busy);
      await sleep(300);
      const result = await perfTab.dev.trace.stop();
      const file = await readFile(result.path);
      assert.equal(
        createHash("sha256").update(file).digest("hex"),
        result.sha256,
      );
      assert.equal(file.length, result.bytes);
      assert.ok(result.path.startsWith(resolve(exportsDir, "traces")));
      assert.ok(existsSync(result.summaryPath));
      const { summary, network } = result;
      assert.ok(
        summary.longTasks.count >= 1,
        JSON.stringify(summary.longTasks),
      );
      assert.ok(
        summary.longTasks.longestMs >= 120,
        JSON.stringify(summary.longTasks),
      );
      assert.ok(summary.lcp && summary.lcp.ms > 0, JSON.stringify(summary));
      assert.ok(summary.cls && summary.cls.value > 0, JSON.stringify(summary));
      const slow = network.slowest.find((request) =>
        request.url.includes("/api/slow"),
      );
      assert.ok(
        slow && (slow.durationMs ?? 0) >= 700,
        JSON.stringify(network.slowest),
      );
      assert.equal(slow.url, `${base}/api/slow?…`);
      const failed = network.failed.map(
        (request) => `${request.url} ${request.status ?? request.failure}`,
      );
      assert.ok(
        failed.some((line) => line.endsWith("/api/missing 404")),
        failed.join("\n"),
      );
      assert.ok(
        failed.some((line) => line.endsWith("/api/error 500")),
        failed.join("\n"),
      );
      assert.ok(
        network.failed.some((request) =>
          request.failure?.startsWith("net::ERR_"),
        ),
        failed.join("\n"),
      );
      const summaryText = JSON.stringify({ summary, network });
      assert.ok(
        !summaryText.includes("secret-token"),
        "query strings are stripped",
      );
      data.trace = {
        bytes: result.bytes,
        summaryBytes: Buffer.byteLength(summaryText),
        summaryTokens: tokens(Buffer.byteLength(summaryText)),
        summary,
        network,
      };
    },
  );
  await check(
    "trace: stop without start; auto-stop at the duration cap; byte cap",
    async () => {
      await rejects(perfTab.dev.trace.stop(), /trace_not_running/);
      await perfTab.dev.trace.start({ maxDurationMs: 1000 });
      // The trace stops itself at the cap: wait for its own status, 5 s at most.
      const capDeadline = Date.now() + 5000;
      while (
        (await perfTab.dev.trace.status()).state !== "done" &&
        Date.now() < capDeadline
      )
        await sleep(100);
      assert.equal((await perfTab.dev.trace.status()).state, "done");
      const auto = await perfTab.dev.trace.stop();
      assert.equal(auto.autoStopped, true);
      await perfTab.dev.trace.start({ maxBytes: 1024 * 1024 });
      await perfTab.reload();
      await sleep(1500);
      const capped = await perfTab.dev.trace.stop();
      assert.ok(capped.bytes <= 1024 * 1024, `${capped.bytes} bytes`);
      data.traceCapped = {
        bytes: capped.bytes,
        truncated: capped.truncated,
        bufferFull: capped.bufferFull,
      };
      await rejects(
        perfTab.dev.trace.start({ maxDurationMs: 10 }),
        /maxDurationMs must be/,
      );
    },
  );
  await check("network capture on its own", async () => {
    await perfTab.dev.network.start();
    await rejects(perfTab.dev.network.start(), /network_already_running/);
    await pages
      .get("/perf")
      ?.evaluate(() =>
        Promise.allSettled([fetch("/api/missing?b=1"), fetch("/api/slow?b=1")]),
      );
    const summary = await perfTab.dev.network.stop();
    assert.ok(summary.requests >= 2);
    assert.ok(summary.failed.some((request) => request.status === 404));
    await rejects(perfTab.dev.network.summary(), /network_not_running/);
  });

  // ---------------------------------------------------------------- 6. Recordings
  const recordTab = await tab("/record");
  const recordPageHandle = pages.get(
    "/record",
  ) as import("playwright-core").Page;
  const cursorVisibility = () =>
    recordPageHandle.evaluate(() => {
      const cursor = document.querySelector("[data-macos-computer-use-cursor]");
      return cursor ? getComputedStyle(cursor).visibility : "absent";
    });
  let recording:
    | Awaited<ReturnType<typeof recordTab.recording.stop>>
    | undefined;
  /** Each decoded GIF frame's start and the GIF's end, in ms from its first frame. */
  let decodedTimes: { times: number[]; end: number } | undefined;
  await check(
    "recording: actions with overlays saved as a verified GIF",
    async () => {
      const started = await recordTab.recording.start({ fps: 5 });
      assert.equal(started.cursorHidden, true);
      await rejects(recordTab.recording.start(), /recording_already_running/);
      const text = await recordTab.snapshot({ emit: false, diff: false });
      const inc = /^@(e\d+) button "Increment"$/m.exec(text)?.[1] as string;
      const note = /^@(e\d+) textbox "Note"/m.exec(text)?.[1] as string;
      const secret = /^@(e\d+) textbox "Secret"/m.exec(text)?.[1] as string;
      const box = /^@(e\d+) button "Drag box"$/m.exec(text)?.[1] as string;
      await sleep(400);
      await recordTab.click(inc);
      await sleep(500);
      assert.equal(
        await cursorVisibility(),
        "hidden",
        "activity cursor hidden while recording",
      );
      await recordTab.click(inc);
      await sleep(500);
      await recordTab.typeText(note, "hello");
      await sleep(400);
      await recordTab.typeText(secret, "hunter22");
      await sleep(400);
      const boxBounds = await recordPageHandle.locator("#box").boundingBox();
      assert.ok(boxBounds);
      await recordTab.drag(box, [
        boxBounds.x + boxBounds.width / 2 + 260,
        boxBounds.y + boxBounds.height / 2,
      ]);
      await sleep(500);
      await recordTab.playwright
        .getByRole("button", { name: "Increment" })
        .click();
      await sleep(600);
      recording = await recordTab.recording.stop();
      assert.equal(
        await cursorVisibility(),
        "visible",
        "activity cursor restored after the recording",
      );
      assert.equal(
        await recordPageHandle.evaluate(
          () => (window as unknown as { n: number }).n,
        ),
        3,
      );
      const bytes = await readFile(recording.path);
      assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        recording.sha256,
      );
      assert.equal(bytes.subarray(0, 6).toString("latin1"), "GIF89a");
      assert.ok(existsSync(recording.manifest));
      assert.ok(
        !existsSync(resolve(recording.path, "../frames")),
        "frames removed",
      );
      assert.ok(recording.frames >= 5, `${recording.frames} frames`);
      const kinds = recording.actions.map((action) => action.kind);
      assert.deepEqual(kinds, [
        "click",
        "click",
        "type",
        "type",
        "drag",
        "click",
      ]);
      assert.equal(recording.actions[3].label, "type ***");
      assert.ok(
        !(await readFile(recording.manifest, "utf8")).includes("hunter22"),
      );
      assert.ok(
        recording.sources.screencast + recording.sources.capture ===
          recording.frames ||
          recording.frames <=
            recording.sources.screencast + recording.sources.capture,
      );
      data.recording = recording;
    },
  );
  await check(
    "recording: Chrome decodes every frame; overlays and progress bar are drawn, cursor is not",
    async () => {
      assert.ok(recording);
      const viewportWidth = await recordPageHandle.evaluate(() => innerWidth);
      const decoder = await harness.context.newPage();
      await decoder.goto(`${base}/decoder`);
      const gif = (await readFile(recording.path)).toString("base64");
      const actions = recording.actions.filter(
        (action) => action.x !== undefined,
      );
      const report = await decoder.evaluate(
        async ({ gif, actions, first, scale }) => {
          const bytes = Uint8Array.from(atob(gif), (c) => c.charCodeAt(0));
          const Decoder = (
            globalThis as unknown as {
              ImageDecoder: new (
                init: unknown,
              ) => {
                tracks: {
                  ready: Promise<void>;
                  selectedTrack: { frameCount: number };
                };
                decode: (options: {
                  frameIndex: number;
                }) => Promise<{ image: VideoFrame }>;
              };
            }
          ).ImageDecoder;
          const decoder = new Decoder({ data: bytes, type: "image/gif" });
          await decoder.tracks.ready;
          const count = decoder.tracks.selectedTrack.frameCount;
          const times: number[] = [];
          let end = 0;
          for (let i = 0; i < count; i++) {
            const { image } = await decoder.decode({ frameIndex: i });
            times.push(image.timestamp / 1000);
            end = (image.timestamp + (image.duration ?? 0)) / 1000;
            image.close();
          }
          const pixels = async (index: number) => {
            const { image } = await decoder.decode({ frameIndex: index });
            const canvas = new OffscreenCanvas(
              image.displayWidth,
              image.displayHeight,
            );
            const context = canvas.getContext(
              "2d",
            ) as OffscreenCanvasRenderingContext2D;
            context.drawImage(image, 0, 0);
            image.close();
            return context.getImageData(0, 0, canvas.width, canvas.height);
          };
          const count2 = (
            img: ImageData,
            x0: number,
            y0: number,
            x1: number,
            y1: number,
            test: (r: number, g: number, b: number) => boolean,
          ) => {
            let n = 0;
            for (
              let y = Math.max(0, Math.floor(y0));
              y < Math.min(img.height, y1);
              y++
            )
              for (
                let x = Math.max(0, Math.floor(x0));
                x < Math.min(img.width, x1);
                x++
              ) {
                const i = (y * img.width + x) * 4;
                if (test(img.data[i], img.data[i + 1], img.data[i + 2])) n++;
              }
            return n;
          };
          const red = (r: number, g: number, b: number) =>
            r > 200 && g < 110 && b < 110;
          const dark = (r: number, g: number, b: number) =>
            r < 70 && g < 70 && b < 70;
          const blue = (r: number, g: number, b: number) =>
            b > 180 && r < 90 && g > 70 && g < 140;
          const checks = [];
          for (const action of actions) {
            const at = action.t - first;
            const index = times.findIndex(
              (time, i) => time >= at - 1 || i === times.length - 1,
            );
            const img = await pixels(index);
            const x = (action.x ?? 0) * scale;
            const y = (action.y ?? 0) * scale;
            checks.push({
              label: action.label,
              index,
              red: count2(img, x - 24, y - 24, x + 24, y + 24, red),
              cursorDark: count2(img, x + 2, y + 2, x + 20, y + 20, dark),
              label_box: count2(img, 8, 8, 120, 30, dark),
            });
          }
          const firstImage = await pixels(0);
          const lastImage = await pixels(count - 1);
          const bar = (img: ImageData) =>
            count2(img, 0, img.height - 2, img.width, img.height - 1, blue) /
            img.width;
          return {
            count,
            times,
            end,
            checks,
            firstBar: bar(firstImage),
            lastBar: bar(lastImage),
            width: lastImage.width,
          };
        },
        {
          gif,
          actions,
          first: recording.firstFrameMs,
          scale: recording.width / viewportWidth,
        },
      );
      const { times, end, ...pixels } = report;
      data.recordingPixels = pixels;
      decodedTimes = { times, end };
      assert.equal(
        report.count,
        recording.frames,
        "Chrome decodes the declared frame count",
      );
      for (const item of report.checks) {
        assert.ok(
          item.red > 20,
          `click/drag overlay drawn for ${item.label}: ${JSON.stringify(item)}`,
        );
        assert.ok(
          item.cursorDark < 8,
          `no activity cursor in the frame for ${item.label}: ${JSON.stringify(item)}`,
        );
        assert.ok(
          item.label_box > 100,
          `label drawn for ${item.label}: ${JSON.stringify(item)}`,
        );
      }
      assert.ok(
        report.firstBar < 0.3,
        `progress starts low (${report.firstBar})`,
      );
      assert.ok(report.lastBar > 0.9, `progress ends full (${report.lastBar})`);
      await decoder.close();
    },
  );
  // docs/features/browser.md, "Recordings": the GIF keeps real time. Per-frame delays (rounded,
  // stretched to 20 ms, 100 ms for two frames in one millisecond) had run it 122 ms ahead within
  // 5 s, so a frame from before a drag played at the drag's time without its overlay (a5787ea).
  await check(
    "recording: GIF frames play at their capture times; the GIF lasts the wall time",
    async () => {
      assert.ok(recording && decodedTimes);
      const manifest = JSON.parse(
        await readFile(recording.manifest, "utf8"),
      ) as {
        frameTimes?: {
          capturedMs: number;
          startMs: number;
          copiedFromMs?: number;
          merged?: boolean;
        }[];
      };
      const frames = manifest.frameTimes ?? [];
      const { times, end } = decodedTimes;
      const first = recording.firstFrameMs;
      assert.equal(
        frames.length,
        recording.sources.screencast + recording.sources.capture,
        "recording.json lists every frame the GIF was made of",
      );
      const grid = (ms: number) => Math.round(ms / 10) * 10;
      // Each frame starts at its capture time on the 10 ms grid, or 20 ms after the frame before
      // it when that is later (docs/features/browser.md, "Recordings").
      let previous = Number.NEGATIVE_INFINITY;
      // An action before the first stored capture repeats that first capture (browser.md).
      const firstCapture = frames.find(
        (frame) => frame.copiedFromMs === undefined,
      )?.capturedMs;
      for (const [index, frame] of frames.entries()) {
        assert.equal(
          frame.startMs,
          Math.max(grid(frame.capturedMs), previous + 20),
          `frame ${index} starts at its capture time: ${JSON.stringify({ previous, frame })}`,
        );
        // A frame inserted at an action's time repeats an earlier capture, or the first one.
        assert.ok(
          frame.copiedFromMs === undefined ||
            frame.copiedFromMs <= frame.capturedMs ||
            frame.copiedFromMs === firstCapture,
          `frame ${index} repeats an earlier capture: ${JSON.stringify(frame)}`,
        );
        previous = frame.startMs;
      }
      // The GIF plays every frame that is not merged into the one before at its start.
      const shown = frames.filter((frame) => !frame.merged);
      assert.equal(
        shown.length,
        times.length,
        "one GIF frame per unmerged frame",
      );
      for (const [index, frame] of shown.entries())
        assert.ok(
          Math.abs(times[index] + first - frame.startMs) <= 1,
          `GIF frame ${index} plays at its start: ${JSON.stringify({ playsAtMs: times[index] + first, frame })}`,
        );
      // The last frame lasts until the stop, 20 ms at least.
      const endMs = end + first;
      const stopMs = Math.max(grid(recording.durationMs), previous + 20);
      assert.ok(
        Math.abs(endMs - stopMs) <= 1,
        `the GIF ends at the stop: ${JSON.stringify({ endMs, stopMs, durationMs: recording.durationMs })}`,
      );
      return {
        frames: frames.length,
        merged: frames.length - shown.length,
        copied: frames.filter((frame) => frame.copiedFromMs !== undefined)
          .length,
        maxLateMs: Math.max(
          ...frames.map((frame) => frame.startMs - grid(frame.capturedMs)),
        ),
        endMs,
        durationMs: recording.durationMs,
      };
    },
  );
  // docs/features/capture-privacy.md, items 29–30: password inputs are filled in recordings and
  // tab screenshots; the raw Playwright screenshot is the control that shows the field.
  await check(
    "recording and tab screenshots fill the password input",
    async () => {
      assert.ok(recording);
      const box = await recordPageHandle.locator("#secret").boundingBox();
      assert.ok(box);
      const viewportWidth = await recordPageHandle.evaluate(() => innerWidth);
      const masked = Buffer.from(
        await recordTab.getScreenshot({ emit: false }),
      ).toString("base64");
      const playwrightMasked = (
        await recordTab.playwright.screenshot()
      ).toString("base64");
      const locatorMasked = (
        await recordTab.playwright.locator("html").screenshot()
      ).toString("base64");
      const raw = (await recordPageHandle.screenshot()).toString("base64");
      const decoder = await harness.context.newPage();
      await decoder.goto(`${base}/decoder`);
      const report = await decoder.evaluate(
        async ({
          gif,
          masked,
          playwrightMasked,
          locatorMasked,
          raw,
          box,
          viewportWidth,
        }) => {
          const fill = (img: ImageData, scale: number) => {
            let n = 0;
            let total = 0;
            const inset = 4;
            for (
              let y = Math.floor((box.y + inset) * scale);
              y < (box.y + box.height - inset) * scale;
              y++
            )
              for (
                let x = Math.floor((box.x + inset) * scale);
                x < (box.x + box.width - inset) * scale;
                x++
              ) {
                const i = (y * img.width + x) * 4;
                total++;
                if (
                  Math.abs(img.data[i] - 120) <= 20 &&
                  Math.abs(img.data[i + 1] - 120) <= 20 &&
                  Math.abs(img.data[i + 2] - 120) <= 20
                )
                  n++;
              }
            return total ? n / total : 0;
          };
          const draw = (
            image: CanvasImageSource,
            width: number,
            height: number,
          ) => {
            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext(
              "2d",
            ) as OffscreenCanvasRenderingContext2D;
            context.drawImage(image, 0, 0);
            return context.getImageData(0, 0, width, height);
          };
          const png = async (base64: string) => {
            const bitmap = await createImageBitmap(
              new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]),
            );
            const img = draw(bitmap, bitmap.width, bitmap.height);
            return fill(img, bitmap.width / viewportWidth);
          };
          const Decoder = (
            globalThis as unknown as {
              ImageDecoder: new (
                init: unknown,
              ) => {
                tracks: {
                  ready: Promise<void>;
                  selectedTrack: { frameCount: number };
                };
                decode: (options: {
                  frameIndex: number;
                }) => Promise<{ image: VideoFrame }>;
              };
            }
          ).ImageDecoder;
          const decoder = new Decoder({
            data: Uint8Array.from(atob(gif), (c) => c.charCodeAt(0)),
            type: "image/gif",
          });
          await decoder.tracks.ready;
          const count = decoder.tracks.selectedTrack.frameCount;
          const frame = async (index: number) => {
            const { image } = await decoder.decode({ frameIndex: index });
            const img = draw(image, image.displayWidth, image.displayHeight);
            const scale = image.displayWidth / viewportWidth;
            image.close();
            return fill(img, scale);
          };
          return {
            first: await frame(0),
            last: await frame(count - 1),
            masked: await png(masked),
            playwrightMasked: await png(playwrightMasked),
            locatorMasked: await png(locatorMasked),
            raw: await png(raw),
          };
        },
        {
          gif: (await readFile(recording.path)).toString("base64"),
          masked,
          playwrightMasked,
          locatorMasked,
          raw,
          box,
          viewportWidth,
        },
      );
      data.passwordFill = report;
      assert.ok(report.first > 0.9, `first frame filled: ${report.first}`);
      assert.ok(report.last > 0.9, `last frame filled: ${report.last}`);
      assert.ok(
        report.masked > 0.95,
        `tab screenshot masked: ${report.masked}`,
      );
      assert.ok(report.raw < 0.2, `control shows the field: ${report.raw}`);
      assert.ok(
        report.playwrightMasked > 0.95,
        `public Playwright screenshot masked: ${report.playwrightMasked}`,
      );
      assert.ok(
        report.locatorMasked > 0.95,
        `public locator screenshot masked: ${report.locatorMasked}`,
      );
      await decoder.close();
    },
  );
  await check(
    "recording: control: the live page does show the activity cursor",
    async () => {
      await recordTab.click([300, 40]);
      await sleep(300);
      assert.equal(await cursorVisibility(), "visible");
      const shot = await recordPageHandle.screenshot();
      await writeFile(resolve(artifacts, "record-page-with-cursor.png"), shot);
    },
  );
  await check(
    "screenshots mask iframe and open-shadow password inputs",
    async () => {
      const page = await open("/decoder?nested-passwords");
      try {
        await page.evaluate(() => {
          document.documentElement.style.minHeight = "100vh";
          document.body.style.cssText = "margin:0;background:white";
          const frame = document.createElement("iframe");
          frame.id = "password-frame";
          frame.style.cssText =
            "position:absolute;left:20px;top:20px;width:350px;height:120px;border:0";
          frame.srcdoc =
            '<body style="margin:0"><input id="frame-secret" type="password" value="nested-secret" style="width:250px;height:40px;font-size:24px;background:white;color:black"></body>';
          document.body.append(frame);
          const host = document.createElement("div");
          host.id = "shadow-host";
          host.style.cssText = "position:absolute;left:20px;top:180px";
          host.attachShadow({ mode: "open" }).innerHTML =
            '<input id="shadow-secret" type="password" value="shadow-secret" style="width:250px;height:40px;font-size:24px;background:white;color:black">';
          document.body.append(host);
        });
        const frameInput = page
          .frameLocator("#password-frame")
          .locator("#frame-secret");
        await frameInput.waitFor();
        const boxes = [
          await frameInput.boundingBox(),
          await page.locator("#shadow-secret").boundingBox(),
        ];
        assert.ok(boxes.every(Boolean));
        const current = await tab("/decoder?nested-passwords");
        const shots = {
          tab: Buffer.from(await current.getScreenshot({ emit: false })),
          playwright: await current.playwright.screenshot(),
          locator: await current.playwright.locator("html").screenshot(),
          raw: await page.screenshot(),
        };
        const width = await page.evaluate(() => innerWidth);
        const ratios: Record<string, number[]> = {};
        for (const [name, bytes] of Object.entries(shots)) {
          await writeFile(
            resolve(artifacts, `nested-passwords-${name}.png`),
            bytes,
          );
          const image = decodePng(bytes);
          const scale = image.width / width;
          ratios[name] = boxes.map((box) => {
            assert.ok(box);
            let total = 0,
              grey = 0;
            for (
              let y = Math.ceil((box.y + 5) * scale);
              y < (box.y + box.height - 5) * scale;
              y++
            )
              for (
                let x = Math.ceil((box.x + 5) * scale);
                x < (box.x + box.width - 5) * scale;
                x++
              ) {
                const offset = (y * image.width + x) * 4;
                total++;
                if (
                  [0, 1, 2].every(
                    (channel) =>
                      Math.abs(image.data[offset + channel] - 120) < 10,
                  )
                )
                  grey++;
              }
            return grey / total;
          });
        }
        data.nestedPasswordFill = ratios;
        for (const name of ["tab", "playwright", "locator"])
          assert.ok(
            ratios[name].every((ratio) => ratio > 0.95),
            `${name} masks iframe and shadow fields: ${JSON.stringify(ratios[name])}`,
          );
        assert.ok(
          ratios.raw.every((ratio) => ratio < 0.2),
          "raw control leaves both fields visible",
        );
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "recording: stop without start; empty-start validation",
    async () => {
      await rejects(recordTab.recording.stop(), /recording_not_running/);
      await rejects(recordTab.recording.start({ fps: 30 }), /fps must be/);
    },
  );

  // ---------------------------------------------------------------- 3. Isolated profile
  type Isolated = Awaited<ReturnType<typeof api.getBrowser>> & {
    isolated: true;
    close: () => Promise<boolean>;
  };
  const getIsolated = async () =>
    (await api.getBrowser({ isolated: true })) as Isolated;
  let isolatedId = "";
  let isolatedProfile = "";
  let isolatedPid = 0;
  const registry = resolve(
    homedir(),
    "Library/Caches/macos-computer-use/browsers",
  );
  const registryEntry = async (id: string) => {
    for (const name of await readdir(registry).catch(() => [] as string[])) {
      const entry = JSON.parse(
        await readFile(resolve(registry, name), "utf8").catch(() => "{}"),
      );
      if (entry.id === id)
        return entry as {
          browserPid: number;
          name: string;
          isolated?: { profile: string; taskId: string };
        };
    }
    return undefined;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await check(
    "isolated profile: fresh headless Chrome for Testing with mock keychain",
    async () => {
      await harness.context
        .newPage()
        .then((page) => page.goto(`${base}/set-cookie`));
      const isolated = await getIsolated();
      assert.equal(isolated.isolated, true);
      isolatedId = isolated.browserId;
      assert.notEqual(isolatedId, browserId);
      const entry = await registryEntry(isolatedId);
      assert.ok(entry?.isolated, "registry marks the isolated browser");
      assert.equal(entry.name, "Chrome for Testing (isolated)");
      isolatedProfile = entry.isolated.profile;
      isolatedPid = entry.browserPid;
      assert.ok(isolatedProfile.startsWith(`${isolatedRoot}/`));
      const command = execFileSync("/bin/ps", [
        "-ww",
        "-o",
        "command=",
        "-p",
        String(isolatedPid),
      ]).toString();
      for (const flag of [
        "--use-mock-keychain",
        "--password-store=basic",
        "--headless",
        `--user-data-dir=${isolatedProfile}`,
      ])
        assert.ok(command.includes(flag), `${flag} in ${command}`);
      assert.ok(!command.includes("Application Support/Google/Chrome"));
      const listed = await api.listBrowsers({ emit: false });
      assert.equal(
        listed.find((item) => item.id === isolatedId)?.type,
        "isolated",
      );
      await rejects(
        api.getBrowser({ id: "Chrome for Testing (isolated)" }),
        /not connected|Multiple/,
      );
      const again = await getIsolated();
      assert.equal(
        again.browserId,
        isolatedId,
        "one isolated browser per task",
      );
      data.isolated = {
        profile: isolatedProfile,
        pid: isolatedPid,
        command: command.trim(),
      };
    },
  );
  await check(
    "isolated profile: logged out, snapshots and the guard work there",
    async () => {
      const isolated = await getIsolated();
      const page = await isolated.tabs.new();
      await page.goto(`${base}/cookie-check`);
      const text = await page.snapshot({ emit: false, diff: false });
      assert.match(text, /Cookie check/);
      const cookies = await page.playwright.locator("#cookies").innerText();
      assert.equal(cookies, "", "no cookie from the harness profile");
      const harnessCookies = await harness.context.cookies(base);
      assert.ok(
        harnessCookies.some((cookie) => cookie.name === "session"),
        "control: harness profile has the cookie",
      );
      await page.goto(`${base}/bank`);
      await rejects(page.click([20, 20]), /site_blocked_by_user/);
    },
  );
  await check(
    "isolated profile: another task does not see it (MCP server)",
    async () => {
      const client = new Client({ name: "browser-features-e2e", version: "1" });
      mcp = client;
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve(root, "dist/server.js")],
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
          stderr: "pipe",
        }),
      );
      const js = async (code: string) => {
        const result = await client.callTool({
          name: "js",
          arguments: { code, timeout_ms: 30000 },
        });
        const text = (result.content as { type: string; text?: string }[])
          .filter((item) => item.type === "text")
          .map((item) => item.text)
          .join("\n");
        return { isError: Boolean(result.isError), text };
      };
      const listed = await js(
        "nodeRepl.write('E2E:' + JSON.stringify(await cua.listBrowsers({emit:false})))",
      );
      assert.ok(!listed.isError, listed.text);
      assert.ok(
        !listed.text.includes(isolatedId),
        "other task cannot list the isolated browser",
      );
      assert.ok(listed.text.includes(browserId));
      // The same features through MCP, the evaluator and the service process.
      const flow = await js(
        `var t = await cua.getTab({url: ${JSON.stringify(`${base}/shop`)}}, {browser: ${JSON.stringify(browserId)}}); var s = await t.snapshot({emit:false, diff:false}); var f = await t.find("blue ceramic mug add to cart", {emit:false}); await t.click(f.matches[0].ref); nodeRepl.write('E2E:' + JSON.stringify({lines: s.split('\\n').length, top: f.matches[0]}))`,
      );
      assert.ok(!flow.isError, flow.text);
      assert.match(flow.text, /"name":"Add to cart"/);
      const nested = await js(
        `var p = await cua.getTab({url: ${JSON.stringify(`${base}/perf`)}}, {browser: ${JSON.stringify(browserId)}}); await p.dev.network.start(); await p.reload(); await new Promise((r) => setTimeout(r, 1200)); var n = await p.dev.network.stop(); nodeRepl.write('E2E:' + JSON.stringify({requests: n.requests, failed: n.failedCount, recording: await p.recording.status()}))`,
      );
      assert.ok(!nested.isError, nested.text);
      assert.match(nested.text, /"recording":\{"state":"idle"\}/);
      assert.ok(
        Number(/"requests":(\d+)/.exec(nested.text)?.[1]) >= 4,
        nested.text,
      );
      const refused = await js(
        `var b = await cua.getTab({url: ${JSON.stringify(`${base}/bank`)}}, {browser: ${JSON.stringify(browserId)}}); await b.click([20, 20])`,
      );
      assert.equal(refused.isError, true);
      assert.match(refused.text, /site_blocked_by_user/);
      await client.callTool({ name: "turn_ended", arguments: {} });
    },
  );
  await check(
    "isolated profile: turn end closes it and deletes the profile",
    async () => {
      await endBrowserTask();
      for (let i = 0; i < 50 && alive(isolatedPid); i++) await sleep(100);
      assert.equal(alive(isolatedPid), false, "Chrome exited");
      assert.equal(existsSync(isolatedProfile), false, "profile deleted");
      for (let i = 0; i < 30 && (await registryEntry(isolatedId)); i++)
        await sleep(100);
      assert.equal(
        await registryEntry(isolatedId),
        undefined,
        "registry entry gone",
      );
      const next = await getIsolated();
      const nextEntry = await registryEntry(next.browserId);
      assert.ok(
        nextEntry?.isolated && nextEntry.isolated.profile !== isolatedProfile,
        "a new profile after turn end",
      );
      assert.equal(await next.close(), true);
      assert.equal(existsSync(nextEntry.isolated.profile), false);
    },
  );
  await check(
    "isolated profile: a crashed owner's browser is swept",
    async () => {
      isolatedChild = spawn(
        process.execPath,
        [fileURLToPath(import.meta.url), "--isolated-child"],
        {
          env: process.env,
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const line = await new Promise<string>((done, reject) => {
        const timer = setTimeout(
          () => reject(new Error("child did not report")),
          40000,
        );
        isolatedChild?.stdout?.on("data", (chunk: Buffer) => {
          const text = chunk.toString();
          if (text.includes('"id"')) {
            clearTimeout(timer);
            done(text);
          }
        });
      });
      const childId = JSON.parse(line.trim().split("\n").at(-1) as string)
        .id as string;
      const entry = await registryEntry(childId);
      assert.ok(entry?.isolated);
      isolatedChild.kill("SIGKILL");
      await sleep(300);
      assert.equal(
        alive(entry.browserPid),
        true,
        "orphaned browser still runs after its owner died",
      );
      assert.equal(
        (await api.listBrowsers({ emit: false })).some(
          (item) => item.id === childId,
        ),
        false,
      );
      await endBrowserTask();
      for (let i = 0; i < 50 && alive(entry.browserPid); i++) await sleep(100);
      assert.equal(alive(entry.browserPid), false, "swept");
      assert.equal(
        existsSync(entry.isolated.profile),
        false,
        "orphaned profile deleted",
      );
    },
  );

  // ---------------------------------------------------------------- Interruptions (last)
  const hostPid = async () => {
    for (const name of await readdir(registry)) {
      const entry = JSON.parse(
        await readFile(resolve(registry, name), "utf8").catch(() => "{}"),
      );
      if (entry.id === browserId && entry.pid) return entry.pid as number;
    }
    return 0;
  };
  const waitReconnect = async () => {
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      if (
        (await api.listBrowsers({ emit: false })).some(
          (item) => item.id === browserId,
        ) &&
        (await hostPid())
      )
        return;
    }
    throw new Error("extension did not reconnect");
  };
  await check(
    "helper restart interrupts a trace and a recording; partial data deleted",
    async () => {
      await perfTab.dev.trace.start();
      await recordTab.recording.start();
      await sleep(800);
      const traceDir = (await readdir(resolve(exportsDir, "traces"))).length;
      process.kill(await hostPid(), "SIGKILL");
      await waitReconnect();
      await rejects(perfTab.dev.trace.stop(), /trace_interrupted/);
      await rejects(recordTab.recording.stop(), /recording_interrupted/);
      assert.equal(
        (await readdir(resolve(exportsDir, "traces"))).length,
        traceDir,
        "no partial trace kept",
      );
      // Chrome's tracing session ended with the old connection: a new trace can start.
      await perfTab.dev.trace.start({ maxDurationMs: 2000 });
      const next = await perfTab.dev.trace.stop();
      assert.ok(next.bytes > 0);
    },
  );
  await check("Pause from the menu interrupts a trace", async () => {
    const helper = resolve(root, "build/MenuControl");
    execFileSync("xcrun", [
      "swiftc",
      "-O",
      "-framework",
      "AppKit",
      resolve(root, "e2e/MenuControl.swift"),
      "-o",
      helper,
    ]);
    const native = new NativeWorker();
    const menuPID = String((await native.request("permissions")).pid);
    const menu = (title: string): { trusted?: boolean; pressed?: boolean } => {
      try {
        return JSON.parse(execFileSync(helper, [title, menuPID]).toString());
      } catch (error) {
        return JSON.parse(
          String((error as { stdout?: Buffer }).stdout ?? "") || "{}",
        );
      }
    };
    try {
      await native.request("browser_activity", { name: "Chrome for Testing" });
      await perfTab.dev.trace.start();
      await sleep(500);
      const paused = menu("Pause computer use");
      if (!paused.trusted) {
        await perfTab.dev.trace.stop();
        return "skipped: the test process lacks Accessibility to press the menu";
      }
      assert.ok(paused.pressed, "Pause pressed");
      await sleep(1500);
      await rejects(
        perfTab.dev.trace.stop(),
        /trace_interrupted: .*operator_paused/,
      );
      assert.ok(menu("Resume computer use").pressed, "Resume pressed");
      await sleep(800);
      await perfTab.dev.trace.start({ maxDurationMs: 1500 });
      assert.ok(
        (await perfTab.dev.trace.stop()).bytes > 0,
        "tracing works after Resume",
      );
    } finally {
      menu("Resume computer use");
      native.close();
    }
  });
} catch (error) {
  results.push({
    name: "suite setup",
    ok: false,
    ms: 0,
    error: error instanceof Error ? error.stack : String(error),
  });
  console.error(error);
} finally {
  isolatedChild?.kill("SIGKILL");
  await mcp?.close().catch(() => {});
  await endBrowserTask().catch(() => {});
  await harness.context.close().catch(() => {});
  await queryWorker("shutdown_if_idle", socket).catch(() => {});
  await removeStoppedSocket(socket, () =>
    queryWorker("permissions", socket),
  ).catch(() => {});
  server.close();
  const failed = results.filter((result) => !result.ok);
  const outcome = failed.length ? "failed" : "passed";
  await writeFile(
    resolve(artifacts, "result.json"),
    JSON.stringify(
      {
        outcome,
        passed: results.filter((result) => result.ok && !result.skipped).length,
        failed: failed.length,
        skipped: results.filter((result) => result.skipped).length,
        results,
        data,
        logs: logs.filter((item) => item.type === "text").slice(-20),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome,
      passed: results.length - failed.length,
      failed: failed.length,
      artifact: artifacts,
    }),
  );
  if (failed.length) process.exitCode = 1;
  // Stray handles (the child, sockets) must not keep the suite alive.
  setTimeout(() => process.exit(process.exitCode ?? 0), 1000).unref();
}
void stat;
