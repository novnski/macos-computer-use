export type FixtureState = {
  pid: number;
  active: boolean;
  sheetVisible: boolean;
  windowIds?: number[];
  windowNames?: string[];
};

export type Element = {
  elementId: string;
  role: string;
  title: string;
  secure: boolean;
  modal?: boolean;
};

export type Blocker = {
  kind: string;
  scope: string;
  ownerBundleId: string;
  ownerPid: number;
  ownerName: string;
  windowId: number | null;
  parentWindowId?: number;
  title: string;
  message: string;
  buttons: string[];
  buttonElementIds?: string[];
  blocksTarget: boolean;
  agentMayDismiss: boolean;
  protected: boolean;
  reason: string;
  style?: string;
  hasSecureField?: boolean;
  readable?: boolean;
};

export type Observation = {
  observationId: string;
  elements: Element[];
  blockers?: Blocker[];
  blockerScan?: {
    windowRows: number;
    eligibleRows: number;
    protectedProcesses: number;
    foreignProcesses: number;
    foreignModalBlockers: number;
    timedOutReads: number;
    settingsProcesses?: number;
    settingsSheets?: number;
    settingsFilePanelsSkipped?: number;
    blockers: number;
  };
};

export type BlockerReport = {
  target: { pid: number; bundleId?: string; name: string } | null;
  blockers: Blocker[];
  blocked: boolean;
  checkedAt: string;
  windowNamesReadable: boolean;
  blockerScan?: Observation["blockerScan"];
};
