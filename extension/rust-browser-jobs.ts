import { legacyReadAllowed, Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply } from "./rust-browser-types";

type Job = {
  id: string;
  client: string;
  task: string;
  params: Record<string, unknown>;
  result?: Reply;
  timer: ReturnType<typeof setTimeout>;
};
const jobs = new Map<string, Job>();
const deferred = new Set([
  "locator",
  "input",
  "click",
  "fill",
  "type",
  "select",
  "check",
  "uncheck",
  "scroll",
  "keypress",
  "goto",
  "back",
  "forward",
  "reload",
  "new_tab",
]);
export function canDeferBrowserOperation(operation: string) {
  return deferred.has(operation);
}
export function disposeBrowserJobs(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [id, job] of jobs)
    if (
      (filter.client === undefined || job.client === filter.client) &&
      (filter.task === undefined || job.task === filter.task) &&
      (filter.tabId === undefined || job.params.tabId === filter.tabId)
    ) {
      // Dropping metadata never detaches the tracked operation or permits a queued input to replay.
      clearTimeout(job.timer);
      jobs.delete(id);
    }
}
export function startBrowserJob(
  params: Record<string, unknown>,
  context: BrowserContext,
  perform: (
    params: Record<string, unknown>,
    context: BrowserContext,
  ) => Promise<Reply>,
): Reply {
  if (!context.track) throw new Refusal("extension_update_required");
  if (
    jobs.size >= 128 ||
    [...jobs.values()].filter((job) => job.client === context.client).length >=
      16
  )
    throw new Refusal("browser_action_busy");
  context.active();
  const id = crypto.randomUUID(),
    options = params.options as
      | { timeout?: number; timeoutMs?: number }
      | undefined;
  const timeout = options?.timeoutMs ?? options?.timeout ?? 30000,
    until =
      Date.now() +
      (timeout === 0 ? 120000 : Math.min(120000, Math.max(1, Number(timeout))));
  const job: Job = {
    id,
    client: context.client,
    task: context.task,
    params,
    timer: setTimeout(() => jobs.delete(id), 120000),
  };
  jobs.set(id, job);
  const scoped = {
    ...context,
    active: () => {
      context.active();
      if (Date.now() > until) throw new Refusal("browser_action_timeout");
    },
  };
  void context
    .track(() => perform({ ...params, defer: false }, scoped))
    .then(
      (result) => {
        job.result = result;
      },
      () => {
        job.result = {
          ok: false,
          error: { code: "browser_action_failed", delivery: "unknown" },
        };
      },
    );
  return { ok: true, data: { jobId: id } };
}
export async function pollBrowserJob(
  params: Record<string, unknown>,
  context: BrowserContext,
  check: (url: string, legacyRead: boolean) => void,
): Promise<Reply> {
  const id = params.jobId,
    job = typeof id === "string" ? jobs.get(id) : undefined;
  if (!job || job.client !== context.client || job.task !== context.task)
    throw new Refusal("stale_browser_job");
  context.active();
  const read = legacyReadAllowed(String(job.params.operation), job.params),
    tabId = job.params.tabId;
  if (typeof tabId === "number") {
    if (!context.selected.has(tabId)) throw new Refusal("browser_scope_denied");
    const tab = await chrome.tabs.get(tabId);
    check(tab.url ?? "about:blank", read);
    if (tab.pendingUrl) check(tab.pendingUrl, read);
  } else if (typeof job.params.url === "string") check(job.params.url, read);
  if (!job.result) return { ok: true, data: { pending: true } };
  clearTimeout(job.timer);
  jobs.delete(job.id);
  return job.result;
}
