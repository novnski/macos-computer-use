//! The two Bun scripts of the benchmark regression: the disposable runner and the call into the
//! subject's orchestrator. Program data only; the runner writes them into its disposable root.
/// The disposable runner the orchestrator starts. It records its arguments and writes the receipt
/// the policy file asks for; it never calls a model.
pub(super) const RUNNER: &str = r#"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
const args=process.argv.slice(2), value=(name)=>args[args.indexOf(name)+1];
const policy=JSON.parse(await readFile("policy.json","utf8"));
const family=value("--suite"), maxUsd=Number(value("--max-usd")), out=value("--out");
await appendFile("calls.jsonl",JSON.stringify({family,maxUsd,args})+"\n");
await mkdir(out,{recursive:true});
if (policy.mode!=="missing") await writeFile(out+"/run-result.json", JSON.stringify({
  version:policy.mode==="legacy"?1:2,runtime:"rust",spendComplete:policy.mode!=="unresolved",maxUsd,episodes:1,spentUsd:policy.mode==="invalid" ? "unknown" : policy.cost,
  infrastructureFailures:policy.mode==="infrastructure" ? 1 : 0,
  stopped:policy.mode==="stopped" ? "run cost cap" : undefined,
}));
"#;
/// Calls the subject's orchestrator as the old suite did: its own plan, a step that runs each
/// command from the disposable root and requires it to succeed, and the error it throws.
pub(super) const BATCH: &str = r#"
const env = process.env;
const { benchmarkPlan, runBenchmarkBatch } = await import(`${env.W03_PROJECT}/scripts/workflow-benchmark.ts`);
let error = null;
try {
  await runBenchmarkBatch(env.W03_ROOT, env.W03_DIRECTORY, benchmarkPlan(JSON.parse(env.W03_SELECTION)), async (_name, args) => {
    const child = Bun.spawn(args, { cwd: env.W03_ROOT, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exit !== 0) throw new Error(`step exited ${exit}: ${out}${err}`);
  });
} catch (caught) {
  error = String(caught);
}
process.stdout.write(JSON.stringify({ error }));
"#;
