import type { LocatorPlan, Selector } from "./rust-document-locators";
export type Rule = {
  origin?: "legacy" | "settings";
  host: string;
  port: number | null;
  path: string;
  subdomains: boolean;
  wwwAlias: boolean;
};
export type Input = {
  legacyRead?: boolean;
  reading?: boolean;
  kind?: string;
  headings?: boolean;
  capture?: { fullPage?: boolean; clip?: Rect };
  actionability?: boolean;
  expected?: { role: string; name: string };
  operation: string;
  task: string;
  ref?: string;
  text?: string;
  limit?: number;
  rules: Rule[];
  selector?: Selector;
  plan?: LocatorPlan;
  method?: string;
  args?: unknown[];
  point?: { x: number; y: number };
};
export type Rect = { x: number; y: number; width: number; height: number };
export type Entry = {
  node: Element;
  role: string;
  name: string;
  href?: string;
};
export type Snapshot = {
  id: string;
  at: number;
  url: string;
  inputGeneration: number;
  acknowledged: boolean;
  entries: Map<string, Entry>;
};
export type World = {
  documentId: string;
  nodeRefs: WeakMap<Element, string>;
  nextNode: number;
  snapshots: Map<string, Snapshot>;
  inputGeneration: number;
  lastInput: number;
  expectedInput?: {
    kind: string;
    until: number;
    key?: string;
    text?: string;
    x?: number;
    y?: number;
    deltaX?: number;
    deltaY?: number;
  }[];
};
