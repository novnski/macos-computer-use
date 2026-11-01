// Failure inventory was recorded before implementation in rust-javascript-utilities.md.
// Invoked only by the VM-only, real Rust MCP runtime suite; fixtures are deliverable artifacts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";
import type { ToolResult } from "./rust-js-connection.js";
import { resultText } from "./rust-js-connection.js";

export async function verifyJsUtilities(
  artifact: string,
  run: (code: string, timeout_ms?: number) => Promise<ToolResult>,
  ok: (code: string, expected: RegExp) => Promise<void>,
  serverPid: number | undefined,
) {
  const directory = resolve(artifact, "utilities");
  await mkdir(resolve(directory, "node_modules/retained-fixture"), {
    recursive: true,
  });
  await writeFile(resolve(directory, "data.json"), '{"answer":42}');
  await writeFile(
    resolve(directory, "dep.cjs"),
    "exports.number = 7; exports.path = __filename; exports.data = require('./data.json');",
  );
  await writeFile(
    resolve(directory, "main.cjs"),
    "globalThis.moduleLoads = (globalThis.moduleLoads || 0) + 1; module.exports = {dep:require('./dep.cjs'),loads:globalThis.moduleLoads,dirname:__dirname};",
  );
  await writeFile(
    resolve(directory, "node_modules/retained-fixture/package.json"),
    '{"main":"entry.cjs"}',
  );
  await writeFile(
    resolve(directory, "node_modules/retained-fixture/entry.cjs"),
    "module.exports = require('../../dep.cjs').data;",
  );
  await writeFile(
    resolve(directory, "import.mjs"),
    "import { Buffer } from 'node:buffer'; export const answer=42; export default Buffer.from('retained ESM').toString();",
  );
  const path = JSON.stringify(resolve(directory, "bytes.bin"));
  const root = JSON.stringify(directory);
  await ok(
    "[typeof Buffer,typeof require,typeof process,typeof Bun].join(',')",
    /^function,function,object,undefined$/,
  );
  assert.ok(serverPid, "real server PID is available");
  await ok(
    `JSON.stringify({actual:process.pid===${serverPid},node:process.versions.node??null,executable:!['node','bun'].includes(require('path').basename(process.execPath).toLowerCase())})`,
    /^\{"actual":true,"node":null,"executable":true\}$/,
  );
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter((value): value is RegExpMatchArray => !!value);
  const descendants = new Set([serverPid]);
  for (let i = 0; i < rows.length; i++)
    for (const row of rows)
      if (descendants.has(Number(row[2]))) descendants.add(Number(row[1]));
  const runtimeChildren = rows
    .filter(
      (row) => descendants.has(Number(row[1])) && Number(row[1]) !== serverPid,
    )
    .map((row) => ({ pid: Number(row[1]), executable: row[3] }));
  assert.ok(
    runtimeChildren.every(
      (row) => !/(?:^|\/)(?:node|bun)(?:\s|$)/i.test(row.executable),
    ),
    "Rust runtime has no Node/Bun descendant evaluator",
  );
  await ok(
    "JSON.stringify({frozen:Object.isFrozen(nodeRepl)&&Object.isFrozen(nodeRepl.env),cwd:typeof nodeRepl.cwd,home:typeof nodeRepl.homeDir,tmp:typeof nodeRepl.tmpDir,meta:nodeRepl.requestMeta,safe:Object.keys(nodeRepl.env).every(key=>['HOME','LANG','PATH','TMPDIR'].includes(key)),same:nodeRepl.cwd===process.cwd()})",
    /"frozen":true,"cwd":"string","home":"string","tmp":"string","meta":null,"safe":true,"same":true/,
  );
  await ok(
    "Buffer.from('hé😀').toString('hex') + ':' + Buffer.from('aMOp8J+YgA==','base64').toString()",
    /^68c3a9f09f9880:hé😀$/,
  );
  await ok(
    "[Buffer.isBuffer(Buffer.alloc(2)),Buffer.byteLength('😀'),Buffer.concat([Buffer.from([1,2]),Buffer.from([3])]).toString('hex'),Buffer.from('ff00','hex').toString('base64'),Buffer.from('é','latin1').toString('hex'),Buffer.from('AB','utf16le').toString('hex')].join(':')",
    /^true:4:010203:\/wA=:e9:41004200$/,
  );
  await ok(
    "var utilityBytes=Buffer.from([0,1,127,128,255]); var utilitySlice=utilityBytes.subarray(1,4); utilitySlice[0]=5; utilityBytes.toString('hex')+':'+Buffer.isBuffer(utilitySlice)",
    /^00057f80ff:true$/,
  );
  await ok(
    `var fs=require('node:fs'); fs.writeFileSync(${path},utilityBytes); fs.appendFileSync(${path},Buffer.from([42])); fs.readFileSync(${path}).toString('hex')`,
    /^00057f80ff2a$/,
  );
  assert.equal(
    (await readFile(resolve(directory, "bytes.bin"))).toString("hex"),
    "00057f80ff2a",
  );
  await ok(
    `var fsp=require('fs/promises'); await fsp.writeFile(${path},'round trip 😀','utf8'); await fsp.readFile(${path},'utf8')`,
    /^round trip 😀$/,
  );
  await ok(
    `await new Promise((done,fail)=>fs.readFile(${path},'utf8',(err,data)=>err?fail(err):done(data)))`,
    /^round trip 😀$/,
  );
  await ok(
    `var stat=await fsp.stat(${path}); JSON.stringify({file:stat.isFile(),dir:stat.isDirectory(),size:stat.size,exists:fs.existsSync(${path}),names:fs.readdirSync(${root}).includes('bytes.bin')})`,
    /"file":true,"dir":false,"size":15,"exists":true,"names":true/,
  );
  await ok(
    `var path=require('path'); path.basename(path.join(${root},'a','..','bytes.bin'))+':'+path.extname('sample.cjs')+':'+(path.resolve('.')===nodeRepl.cwd)+':'+(require('os').tmpdir()===nodeRepl.tmpDir)`,
    /^bytes.bin:\.cjs:true:true$/,
  );
  await ok(
    `var url=require('url'); var fileUrl=url.pathToFileURL(${path}); url.fileURLToPath(fileUrl)===${path}`,
    /^true$/,
  );
  await ok(
    `var fixture=require(${JSON.stringify(resolve(directory, "main.cjs"))}); var second=require(${JSON.stringify(resolve(directory, "main.cjs"))}); [fixture===second,fixture.loads,fixture.dep.number,fixture.dep.data.answer,fixture.dirname===${root}].join(':')`,
    /^true:1:7:42:true$/,
  );
  await ok(
    `var localRequire=require('module').createRequire(${JSON.stringify(resolve(directory, "main.cjs"))}); localRequire('retained-fixture').answer+':'+localRequire.resolve('./dep.cjs').endsWith('/dep.cjs')`,
    /^42:true$/,
  );
  await ok(
    `var imported=await import(${JSON.stringify(resolve(directory, "import.mjs"))}); imported.default+':'+imported.answer`,
    /^retained ESM:42$/,
  );
  await ok(
    "var importedFs=await import('node:fs/promises'); typeof importedFs.readFile+':'+(await import('node:buffer')).Buffer.from('import').toString()",
    /^function:import$/,
  );
  await ok(
    "require('assert/strict').deepEqual({a:[1,2]},{a:[1,2]}); var EventEmitter=require('events'); var emitter=new EventEmitter(); var eventValue; emitter.once('value',value=>eventValue=value); emitter.emit('value',42); await require('timers/promises').setTimeout(5); eventValue",
    /^42$/,
  );
  await ok(
    "nodeRepl.write('old named output','one'); nodeRepl.write('replacement output','one'); nodeRepl.write('final output')",
    /^replacement output\nfinal output$/,
  );
  await ok("console.log('explicit-only'); 42", /^explicit-only$/);
  const invalidId = await run("nodeRepl.write('bad','')");
  assert.equal(invalidId.isError, true);
  assert.match(resultText(invalidId), /nonempty string/);
  const missing = await run(
    `fs.readFileSync(path.join(${root},'missing-private-data'))`,
  );
  assert.equal(missing.isError, true);
  assert.match(resultText(missing), /ENOENT/);
  const forbidden = JSON.stringify(resolve(directory, "forbidden-timer"));
  const failed = await run(
    `setTimeout(()=>fs.writeFileSync(${forbidden},'forbidden'),10); throw new Error('utility-failed-cell')`,
  );
  assert.equal(failed.isError, true);
  await ok(
    `await new Promise(r=>setTimeout(r,30)); fs.existsSync(${forbidden})`,
    /^false$/,
  );
  const failedGuide = await run(
    "await cua.rewriteDocumentation(); throw new Error('guide-failure')",
  );
  assert.equal(failedGuide.isError, true);
  assert.match(resultText(failedGuide), /withheld/);
  assert.doesNotMatch(
    resultText(failedGuide),
    /Computer Use: persistent JavaScript/,
  );
  await ok(
    "nodeRepl.write('plain-after-guide-failure')",
    /^plain-after-guide-failure$/,
  );
  const owedGuide = await run(
    "await cua.getState({emit:false}); nodeRepl.write('owed-guide-entry')",
  );
  assert.notEqual(owedGuide.isError, true, resultText(owedGuide));
  assert.match(resultText(owedGuide), /Computer Use: persistent JavaScript/);
  assert.match(resultText(owedGuide), /owed-guide-entry/);
  // Documentation now shares the final text ceiling; keep the failed-guide/debt oracle above.
  const boundedGuide = await run(
    "await cua.rewriteDocumentation(); nodeRepl.write('g'.repeat(24000))",
  );
  assert.notEqual(boundedGuide.isError, true, resultText(boundedGuide));
  const guideBlocks = boundedGuide.content.flatMap((item) =>
    item.type === "text" ? [item.text] : [],
  );
  const guidePage = guideBlocks.find((value) =>
    value.startsWith("Computer Use full guide"),
  );
  assert.ok(guidePage, "bounded recovery retains a complete guide page");
  assert.match(guidePage, /Computer Use: persistent JavaScript/);
  assert.match(
    guidePage,
    /Continue: await cua\.rewriteDocumentation|End of full guide\./,
  );
  assert.ok(Buffer.byteLength(guidePage) <= 16000, "recovery page bound");
  assert.ok(
    guideBlocks.reduce((sum, value) => sum + Buffer.byteLength(value), 0) <=
      24576,
    "guide, ordinary text and diagnostics share the final MCP text ceiling",
  );
  assert.match(resultText(boundedGuide), /output truncated/);
  const retainedOrdinary = guideBlocks
    .filter((value) => /^g+$/.test(value))
    .join("");
  assert.ok(
    retainedOrdinary.length > 0 && retainedOrdinary.length < 24000,
    "ordinary output remains visible and is explicitly shortened to retain the whole guide",
  );
  await writeFile(
    resolve(directory, "receipt.json"),
    JSON.stringify(
      {
        binaryRoundTrip: "00057f80ff2a",
        utf8RoundTrip: await readFile(resolve(directory, "bytes.bin"), "utf8"),
        namedReplacement: true,
        commonJsCached: true,
        timerAfterFailedCell: false,
        serverPid,
        runtimeChildren,
      },
      null,
      2,
    ),
  );
}

export async function verifyJsUtilityCancellation(
  client: Client,
  artifact: string,
) {
  const receipts: unknown[] = [];
  for (const mode of ["reset", "timeout", "cancel"] as const) {
    const started = resolve(artifact, "utilities", `${mode}-started`);
    const forbidden = resolve(artifact, "utilities", `${mode}-forbidden`);
    const queuedFile = resolve(
      artifact,
      "utilities",
      `${mode}-queued-forbidden`,
    );
    const controller = new AbortController();
    const active = client
      .callTool(
        {
          name: "mcu_rust_js",
          arguments: {
            code: `require('fs').writeFileSync(${JSON.stringify(started)},'started'); await new Promise(r=>setTimeout(r,900)); require('fs').writeFileSync(${JSON.stringify(forbidden)},'forbidden')`,
            timeout_ms: mode === "timeout" ? 350 : 3000,
          },
        },
        { signal: controller.signal },
      )
      .then(
        (result) => ({ result }),
        (error) => ({ error: String(error) }),
      );
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if ((await readFile(started, "utf8").catch(() => "")) === "started")
        break;
      await sleep(10);
    }
    assert.equal(
      await readFile(started, "utf8"),
      "started",
      "real filesystem effect proves the cell started",
    );
    const queued = client.callTool({
      name: "mcu_rust_js",
      arguments: {
        code: `require('fs').writeFileSync(${JSON.stringify(queuedFile)},'forbidden')`,
      },
    });
    await sleep(40);
    if (mode === "reset")
      await client.callTool({ name: "mcu_rust_js_reset", arguments: {} });
    if (mode === "cancel") controller.abort();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    assert.equal(queuedResult.isError, true, resultText(queuedResult));
    await sleep(950);
    await assert.rejects(readFile(forbidden), { code: "ENOENT" });
    await assert.rejects(readFile(queuedFile), { code: "ENOENT" });
    const fresh = await client.callTool({
      name: "mcu_rust_js",
      arguments: { code: "require('fs').existsSync(nodeRepl.tmpDir)" },
    });
    assert.equal(resultText(fresh), "true");
    receipts.push({
      mode,
      activeResult,
      queuedResult,
      lateEffect: false,
      queuedEffect: false,
    });
  }
  await writeFile(
    resolve(artifact, "utilities", "cancellation.json"),
    JSON.stringify(receipts, null, 2),
  );
}
