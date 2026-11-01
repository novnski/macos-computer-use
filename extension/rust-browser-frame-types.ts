import type { Reply, Send } from "./rust-browser-types";
export type Frame = {
  id: string;
  loaderId: string;
  url: string;
  name?: string;
  parentId?: string;
};
export type FrameTree = { frame: Frame; childFrames?: FrameTree[] };
export type FrameWorld = {
  frame: string;
  loader: string;
  context: number;
  session?: string;
};
export type FrameOffset = {
  x: number;
  y: number;
  outer?: { x: number; y: number; width: number; height: number };
  layers: {
    x: number;
    y: number;
    child: { x: number; y: number; width: number; height: number };
    geometry: Record<string, unknown>;
  }[];
};
export type RustDocumentRuntime = {
  owner: { tabId: number; client: string; task: string };
  run: (operation: string, extra?: Record<string, unknown>) => Promise<Reply>;
  send: Send;
  world: FrameWorld;
  frame: Frame;
  tree: FrameTree;
  children: FrameTree[];
  offset: () => Promise<FrameOffset>;
  child: (id: string) => Promise<RustDocumentRuntime>;
  main: () => Promise<RustDocumentRuntime>;
};
