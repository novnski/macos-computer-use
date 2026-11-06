// Real VM browser coverage: chooser interception must precede click; hidden inputs may be
// populated without a native dialog; filenames/bytes survive multipart; stale handles fail.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Locator, Page } from "playwright-core";
import { eventually } from "./rust-action-settle-helpers";
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";

const uploads: { name: string; size: number; sha256: string }[][] = [];
const uploadWireNames: string[][] = [];
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const browserFileMarkup = `<form id="upload-form" action="/compat-upload" method="post" enctype="multipart/form-data" onsubmit="event.preventDefault();fetch(this.action,{method:'POST',body:new FormData(this)}).then(r=>r.text()).then(v=>document.querySelector('#upload-result').textContent=v)"><label>Files<input id="files" type="file" multiple name="files" hidden></label><button type="button" onclick="document.querySelector('#files').click()">Choose files</button><button type="submit">Upload files</button></form><span id="upload-result"></span>`;
export function browserFileResponse(
  request: Request,
): Promise<Response> | undefined {
  const path = new URL(request.url).pathname;
  if (path === "/compat-file-frame")
    return Promise.resolve(
      new Response(
        `<!doctype html><title>File child</title>${browserFileMarkup}`,
        { headers: { "content-type": "text/html" } },
      ),
    );
  if (path !== "/compat-upload") return;
  return (async () => {
    // Capture multipart headers before Bun's form parser interprets them. The fixture
    // uses known file bytes, so these Content-Disposition lines identify the parts.
    const body = new TextDecoder().decode(await request.clone().arrayBuffer());
    const wireNames = Array.from(
      body.matchAll(
        /(?:^|\r\n)content-disposition:[ \t]*form-data;[ \t]*name="files";[ \t]*filename="([^"\r\n]*)"\r\n/gi,
      ),
      (match) => match[1],
    );
    const form = await request.formData(),
      rows = [];
    for (const entry of form.getAll("files"))
      if (typeof entry !== "string") {
        const bytes = new Uint8Array(await entry.arrayBuffer());
        rows.push({
          name: entry.name,
          size: bytes.length,
          sha256: digest(bytes),
        });
      }
    uploads.push(rows);
    uploadWireNames.push(wireNames);
    return new Response("uploaded");
  })();
}
export async function verifyBrowserFileScenarios(
  cell: BrowserCompatCell,
  url: string,
  artifact: string,
  compatPage: Page,
  foreignPage: Page,
) {
  const directory = resolve(artifact, "compat-upload");
  await mkdir(directory, { recursive: true });
  const first = resolve(directory, 'first "quoted" ü.txt'),
    second = resolve(directory, "first %22quoted%22 ü.txt");
  const firstBytes = new TextEncoder().encode("Upload Unicode: șț 日本語\n"),
    secondBytes = Uint8Array.from(
      { length: 1024 * 1024 + 31 },
      (_, index) => index % 251,
    );
  await writeFile(first, firstBytes);
  await writeFile(second, secondBytes);
  const actualFiles = (locator: Locator) =>
    locator.evaluate(async (element) =>
      Promise.all(
        Array.from((element as HTMLInputElement).files ?? [], async (file) => ({
          name: file.name,
          size: file.size,
          sha256: Array.from(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
            ),
            (byte) => byte.toString(16).padStart(2, "0"),
          ).join(""),
        })),
      ),
    );
  const expected = [
    {
      name: first.split("/").at(-1),
      size: firstBytes.length,
      sha256: digest(firstBytes),
    },
    {
      name: second.split("/").at(-1),
      size: secondBytes.length,
      sha256: digest(secondBytes),
    },
  ];
  await foreignPage.evaluate(() => {
    const input = document.createElement("input");
    input.id = "foreign-file-sentinel";
    input.type = "file";
    input.hidden = true;
    document.body.append(input);
  });
  const foreignInput = foreignPage.locator("#foreign-file-sentinel");
  const rootInput = compatPage.locator("#files");
  const before = uploads.length;
  await cell(
    `var fileChosen=cpw.waitForEvent('filechooser',{timeout:10000});await cpw.getByRole('button',{name:'Choose files',exact:true}).click();var chooser=await fileChosen;if(!chooser.isMultiple()||chooser.page()!==cpw)throw new Error('root chooser identity');var rootChooserElement=chooser.element();if(!rootChooserElement||rootChooserElement.asElement()!==rootChooserElement)throw new Error('root chooser element');await chooser.setFiles(${JSON.stringify([first, second])});`,
  );
  const selectedFiles = await actualFiles(rootInput);
  assert.deepEqual(
    selectedFiles,
    expected,
    "root chooser selected actual bytes",
  );
  assert.deepEqual(
    await actualFiles(foreignInput),
    [],
    "other tab was not modified",
  );
  await cell(
    `await cpw.getByRole('button',{name:'Upload files',exact:true}).click();await cpw.getByText('uploaded',{exact:true}).waitFor();`,
  );
  await eventually(
    async () => uploads.length,
    (value) => value === before + 1,
    "multipart upload received",
  );
  // A literal %22 and an escaped quote are indistinguishable in multipart headers.
  // Their original names were checked above in input.files, and their distinct sizes
  // and hashes below prove that both server-side parts retained the right contents.
  const wireName = "first %22quoted%22 ü.txt";
  assert.deepEqual(uploadWireNames[before], [wireName, wireName]);
  assert.deepEqual(uploads[before], [
    { name: wireName, size: firstBytes.length, sha256: digest(firstBytes) },
    { name: wireName, size: secondBytes.length, sha256: digest(secondBytes) },
  ]);

  await compatPage.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.title = "File child";
    frame.src = "/compat-file-frame";
    document.body.prepend(frame);
  });
  const childFrame = compatPage.frameLocator('iframe[title="File child"]');
  const childInput = childFrame.locator("#files");
  await childFrame.getByRole("button", { name: "Choose files" }).waitFor();
  await cell(
    `var childChosen=cpw.waitForEvent('filechooser',{timeout:10000});await cpw.frameLocator('iframe[title="File child"]').getByRole('button',{name:'Choose files',exact:true}).click();var childChooser=await childChosen;if(childChooser.page()!==cpw||!childChooser.isMultiple())throw new Error('child chooser identity');await childChooser.setFiles(${JSON.stringify(first)});`,
  );
  assert.deepEqual(
    await actualFiles(childInput),
    expected.slice(0, 1),
    "child chooser selected actual bytes",
  );
  assert.deepEqual(
    await actualFiles(rootInput),
    expected,
    "child chooser left root input unchanged",
  );
  assert.deepEqual(
    await actualFiles(foreignInput),
    [],
    "child chooser left other tab unchanged",
  );
  await compatPage
    .locator('iframe[title="File child"]')
    .evaluate((node) => node.remove());
  await cell(
    `await childChooser.setFiles(${JSON.stringify(second)})`,
    /frame_not_found/,
  );
  assert.deepEqual(
    await actualFiles(rootInput),
    expected,
    "detached chooser did not affect root input",
  );
  assert.deepEqual(
    await actualFiles(foreignInput),
    [],
    "detached chooser did not affect other tab",
  );
  await cell(
    `await cpw.getByLabel('Files',{exact:true}).setInputFiles([]);var clearedCount=await cpw.getByLabel('Files',{exact:true}).evaluate(e=>e.files.length);if(clearedCount!==0)throw new Error('clear files: count='+clearedCount);`,
  );
  assert.deepEqual(
    await actualFiles(rootInput),
    [],
    "clear emptied the root input",
  );
  assert.deepEqual(
    await actualFiles(foreignInput),
    [],
    "clear left other tab unchanged",
  );
  await cell(
    `await cpw.getByLabel('Files',{exact:true}).setInputFiles({name:'memory.txt',mimeType:'text/plain',buffer:new TextEncoder().encode('memory payload')});if(await cpw.getByLabel('Files',{exact:true}).evaluate(e=>e.files[0].name)!=='memory.txt')throw new Error('memory payload');`,
  );
  await cell(
    `await cpw.goto(${JSON.stringify(url)});await chooser.setFiles(${JSON.stringify(first)})`,
    /stale_file_chooser|frame_not_found/,
  );
  assert.deepEqual(
    await actualFiles(rootInput),
    [],
    "stale root chooser did not affect new document",
  );
  assert.deepEqual(
    await actualFiles(foreignInput),
    [],
    "stale root chooser did not affect other tab",
  );
  await foreignInput.evaluate((node) => node.remove());
  await writeFile(
    resolve(directory, "evidence.json"),
    JSON.stringify(
      {
        files: uploads[before],
        selectedFiles,
        multipartHeaderNames: uploadWireNames[before],
        verified: [
          "intercepted top-level and child choosers",
          "DOM-observed file bytes and other-tab isolation",
          "detached-child chooser refusal",
          "same-URL navigation chooser refusal",
          "multipart header filenames and bytes",
          "distinct quoted and literal-percent DOM filenames",
          "clear",
          "memory payload",
          "stale chooser",
        ],
      },
      null,
      2,
    ),
  );
}
