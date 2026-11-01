// Real VM browser coverage: chooser interception must precede click; hidden inputs may be
// populated without a native dialog; filenames/bytes survive multipart; stale handles fail.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eventually } from "./rust-action-settle-helpers";
import type { BrowserCompatCell } from "./rust-browser-compat-scenarios";

const uploads: { name: string; size: number; sha256: string }[][] = [];
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const browserFileMarkup = `<form id="upload-form" action="/compat-upload" method="post" enctype="multipart/form-data" onsubmit="event.preventDefault();fetch(this.action,{method:'POST',body:new FormData(this)}).then(r=>r.text()).then(v=>document.querySelector('#upload-result').textContent=v)"><label>Files<input id="files" type="file" multiple name="files" hidden></label><button type="button" onclick="document.querySelector('#files').click()">Choose files</button><button type="submit">Upload files</button></form><span id="upload-result"></span>`;
export function browserFileResponse(
  request: Request,
): Promise<Response> | undefined {
  if (new URL(request.url).pathname !== "/compat-upload") return;
  return (async () => {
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
    return new Response("uploaded");
  })();
}
export async function verifyBrowserFileScenarios(
  cell: BrowserCompatCell,
  url: string,
  artifact: string,
) {
  const directory = resolve(artifact, "compat-upload");
  await mkdir(directory, { recursive: true });
  const first = resolve(directory, 'first "quoted" ü.txt'),
    second = resolve(directory, "large binary.bin");
  const firstBytes = new TextEncoder().encode("Upload Unicode: șț 日本語\n"),
    secondBytes = Uint8Array.from(
      { length: 1024 * 1024 + 31 },
      (_, index) => index % 251,
    );
  await writeFile(first, firstBytes);
  await writeFile(second, secondBytes);
  const before = uploads.length;
  await cell(
    `var fileChosen=cpw.waitForEvent('filechooser',{timeout:10000});await cpw.getByRole('button',{name:'Choose files',exact:true}).click();var chooser=await fileChosen;if(!chooser.isMultiple())throw new Error('chooser mode');await chooser.setFiles(${JSON.stringify([first, second])});await cpw.getByRole('button',{name:'Upload files',exact:true}).click();await cpw.getByText('uploaded',{exact:true}).waitFor();`,
  );
  await eventually(
    async () => uploads.length,
    (value) => value === before + 1,
    "multipart upload received",
  );
  assert.deepEqual(uploads[before], [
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
  ]);
  await cell(
    `await cpw.getByLabel('Files',{exact:true}).setInputFiles([]);if(await cpw.getByLabel('Files',{exact:true}).evaluate(e=>e.files.length)!==0)throw new Error('clear files');await cpw.getByLabel('Files',{exact:true}).setInputFiles({name:'memory.txt',mimeType:'text/plain',buffer:new TextEncoder().encode('memory payload')});if(await cpw.getByLabel('Files',{exact:true}).evaluate(e=>e.files[0].name)!=='memory.txt')throw new Error('memory payload');`,
  );
  await cell(
    `await cpw.goto(${JSON.stringify(url)});await chooser.setFiles(${JSON.stringify(first)})`,
    /stale_file_chooser|frame_not_found/,
  );
  await writeFile(
    resolve(directory, "evidence.json"),
    JSON.stringify(
      {
        files: uploads[before],
        verified: [
          "intercepted chooser",
          "multipart bytes",
          "Unicode filenames",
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
