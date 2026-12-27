export type TrackType = "goal" | "github" | "backlog" | "health";

export type WorkItemState =
  | "queued"
  | "leased"
  | "running"
  | "verifying"
  | "completed"
  | "blocked"
  | "failed"
  | "cancelled";

export type ExecutionBackend = "hc" | "hide" | "local";

export type GapCategory =
  | "bridge"
  | "hide"
  | "hc"
  | "hooks"
  | "workflow"
  | "observability";

export type GapSeverity = "high" | "medium" | "low";

export type GapStatus = "open" | "mitigated" | "verified" | "deferred_to_v2";

/** Environment differences a repo's verification needs. The test command itself never changes here. */
export interface TestEnv {
  nodeMajor?: number;
  unsetEnv?: string[];
}

export interface RepoConfig {
  repo: string;
  localPath: string;
  testCommand: string;
  defaultBranch: string;
  testTimeoutSeconds?: number;
  testEnv?: TestEnv;
}

export interface HealthTargetConfig {
  id: string;
  kind: "systemd_unit" | "hc_core" | "ovis_pane" | "http_endpoint";
  unit?: string;
  paneId?: string;
  expectedCmd?: string;
  cwd?: string;
  owner: "autoloop-owned" | "shared-runtime" | "legacy-bot" | "product-service";
  autoRestart: boolean;
  httpUrl?: string;
  acceptedHttpStatuses?: number[];
  unixSocket?: string;
  disableSentinel?: string;
}

export interface OvisBotPaneConfig {
  id: string;
  paneId: string;
  expectedCmd: string;
  cwd: string;
}

export interface AutoloopConfig {
  schemaVersion: number;
  workspaceRoot: string;
  stateDir: string;
  dbPath: string;
  tmpDir: string;
  tickIntervalSeconds: number;
  leaseSeconds: number;
  maxConcurrentExecutions: number;
  server?: {
    enabled?: boolean;
    host?: string;
    port?: number;
  };
  agentBackend: {
    primary: ExecutionBackend;
    hidePreferredWhenConnected: boolean;
    hcBin: string;
    hcSocketPath: string;
    workerCommandTemplate: string;
    reviewerCommandTemplate: string;
    triageCommandTemplate: string;
    defaultWaitTimeoutSeconds: number;
    dryDispatch: boolean;
  };
  hide: {
    bin: string;
    homeDir: string;
    toolHomeDir?: string;
    stateDir: string;
    accessToolName: string;
    baseUrl: string;
    proxyUrl: string;
    autoRequestAccess: boolean;
  };
  ovis: {
    enabled: boolean;
    herdrBin: string;
    botPanes: OvisBotPaneConfig[];
    allowUnsafeSendWithoutConfirm: boolean;
  };
  hub: {
    enabled: boolean;
    autoEnsure: boolean;
    sessionName: string;
    template: string;
    cwd: string;
    plannerBin: string;
    aiWorkerEnabled: boolean;
    aiStepTimeoutSeconds?: number;
  };
  knowledge: {
    rawDir: string;
    knowledgeDir: string;
    reportsDir: string;
    syncToHideMemory: boolean;
  };
  github: {
    enabled: boolean;
    ghBin: string;
    scanIntervalSeconds: number;
    changeProbeSeconds?: number;
    maxNewTasksPerScan: number;
    autoCreateFixBranch: boolean;
    autoPush: boolean;
    autoMerge: boolean;
    autoExecuteWorkers: boolean;
    hideMissionForPrFix?: boolean;
    hideConductorKind?: "codex" | "claude";
    maxAutoFixRoundsPerPr?: number;
    autoImplementIssues?: boolean;
    promoteSafeDrafts?: boolean;
    failedRetryCooldownHours?: number;
    repos: RepoConfig[];
  };
  backlog: {
    enabled: boolean;
    folder: {
      inboxDir: string;
      inProgressDir: string;
      doneDir: string;
      blockedDir: string;
    };
    externalBacklogSnapshots: Array<{ name: string; path: string }>;
    slack: {
      enabled: boolean;
      readOnly: boolean;
      postReplies: boolean;
      tokenFile: string;
      channels: string[];
      tagPrefixes: string[];
      localQueues: {
        dinobotIngressDb: string;
        doriOperationsDb: string;
        omoInboxDb: string;
        staleThresholdSeconds: number;
      };
    };
  };
  health: {
    enabled: boolean;
    checkIntervalSeconds: number;
    consecutiveFailuresBeforeRecover: number;
    restartBudgetWindowSeconds: number;
    maxRestartsInWindow: number;
    cooldownSeconds: number;
    disableGlobalSentinel: string;
    targets: HealthTargetConfig[];
  };
}

export interface WorkItem {
  id: string;
  dedupeKey: string;
  track: TrackType;
  kind: string;
  source: string;
  repo: string | null;
  targetRef: string | null;
  headSha: string | null;
  title: string;
  description: string;
  payload: Record<string, unknown>;
  priority: number;
  state: WorkItemState;
  executionBackend: ExecutionBackend | null;
  parentItemId: string | null;
  dependsOn: string[];
  stepIndex: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  resultSummary: string | null;
  evidencePath: string | null;
  branchName: string | null;
  prNumber: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface NewWorkItemInput {
  dedupeKey: string;
  track: TrackType;
  kind: string;
  source: string;
  repo?: string | null;
  targetRef?: string | null;
  headSha?: string | null;
  title: string;
  description: string;
  payload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  parentItemId?: string | null;
  dependsOn?: string[];
  stepIndex?: number;
  initialState?: WorkItemState;
}

export interface WorkRun {
  runId: string;
  workItemId: string;
  backend: ExecutionBackend;
  workerName: string;
  terminalId: string | null;
  hideMissionId: string | null;
  hideAgentId: string | null;
  cwd: string;
  worktreePath: string | null;
  status: "running" | "verifying" | "completed" | "failed" | "blocked";
  exitCode: number | null;
  receiptPath: string | null;
  startedAt: number;
  endedAt: number | null;
  outputExcerpt: string | null;
  errorMessage: string | null;
}

export interface HealthTargetState {
  targetId: string;
  lastStatus: "healthy" | "degraded" | "down" | "suppressed";
  consecutiveFailures: number;
  lastCheckedAt: number;
  lastDetail: string;
  restartTimestamps: number[];
  cooldownUntil: number;
  lastRecoveryAction: string | null;
}

export interface ImprovementGap {
  id: string;
  gapKey: string;
  category: GapCategory;
  severity: GapSeverity;
  title: string;
  symptom: string;
  rootCause: string;
  option1Workaround: string;
  option2Requirement: string;
  status: GapStatus;
  occurrences: number;
  firstSeenAt: number;
  lastSeenAt: number;
  evidence: Record<string, unknown>;
}

export interface HideBridgeSnapshot {
  running: boolean;
  pid: number | null;
  port: number | null;
  idleRemainingSec: number | null;
  accessState: "connected_act" | "connected_view" | "pending" | "not_connected" | "error";
  accessReason: string | null;
  liveAgentCount: number;
  openMissionCount: number;
  registeredCheckoutCount: number;
}

export interface KnowledgeNote {
  id: string;
  topicKey: string;
  title: string;
  repo: string | null;
  summary: string;
  contentMd: string;
  sourceItemIds: string[];
  rawPaths: string[];
  hits: number;
  createdAt: number;
  updatedAt: number;
}

export interface TickSummary {
  startedAt: number;
  finishedAt: number;
  hide: HideBridgeSnapshot;
  hcReachable: boolean;
  hubRunning?: boolean;
  hubAddress?: string | null;
  healthProbed: number;
  healthUnhealthy: number;
  healthRecoveries: number;
  githubEnqueued: number;
  backlogEnqueued: number;
  dispatched: number;
  reconciled: number;
  completed: number;
  failed: number;
  blocked: number;
}
