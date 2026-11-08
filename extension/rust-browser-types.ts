export type Send = (
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
export type Reply = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; delivery: string };
};
export type BrowserContext = {
  sessions?: (tabId: number) => string[];
  emit?: (method: string, params: Record<string, unknown>) => void;
  track?: <T>(work: () => Promise<T>) => Promise<T>;
  task: string;
  client: string;
  /** False once a client has disconnected; its state is then being disposed. */
  connected?: (client: string) => boolean;
  selected: Set<number>;
  active: () => void;
  attach: (tab: chrome.tabs.Tab) => Promise<unknown>;
  send: (
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<Record<string, unknown>>;
};
