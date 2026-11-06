export type Point = { x: number; y: number };

export type UserState = {
  pid: number;
  active: boolean;
  keyWindow: string;
  keyWindowId: number;
  primaryWindowId: number;
  secondaryWindowId: number;
  secondaryFullScreen: boolean;
  hardwarePointer: Point;
};

export type PointerEvent = {
  kind: string;
  type?: string;
  sourcePid?: number;
  active?: boolean;
  hardwarePointer?: Point;
};

export type TargetState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  clearGeneration: number;
  hardwarePointer: Point;
};

export type Observation = {
  observationId: string;
  elements: {
    id: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
  windows?: { windowId?: number; bounds?: unknown; onScreen?: boolean }[];
  intervention?: {
    requiresRequery: boolean;
    quietRemainingMs: number;
    lastSource: string;
  };
};

export type PointerResult = {
  pointerRoute?: {
    route: string;
    hardwarePointerMoved: boolean;
    syntheticFocus: boolean;
    previousPointer?: Point;
    pointerRestored?: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    restored: boolean;
    previousWindowCaptured: boolean;
    previousKeyWindowId?: number;
    keyWindowRestored?: boolean;
  };
};

export type OperatorStatus = {
  paused: boolean;
  foregroundPolicy?: { mode?: string };
  focusGuard?: { targets: { pid: number; inFlight: number }[] };
};
