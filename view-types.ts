export type ProjectBinding = { hostName: string; path: string } & (
  { locality: 'local'; hostId: 'local' } | { locality: 'remote'; hostId: string }
);
export type ConversationWorkspace = ProjectBinding & { projectId: string | null; worktree?: { base: string; source: string; conversationId?: string } };
export type CommandTarget = { providerId: string; hash?: string; revision?: string; contextId?: string };
export type WorkspaceReview = { head: string; changes: string; patch: string; truncated: boolean; binding: string };
export type WorkspaceFiles = { entries: { name: string; kind: 'file' | 'directory'; ignored?: boolean }[]; truncated: boolean };
export type Project = { id: string; name: string; binding: ProjectBinding; pinned?: boolean; archived?: boolean; allowDelegation?: boolean;
  defaults?: { providerId?: string; model?: string; thinking?: string | null; tools?: string[] }; createdAt: string; updatedAt: string };
export type ProviderEnvironment = { projectModels?: boolean; locality: 'local' | 'remote'; hostId: string; hostName: string; driver: string; driverLabel: string;
  platform: string; homeDir: string | null; defaultCwd: string; directoryPolicy: { mode: 'unrestricted' | 'restricted'; allowedRoots: string[] } };
export type DirectoryListing = { currentPath: string; parentPath: string | null; roots: { label: string; path: string }[];
  entries: { name: string; path: string; isGitRepo?: boolean }[]; truncated: boolean };
export type ToolTarget = string | { moduleId: string; tool: string };
export type ProviderList = { items: {
  id: string; name: string; moduleId: string; hash?: string; revision?: string; configuration?: { tool: string };
  inspections?: { query: string; scope: "provider" | "run"; version: number }[];
  available: boolean; capabilities: { conversation: boolean; images?: boolean; liveTranscript?: boolean; incrementalOutput?: boolean; restrictedDelegation?: boolean; remote?: boolean };
}[] };
export type ProviderConfig = {
  models: { value: string; label: string; effort: { options: string[]; default: string | null } | null }[];
  modelsPending?: boolean; defaultModel: string | null; warning: string; view?: unknown;
  environment?: ProviderEnvironment; offline?: boolean; offlineReason?: string;
};
export type Tool = {
  target: ToolTarget; module: string; name: string; label?: string; description: string;
  available?: boolean; reason?: string; policy?: "allow" | "ask";
  inputSchema?: { properties?: Record<string, unknown> };
};
export type Catalog = {
  notifications?: boolean;
  providers: ProviderList['items']; configs: Record<string, ProviderConfig>; tools: Tool[]; projects?: Project[];
};
export type Attachment = { id: string; name: string };
export type ProviderUsage = {
  scope: 'run' | 'session'; input: number; output: number; cacheRead: number; cacheWrite: number;
  total: number; cost: number; contextTokens: number | null; contextWindow: number | null;
};
export type SubagentStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type SubagentStepSummary = {
  kind: 'text' | 'tool' | 'result'; at?: string; tool?: string; callId?: string;
  argsSummary?: string; text?: string; error?: boolean;
};
export type SubagentProjection = {
  version: 1; id: string; batchId?: string; title: string; prompt?: string; status: SubagentStatus;
  runtimeLabel: string; providerId?: string; model?: string; depth: number; startedAt?: string; endedAt?: string;
  stepCount?: number; summary?: string; error?: string; steps?: SubagentStepSummary[];
} & ({ execution: 'provider' } | {
  execution: 'chrona'; runId?: string; conversationId?: string; pendingApproval?: { id: string; tool: string; summary?: string };
});

export type TranscriptUser = { kind: 'user'; inputDigest: string; inputId?: string; at?: string };
export type TranscriptItem = { id?: string } & (
  | { kind: 'text'; text: string; messageId?: string; partial?: boolean; thinking?: true }
  | TranscriptUser
  | { kind: 'tool'; at?: string; tool?: string; args?: string; partial?: boolean; argumentChars?: number; toolPhase?: 'generating' | 'ready' | 'executing' | 'interrupted'; output?: string; callId?: string; messageId?: string; subagent?: SubagentProjection }
  | { kind: 'result'; text?: string; tool?: string; error?: boolean; callId?: string; batchDetails?: unknown; subagent?: SubagentProjection }
);
// The response describes the entire selected interval, including positions omitted
// from the wire because their display version matches the caller's cache.
export function materializeWindow(previous: Conversation | undefined, incoming: Conversation) {
  const page = incoming.window;
  if (!page) return incoming;
  const changed = new Map(incoming.messages.map(message => [message.seq, message]));
  const messages: ChatMessage[] = [];
  for (const [index, version] of page.versions.entries()) {
    const seq = page.first + index;
    const prior = previous?.window;
    const offset = prior && seq - prior.first;
    const row = changed.get(seq) ?? (prior && offset !== undefined && previous?.id === incoming.id && prior.versions[offset] === version
      ? previous.messages[offset] : undefined);
    if (row?.seq !== seq) return undefined;
    messages.push(row);
  }
  return { ...incoming, messages };
}
export type MessageWindow = { first: number; total: number; versions: string[] };
export type ChatMessage = { seq?: number; abbreviated?: boolean; id: string; role: string; text: string; at?: string; attachments?: Attachment[]; run?: Run; runId?: string; channelNotice?: boolean };
export function confirmedCancellation(run: Run) {
  return run.stopConfirmed && (run.observedStatus === 'cancelled' || run.observedStatus === 'stopped');
}
export type Compaction = {
  id: string; sequence?: number; state: 'running' | 'retrying' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  reason?: 'threshold' | 'manual' | 'overflow'; attempt?: number; durationMs?: number; willRetry?: boolean;
  tokensBefore?: number; estimatedTokensAfter?: number; inputTokens?: number; outputTokens?: number;
  summary?: string; truncated?: boolean; error?: string;
};
export type Run = {
  compactions?: Compaction[];
  status?: string;
  providerId?: string; hash?: string; revision?: string;
  settings?: { model?: string; thinking?: string };
  contextId?: string; key?: string; runId?: string; ended?: boolean; stopRequested?: boolean; stopConfirmed?: boolean;
  liveReply?: string | null;
  outputSequence?: number;
  observedStatus?: string; executionError?: string | null; error?: string; gaps?: { reason?: string; message: string }[];
  transcript?: TranscriptItem[];
  events?: { kind: string; sequence?: number; payload?: { value?: ProviderUsage; text?: string } }[];
  interactions?: { id: string; status: string; source?: 'tool-confirmation'; expiresAt?: string; question: {
    title: string; message: string; method: string; options: string[]; prefill?: string;
  } }[];
};
export type Operation = {
  stage?: string; notAccepted?: boolean;
  key: string; kind: string; input?: Record<string, unknown>;
  status: string; recoveryNotice?: string; error?: string; snapshot?: { attachments?: Attachment[] };
};
export type DeliveryMember = { moduleId: string; hash: string; status: string; name?: string; activation?: string };
export type Receipt = {
  requestKey: string; approvalId?: string | null; state: string;
  members: DeliveryMember[];
};
export type Delivery = {
  receiptId: string; state: string; receipt?: Receipt; requestKey?: string;
  approvalId?: string | null; error?: string; original?: { members?: DeliveryMember[] };
  members?: (DeliveryMember & { implementationCheck: string; health: ModuleDirectory['items'][number]['health'] | null;
    pageIdentity: string; browserAcceptance: string })[];
};
export type TurnQueue = { version: number; paused: boolean; binding: string; error?: string;
  items: { id: string; text: string; runId: string }[] };
export type Conversation = {
  queue?: TurnQueue;
  id: string; title: string; pinned: boolean; archived: boolean; notifyCompletion?: boolean; draft: string; revision: number;
  origin?: { moduleId: string; name: string };
  delegation?: { parentConversationId: string };
  workspace?: ConversationWorkspace | null;
  autoTools?: boolean; updatedAt?: string; attachments: Attachment[]; active: Run | null; operations: Operation[];
  settings: { providerId: string; model: string; thinking: string; tools: ToolTarget[]; confirmTools?: Record<string, string[] | false>; confirmationTimeoutSeconds?: number };
  usageSummary?: { cost?: number; complete: boolean; context?: { used: number; window: number } };
  generation?: number;
  reset?: boolean;
  changedSeqs?: number[];
  window?: MessageWindow;
  messages: ChatMessage[];
  latestCompletedReply?: { id: string; at: string | null } | null;
  unread?: boolean;
  context?: { providerId: string; contextId?: string; compactedThrough?: number } | null;
  deliveries: Delivery[]; mindContextStatus?: string;
  mindUpdates?: { status: string; goal: string; waitReason?: string; nextStep?: string }[];
};
export type ConversationRunState = 'running' | 'waiting' | 'error';
export type ConversationSummary = Pick<Conversation, 'id' | 'title' | 'pinned' | 'archived' | 'origin' | 'workspace' | 'updatedAt' | 'notifyCompletion'> & {
  providerId?: string; messageCount?: number; runState?: ConversationRunState; unread?: boolean; queuePaused?: boolean; needsCheck?: boolean;
};
export function needsAttention(row: ConversationSummary) {
  return row.runState === 'waiting' || !!row.needsCheck || !!row.queuePaused;
}
export type ObservationScope = {
  revision: number; enabled: boolean; conversation?: { id: string; excluded: boolean; private: boolean };
};
export type ModuleDirectory = { items: {
  id: string; name: string; activeHash: string | null;
  health?: { activation?: { hash: string; status: string } };
}[] };
