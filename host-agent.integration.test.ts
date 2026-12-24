import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { moduleManifestSchema, type AgentProviderRegistration, type ProviderRunInput, type ProviderTranscriptItem } from "../Chrona/packages/contracts/src/steward";
import { agent } from "../Chrona/packages/kernel/src/system/agent";
import { registerAgentProvider } from "../Chrona/packages/kernel/src/agent/agent-provider";
import { admitContextPrimitive } from "../Chrona/packages/kernel/src/agent/agent-context";
import { createRuns, liveRuns } from "../Chrona/packages/kernel/src/execution/runs";
import { selectContextTools } from "../Chrona/packages/kernel/src/agent/agent-context-tools";
import { createTools } from "../Chrona/packages/kernel/src/tools";
import { createScriptSandbox } from "../Chrona/packages/host/src/runtime/script-sandbox";
import { moduleMaterialDigest, readStoredVersionMaterial, snapshotModuleMaterial, storeVersionMaterial } from "../Chrona/packages/kernel/src/modules/module-artifacts";
import { checkoutModule } from "../Chrona/packages/kernel/src/modules/module-files";
import { buildPending } from "../Chrona/packages/kernel/src/modules/module-build";
import { moduleContext } from "../Chrona/packages/kernel/src/modules/module-context";
import { callSync, enqueueCall, kernelOrigin, CallError } from "../Chrona/packages/kernel/src/modules/module-calls";
import { moduleSupervisor } from "../Chrona/packages/kernel/src/modules/module-supervisor";
import { testModuleProcess } from "../Chrona/packages/kernel/src/__testing__/module-test-process";
import { testDb } from "../Chrona/packages/kernel/src/__testing__/test-db";
import type { StewardPorts } from "../Chrona/packages/kernel/src/ports";
import "../Chrona/packages/kernel/src/modules/module-effects";
import { registerSystemModules } from "../Chrona/packages/kernel/src/system/system-modules";
import { registerLocalRuntime, startLocalProvider } from "../Chrona/packages/kernel/src/execution/local-runtime";
import { installTestModuleVersion, selectTestVersion, testReleasePackages } from "../Chrona/packages/kernel/src/__testing__/module-release-test-fixture";
import { bindDirectory, browseDirectories } from "./projects";
import type { ProviderList } from "./view-types";

const release = join(dirname(import.meta.dir), "release");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); }, 30000);
const object = { type: "object", properties: {}, additionalProperties: true };
const string = { type: "string" };
const declaration: AgentProviderRegistration = {
  id: "offline", name: "Offline backend", protocolVersion: 1,
  capabilities: { conversation: true, completion: true, native: true, images: false, interactions: false, resume: true },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", native: "native", complete: "complete", transcript: "transcript", inspect: "inspect" },
  inspections: [{ query: 'environment', scope: 'provider', version: 1 }, { query: 'directories', scope: 'provider', version: 1 }],
};
async function fixture(nativeAuthor = false) {
  registerSystemModules();
  registerLocalRuntime();
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-provider-kernel-"));
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "kernel launch tests" } })).id;
  const requests: { name: string; args: Record<string, unknown> }[] = [];
  let nativeFails = false, stopped = false, confirmStop = true, online = true;
  let remoteHostId: string | undefined;
  let transcript: ProviderTranscriptItem[] = [];
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind !== "tool") return {};
    const { id: name, args } = event.trigger;
    requests.push({ name, args });
    if (name === "health") return { result: { name: "offline", supportsRunModel: true, complete: true, available: online, sandboxed: false, error: online ? null : 'Fixture disconnected' } };
    if (name === 'inspect' && args.query === 'directories') {
      const { path, includeHidden } = (args.args ?? {}) as { path?: string; includeHidden?: boolean };
      const currentPath = await realpath(path ?? dataDir);
      const entries = (await readdir(currentPath, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && (includeHidden || !entry.name.startsWith('.')))
        .map(entry => ({ name: entry.name, path: join(currentPath, entry.name) }));
      return { result: { query: 'directories', version: 1, data: { currentPath, parentPath: dirname(currentPath), entries,
        roots: [{ label: 'Fixture', path: dataDir }], truncated: false } } };
    }
    if (name === 'inspect') return { result: { query: 'environment', version: 1, data: { locality: remoteHostId ? 'remote' : 'local',
      hostId: remoteHostId ?? 'local', hostName: remoteHostId ?? 'Fixture', driver: 'pi', driverLabel: 'Pi', platform: process.platform,
      homeDir: dataDir, defaultCwd: dataDir, directoryPolicy: { mode: 'unrestricted', allowedRoots: [] } } } };
    if (name === "native") {
      if (nativeFails) throw new CallError("unknown", "Backend operation response lost");
      return { result: { response: { operationId: args.operationId, request: args.request, apiKey: "hidden-value" } } };
    }
    if (name === "abort" && confirmStop) stopped = true;
    if (name === "status") return { result: { operationId: args.operationId, outcome: stopped ? { outcome: "finished", sessionId: null, error: null } : null, failure: false } };
    if (name === "transcript") {
      if (!online) throw new CallError('unavailable', 'Fixture disconnected');
      return { result: transcript };
    }
    if (name === "complete") return { result: { text: "bounded completion", inputTokens: 2, outputTokens: 3 } };
    return { result: {} };
  });
  const native = nativeAuthor ? createScriptSandbox({ dataDir }) : undefined;
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(),
    ...(nativeAuthor ? { packages: testReleasePackages(release) } : {}), sandbox: { available: true, isolated: false,
    startModule: input => native && input.identity?.name === "author" ? native.startModule(input) : peer.startModule(input),
  } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true }); });
  const startProperties = Object.fromEntries(["operationId", "runId", "token", "lane", "cwd", "sessionDir", "prompt", "systemPrompt", "resources", "callbacks", "model", "configurationRevision"].map(key => [key, string]));
  Object.assign(startProperties, { sessionId: { type: ["string", "null"] }, deadline: { type: ["string", "null"] }, providerOptions: object, searchTools: { type: "boolean" }, execution: object, executionBudget: object, images: { type: "array", items: object }, extraTools: { type: "array", items: string }, hostPaths: { type: "array", items: string } });
  Object.assign(startProperties, { tools: { type: 'array', items: object } });
  const backend = await db.module.create({ data: { workspaceId, name: "test-backend", status: "active", activeHash: "backend-v1" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: backend.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses: ["agent.register", "runtime-callback.event"], tools: Object.values(declaration.endpoints).map(name => ({ name, description: name, visibility: ["kernel"], ...(name === 'inspect' ? { readOnly: true } : {}), parameters: { type: "object", properties: name === 'inspect' ? { query: string, version: { type: 'number' }, args: object, operationId: string, configurationRevision: string } : name === "health" ? {} : name === "start" ? startProperties : name === "native" ? { operationId: string, request: object } : name === "transcript" ? { sessionDir: string, limit: { type: "number" } } : name === "complete" ? { commandKey: string, prompt: string, system: string, model: string, thinking: string, configurationRevision: string, maxOutputTokens: { type: "number" }, timeoutMs: { type: "number" } } : { operationId: string, message: string } }, output: {} })).concat([{ name: "configure", description: "Provider configuration", visibility: ["owner"], parameters: { type: "object", properties: {} }, output: {} }]) });
  backend.activeHash = await installTestModuleVersion(ports, backend, manifest);
  const backendCaller = { kind: "module" as const, module: backend.name, moduleId: backend.id, hash: backend.activeHash! };
  async function installCaller(name: string, uses: string[] = [], provides?: Record<string, string>) {
    const row = await db.module.create({ data: { workspaceId, name, status: "active", activeHash: "caller-v1" } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, provides, uses: ["agent.run", "agent.native", "agent.read", "agent.stop", "agent.write", ...uses], model: { tier: "any", maxCalls: 2, maxOutputTokens: 20 } });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    return { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! };
  }
  const caller = await installCaller("entry-app");
  async function upgrade(caller: { moduleId: string; hash: string }) {
    await moduleSupervisor(ports).settleModule(caller.moduleId);
    const row = await db.module.findUniqueOrThrow({ where: { id: caller.moduleId } });
    const version = await db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: caller.moduleId, hash: caller.hash } } });
    const manifest = moduleManifestSchema.parse(version.manifest);
    const hash = await installTestModuleVersion(ports, row, { ...manifest, description: "Continuation upgrade fixture" });
    expect(hash).not.toBe(caller.hash);
    return hash;
  }
  async function invoke(name: string, args: Record<string, unknown>, key = name) { return agent.handle({ ports, workspaceId, caller, call: { id: key, key }, run: { eventKey: "execution:offline" } }, name, args); }
  async function run(key: string, extra: Record<string, unknown> = {}) { return await invoke("run", { prompt: "private-prompt", ...extra }, key) as { runId: string; contextId: string }; }
  async function claim(runId: string) {
    const claimed = await createRuns(ports, workspaceId).claimNext("background");
    expect(claimed?.runId).toBe(runId);
    const row = await db.run.findUniqueOrThrow({ where: { id: runId } });
    const input: ProviderRunInput = { runId, token: claimed!.token, lane: row.lane as "background", cwd: row.cwd, sessionDir: join(dataDir, "sessions", row.sessionId!, ".chrona", "sessions"), sessionId: null, prompt: row.prompt, systemPrompt: "system", resources: "configured", deadline: row.deadlineAt };
    return input;
  }
  return { db, dataDir, ports, workspaceId, backendCaller, caller, installCaller, upgrade, invoke, run, claim, requests,
    setOnline(value: boolean) { online = value; }, setRemoteHost(id: string) { remoteHostId = id; },
    setTranscript: (value: ProviderTranscriptItem[]) => { transcript = value; }, failNative: () => { nativeFails = true; }, unconfirmedStop: () => { confirmStop = false; } };
}


import { Store } from "./engine/channels";

test('a Chat local project launch reaches kernel admission with its selected cwd and model', async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const caller = await f.installCaller('chat', ['agent.providers', 'agent.inspect']);
  const origin = { ...kernelOrigin(f.workspaceId), caller };
  const cwd = join(f.dataDir, 'local-project');
  await mkdir(join(cwd, '.hidden'), { recursive: true });
  const call: Store['call'] = async (target, args, options) => (await callSync(f.ports, origin, target, args, options)).output;
  const { items: [provider] } = await call('agent.providers', { id: declaration.id }) as ProviderList;
  expect(provider?.id).toBe(declaration.id);
  const selectedPath = `${cwd}/.`;
  const canonical = await realpath(cwd);
  expect(await browseDirectories(call, provider!, selectedPath, false)).toMatchObject({ currentPath: canonical, entries: [] });
  expect(await browseDirectories(call, provider!, selectedPath, true)).toMatchObject({ currentPath: canonical,
    entries: [{ name: '.hidden', path: join(canonical, '.hidden') }] });
  const store = new Store(join(f.dataDir, 'project-chat'), join(f.dataDir, 'project-content'), call);
  try {
    const binding = await bindDirectory(call, provider!, selectedPath);
    expect(binding).toEqual({ locality: 'local', hostId: 'local', hostName: 'Fixture', path: canonical });
    const project = store.createProject(binding);
    const defaults = { providerId: 'offline', model: 'fixture/model' };
    const conversation = store.create('offline', [], undefined, false, false, undefined, { ...project.binding, projectId: project.id }, defaults);
    store.draft(conversation.id, { draft: 'Local project' }, conversation.revision);
    const sent = await store.operate(conversation.id, 'local-project-run', 'send', {});
    if (!sent.active?.runId) throw new Error(sent.operations.at(-1)?.error ?? 'Project run was not admitted');
    const run = await f.db.run.findUniqueOrThrow({ where: { id: sent.active.runId }, include: { agentProvider: true } });
    expect(run.cwd).toBe(canonical);
    expect(run.agentProvider?.providerOptions).toEqual({ model: 'fixture/model',
      __chronaTurnSource: { conversationId: conversation.id, messageId: 'local-project-run' } });
  } finally { store.db.close(); }
});

test('[SDK-072] upgraded Chat uses the same native context and keeps old Run ownership', async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const chat = await f.installCaller('chat', ['agent.providers', 'agent.inspect']);
  const callAs = (caller: typeof chat): Store['call'] => async (target, args, options) =>
    (await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller }, target, args, options)).output;
  const open = (caller: typeof chat) => {
    const store = new Store(join(f.dataDir, 'upgrade-chat'), join(f.dataDir, 'upgrade-content'), callAs(caller));
    store.version = caller.hash;
    store.moduleId = caller.moduleId;
    return store;
  };
  let store = open(chat);
  try {
    const conversation = store.create('offline', []);
    const first = await store.operate(conversation.id, 'before-upgrade', 'send', { snapshot: { draft: 'Remember the first message', attachmentIds: [], settings: conversation.settings } });
    const firstRun = first.active!.runId!;
    const contextId = first.context!.contextId;
    const runs = createRuns(f.ports, f.workspaceId);
    const initial = (await runs.claimNext('foreground'))!;
    expect(initial.runId).toBe(firstRun);
    f.setTranscript([{ kind: 'text', at: new Date().toISOString(), id: 'first-answer', text: 'First answer' }]);
    await runs.finish(firstRun, { outcome: 'finished', sessionId: 'native-thread', error: null }, { stopEvidence: 'provider_exited' });
    const firstReceipt = await f.db.agentCommand.findFirstOrThrow({ where: { moduleId: chat.moduleId, operation: 'run' } });
    const original = store.get(conversation.id).operations.find(op => op.key === 'before-upgrade')!;
    expect(await callAs(chat)('agent.run', original.args, { key: original.key })).toMatchObject({ runId: firstRun });
    expect((await store.reconcile(conversation.id, false)).active).toBeNull();
    store.db.close();

    const nextChat = { ...chat, hash: await f.upgrade(chat) };
    const nextProvider = { ...f.backendCaller, hash: await f.upgrade(f.backendCaller) };
    await registerAgentProvider(f.ports, f.workspaceId, nextProvider, declaration);
    store = open(nextChat);
    const other = await f.installCaller('other-chat');
    await expect(callAs(other)('agent.run', { contextId, providerId: 'offline', prompt: 'Foreign caller' }, { key: 'foreign' }))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(admitContextPrimitive(f.ports, { workspaceId: f.workspaceId, ownerId: 'different-owner', caller: nextChat }, 'run', {
      contextId, providerId: 'offline', prompt: 'Foreign owner', requestKey: 'foreign-owner', providerRegistration: true,
    })).rejects.toMatchObject({ code: 'not_found' });
    await expect(callAs(nextChat)('agent.read', { runId: firstRun })).rejects.toMatchObject({ code: 'not_found' });
    const saved = store.get(conversation.id);
    store.draft(conversation.id, { draft: 'Use the old conversation' }, saved.revision);
    const second = await store.operate(conversation.id, 'after-upgrade', 'send', {});
    expect(second.context).toMatchObject({ contextId, applicationHash: nextChat.hash });
    expect(second.messages).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Remember the first message' })]));
    const continued = (await runs.claimNext('foreground'))!;
    expect(continued.runId).toBe(second.active!.runId!);
    expect(continued.session?.providerSessionId).toBe('native-thread');
    expect(await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: continued.runId } })).toMatchObject({ hash: nextProvider.hash });
    expect(await f.db.agentRunAdmission.findUniqueOrThrow({ where: { runId: firstRun } })).toMatchObject({ hash: chat.hash });
    expect(await f.db.agentCommand.findUniqueOrThrow({ where: { id: firstReceipt.id } })).toEqual(firstReceipt);
    await expect(callAs(nextChat)('agent.run', original.args, { key: original.key })).rejects.toMatchObject({ code: 'forbidden', message: 'Call belongs to another application version' });
    expect((await store.operate(conversation.id, 'after-upgrade', 'send', {})).active?.runId).toBe(continued.runId);
    expect(await f.db.run.count({ where: { sessionId: contextId } })).toBe(2);
    await expect(callAs(nextChat)('agent.stop', { runId: firstRun }, { key: 'old-stop' })).rejects.toMatchObject({ code: 'not_found' });
    await runs.finish(continued.runId, { outcome: 'failed', sessionId: null, error: 'Lost stop evidence' });
    await expect(callAs(nextChat)('agent.run', { contextId, providerId: 'offline', prompt: 'Too early' }, { key: 'still-running' }))
      .rejects.toMatchObject({ code: 'conflict' });
  } finally { store.db.close(); }
});

test('a remote project keeps its node, draft and exact Run receipts through reconnect and reopen', async () => {
  const f = await fixture();
  const providerId = 'remote-node-a-pi';
  f.setRemoteHost('node-a');
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, id: providerId });
  const caller = await f.installCaller('chat', ['agent.providers', 'agent.inspect']);
  const origin = { ...kernelOrigin(f.workspaceId), caller };
  const calls: string[] = [];
  const call: Store['call'] = async (target, args, options) => {
    calls.push(target);
    return (await callSync(f.ports, origin, target, args, options)).output;
  };
  const { items: [provider] } = await call('agent.providers', { id: providerId }) as ProviderList;
  expect(provider?.id).toBe(providerId);
  const binding = await bindDirectory(call, provider!, f.dataDir);
  const openStore = () => new Store(join(f.dataDir, 'remote-chat'), join(f.dataDir, 'remote-content'), call);
  let store = openStore();
  let liveRunId: string | undefined;
  try {
    const project = store.createProject(binding);
    const workspace = { ...binding, projectId: project.id };
    const initial = store.create(providerId, [], undefined, false, false, undefined, workspace);
    const { id } = initial;
    const draft = 'Run on the selected node';
    store.draft(id, { draft }, initial.revision);

    f.setRemoteHost('node-b');
    const otherProject = store.createProject(await bindDirectory(call, provider!, f.dataDir));
    expect(otherProject.id).not.toBe(project.id);
    expect(otherProject.binding).toMatchObject({ path: binding.path, hostId: 'node-b' });
    const moved = await store.operate(id, 'wrong-node', 'send', {});
    expect(moved).toMatchObject({ workspace, draft, messages: [], active: null,
      operations: [{ key: 'wrong-node', status: 'rejected', notAccepted: true, error: '所选提供方不在此对话绑定的执行节点上' }],
    });
    f.setRemoteHost('node-a');
    f.setOnline(false);
    const offline = await store.operate(id, 'offline-send', 'send', {});
    expect(offline).toMatchObject({ workspace, draft, messages: [], active: null });
    expect(offline.operations.at(-1)).toMatchObject({ key: 'offline-send', status: 'rejected', notAccepted: true, error: '执行节点 node-a 当前不可用' });
    expect(calls.filter(target => target === 'agent.run')).toEqual([]);
    expect(await f.db.run.count()).toBe(0);

    f.setOnline(true);
    const sent = await store.operate(id, 'remote-send', 'send', {});
    expect(sent.active?.runId, JSON.stringify(sent.operations)).toEqual(expect.any(String));
    const runs = createRuns(f.ports, f.workspaceId);
    const run = await runs.claimNext('foreground');
    if (!run) throw new Error('The remote Run was not queued');
    expect(run.id).toBe(sent.active.runId);
    const admitted = await f.db.run.findUniqueOrThrow({ where: { id: run.id }, include: { agentProvider: true } });
    expect(admitted.agentProvider?.providerOptions).toMatchObject({ remoteCwd: binding.path,
      __chronaTurnSource: { conversationId: id, messageId: 'remote-send' } });
    const transcript = [{ id: 'reply-on-node-a', at: '2025-01-01T00:00:00.000Z', kind: 'text' as const, text: 'Recovered remote reply' }];
    f.setTranscript(transcript);
    const running = await store.reconcile(id);
    expect(running.active).toMatchObject({ runId: run.id, runActive: true, transcript });

    f.setOnline(false);
    const interrupted = await store.reconcile(id);
    expect(interrupted.active).toMatchObject({ runId: run.id, runActive: true, transcript, transcriptState: { status: 'pending' } });
    const nextDraft = 'Edited while disconnected';
    store.draft(id, { draft: nextDraft }, interrupted.revision);
    store.close();
    store = openStore();
    expect(store.list()).toMatchObject([{ id, workspace, messageCount: 1 }]);
    expect((await store.reconcile(id)).messages).toEqual(running.messages);
    expect(store.get(id).draft).toBe(nextDraft);

    f.setOnline(true);
    const injected: string[] = [];
    const outcome = { outcome: 'finished' as const, sessionId: 'fixture-session', error: null };
    liveRunId = run.id;
    liveRuns.set(run.id, { done: Promise.resolve(outcome), async abort() {}, async inject(text) { injected.push(text); } });
    const input = { runId: run.id, text: 'Follow up on the same Run' };
    await store.operate(id, 'follow-up', 'message', input);
    await store.operate(id, 'follow-up', 'message', input);
    expect(injected).toEqual([input.text]);

    f.setOnline(false);
    await runs.finish(run.id, outcome, { stopEvidence: 'provider_exited' });
    expect((await store.reconcile(id)).active).toMatchObject({ runId: run.id, ended: true, transcriptState: { status: 'pending' } });
    f.setOnline(true);
    const settled = await store.reconcile(id);
    expect(settled).toMatchObject({ draft: nextDraft, workspace, active: null, messages: [
      { id: 'remote-send', role: 'user', text: draft },
      { id: 'follow-up', role: 'user', text: input.text, runId: run.id },
      { id: run.id, role: 'assistant', run: { runId: run.id, transcript } },
    ] });
    expect(store.requestStatus('remote-send', false)).toMatchObject({ commandState: 'succeeded', replyGenerated: true,
      execution: { runId: run.id, state: 'finished', terminalConfirmed: true } });
    expect(store.requestStatus('follow-up', false)).toMatchObject({ commandState: 'succeeded', requestRecorded: true,
      execution: { runId: run.id, terminalConfirmed: true } });
    store.close();
    store = openStore();
    expect(await store.operate(id, 'follow-up', 'message', input)).toEqual(settled);
    expect(calls.filter(target => target === 'agent.run' || target === 'agent.write')).toEqual(['agent.run', 'agent.write']);
    expect(await f.db.run.count()).toBe(1);
  } finally {
    if (liveRunId) liveRuns.delete(liveRunId);
    store.close();
  }
});

test('[CHAT-060] a Chat delegation is intersected with the actual parent tool bindings by the kernel', async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, {
    ...declaration, capabilities: { ...declaration.capabilities, restrictedDelegation: true },
  });
  const peer = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: 'delegation-peer', status: 'active', activeHash: 'fixture' } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: peer.name, entry: 'index.ts', tests: ['test.ts'], effects: [],
    tools: ['inspect', 'publish'].map(name => ({ name, description: name, visibility: ['owner'], parameters: { type: 'object', properties: {} }, output: object })) });
  await installTestModuleVersion(f.ports, peer, manifest);
  const caller = await f.installCaller('chat', ['agent.providers', 'agent.recover', 'modules.list', 'delegation-peer.*']);
  const origin = { ...kernelOrigin(f.workspaceId), caller };
  const store = new Store(join(f.dataDir, 'delegated-chat'), join(f.dataDir, 'delegated-content'),
    async (target, args, options) => (await callSync(f.ports, origin, target, args, options)).output);
  store.moduleId = caller.moduleId;
  store.version = caller.hash;
  try {
    const parent = store.create(declaration.id, [{ moduleId: peer.id, tool: 'inspect' }]);
    store.draft(parent.id, { draft: 'Delegate restricted work' }, 0);
    const active = await store.operate(parent.id, 'parent-turn', 'send', {});
    const run = await createRuns(f.ports, f.workspaceId).claimNext('foreground');
    expect(run?.id).toBe(active.active?.runId);
    if (!run) throw Error('Missing foreground run');
    const handle = await startLocalProvider(f.ports, f.workspaceId, {
      runId: run.id, token: run.token, lane: 'foreground', cwd: run.cwd, sessionDir: join(f.dataDir, 'delegate-parent-session'),
      sessionId: null, prompt: run.prompt, systemPrompt: '', resources: 'configured', deadline: run.deadlineAt,
    });
    // A stale Chat snapshot suggests a tool that was never bound to this Run. The kernel remains authoritative.
    active.active.settings.tools.push({ moduleId: peer.id, tool: 'publish' });
    store.save(active);
    const child = await store.reserveDelegation(run.id, 'delegation-call', 'delegation-key', {
      prompt: 'Read the result', role: 'Research', tools: ['delegation-peer.inspect', 'delegation-peer.publish'], timeoutSeconds: 600,
    }, Date.now() + 10_000);
    await store.invoke(child.id, child.delegation.requestKey);
    const admitted = store.get(child.id);
    expect(admitted.operations[0]).toMatchObject({ status: 'succeeded', args: { tools: [
      { moduleId: peer.id, tool: 'inspect' }, { moduleId: peer.id, tool: 'publish' },
    ] } });
    const childRun = await f.db.run.findUniqueOrThrow({ where: { id: admitted.active.runId } });
    const parentRun = await f.db.run.findUniqueOrThrow({ where: { id: run.id } });
    const binding = await f.db.agentRunAdmission.findUniqueOrThrow({ where: { runId: childRun.id } });
    expect(binding.targets).toMatchObject([{ target: 'delegation-peer.inspect', moduleId: peer.id }]);
    expect(childRun).toMatchObject({ cwd: parentRun.cwd, lane: 'background' });
    expect(childRun.sessionId).not.toBe(parentRun.sessionId);
    expect(childRun.deadlineAt!.getTime() - Date.now()).toBeGreaterThan(595_000);
    await installTestModuleVersion(f.ports, peer, { ...manifest, description: 'Updated after parent launch' });
    const later = await store.reserveDelegation(run.id, 'next-call', 'next-key', {
      prompt: 'Read after upgrade', role: 'Research', tools: ['delegation-peer.inspect'], timeoutSeconds: 600,
    }, Date.now() + 10_000);
    await store.invoke(later.id, later.delegation.requestKey);
    const next = store.get(later.id);
    expect(await f.db.agentRunAdmission.findUniqueOrThrow({ where: { runId: next.active.runId } })).toMatchObject({ targets: [] });
    await handle.abort();
  } finally { store.close(); }
});

test("outbound RPCs stay out of the Chat Run catalog and require confirmation when explicitly selected", async () => {
  const f = await fixture();
  const chat = moduleManifestSchema.parse(await Bun.file(join(release, "chat/module.json")).json());
  const caller = await f.installCaller("chat", ["*"], chat.provides);
  const origin = { ...kernelOrigin(f.workspaceId), caller };
  for (const [name, tool] of [["notify", "send"], ["qq", "reply"]] as const) {
    const row = await f.db.module.create({ data: { workspaceId: f.workspaceId, name, status: "active", activeHash: "fixture" } });
    const manifest = moduleManifestSchema.parse(await Bun.file(join(release, name, "module.json")).json());
    const hash = await installTestModuleVersion(f.ports, row, manifest);
    const selection = { moduleId: row.id, tool, confirmation: false as const };
    const { output } = await callSync(f.ports, origin, "modules.tools", { audience: "user", query: `${name}.${tool}` });
    expect(output).toMatchObject({ items: [] });
    const { output: reference } = await callSync(f.ports, origin, "modules.tools", { target: { moduleId: row.id, tool } });
    expect(reference).toMatchObject({ target: { moduleId: row.id, tool }, source: { hash }, admission: { policy: "ask" } });
    const selected = await selectContextTools(f.ports, { workspaceId: f.workspaceId, ownerId: "owner", caller }, [selection]);
    expect(selected.entries).toMatchObject([{ tool: { policy: "ask" }, confirmation: { previewFields: expect.any(Array) } }]);
  }
});
test("Chat minimum vertical uses actual kernel gateway and durable Agent receipts", async()=>{
 const f=await fixture(); await registerAgentProvider(f.ports,f.workspaceId,f.backendCaller,declaration);
 const caller = await f.installCaller('chat', ['agent.providers', 'agent.recover', 'modules.list', 'modules.tools']);
 const origin={...kernelOrigin(f.workspaceId),caller};
 await expect(enqueueCall({tx:f.db,ports:f.ports,origin,target:"agent.run",raw:{prompt:"offline"}},{key:"prohibited-async"})).rejects.toMatchObject({code:"invalid"});
 const dir=await mkdtemp(join(tmpdir(),"chat-real-gateway-")); let lose=true;
 const store=new Store(join(dir,"data"),join(dir,"content"),async(t,a,o)=>{ const {output}=await callSync(f.ports,origin,t,a,o); if(t==="agent.run"&&lose){lose=false;throw Object.assign(Error("lost accepted reply"),{code:"unknown"});} return output; });
 try {
  let c=store.create("offline");store.draft(c.id,{draft:"offline acceptance"},0);
  c=await store.operate(c.id,"stable-run","send",{}); expect(c.operations[0].status).toBe("unknown");
  c=await store.reconcile(c.id); expect(c.active.runId).toBeTruthy(); expect(await f.db.run.count()).toBe(1);
  expect(c.messages[0].text).toBe("offline acceptance");
  c=await store.operate(c.id,"stable-stop","stop",{}); expect(c.active).toBeNull(); expect(c.messages.at(-1).run.stopConfirmed).toBe(true);
 } finally {store.close();await rm(dir,{recursive:true,force:true});}
});

test.each([
  ["automatic", null], ["first activation", "approve"], ["admin", "approve"], ["admin", "deny"], ["secret", "approve"], ["secret", "deny"],
] as const)("Chat submits fixed Author material and Chrona settles activation after the Run ends (%s, %s)", async (change, decision) => {
  const f = await fixture(true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const chat = await f.installCaller("chat", ["author.submit", "agent.providers", "modules.receipt"]);
  const platform = join(f.dataDir, "platform");
  const authorFiles = await snapshotModuleMaterial(release, "author");
  const hash = await storeVersionMaterial(platform, authorFiles);
  await checkoutModule(platform, `store/${hash}`, authorFiles);
  const author = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "author" } });
  const manifest = moduleManifestSchema.parse(JSON.parse(new TextDecoder().decode(authorFiles.find(file => file.path === "module.json")!.bytes)));
  await f.db.moduleVersion.create({ data: { moduleId: author.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await selectTestVersion(f.ports, author.id, hash);

  const dir = "sources/offline-candidate";
  const name = "offline-candidate";
  const workspace = join(f.dataDir, "author-workspace");
  await mkdir(workspace);
  const baseline = change === "first activation" ? null : await f.installCaller(name);
  const candidate = { manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true,
    admin: change === "admin", secrets: change === "secret" ? ["service_key"] : [] };
  await writeFile(join(workspace, "module.json"), JSON.stringify(candidate));
  await writeFile(join(workspace, "index.ts"), "export {};\n");
  const submission = { item: { name, dir, intent: { changes: ["Update offline candidate"] } },
    material: { from: workspace, source: ["module.json", "index.ts"], build: { commands: [], toolchain: "bun", target: "test" } } };

  const origin = { ...kernelOrigin(f.workspaceId), caller: chat };
  const owner = { ...kernelOrigin(f.workspaceId), caller: { kind: "owner" as const, via: null } };
  const store = new Store(join(f.dataDir, "chat-data"), join(f.dataDir, "chat-content"),
    async (target, args, options) => (await callSync(f.ports, origin, target, args, options)).output);
  cleanups.push(async () => { store.close(); });
  const selection = [{ moduleId: author.id, tool: "submit" }];
  const conversation = store.create("offline", selection);
  store.draft(conversation.id, { draft: "Prepare and submit the offline candidate",
    settings: { ...conversation.settings, confirmationTimeoutSeconds: 60 } }, 0);
  const sent = await store.operate(conversation.id, "offline-send", "send", {});
  const runs = createRuns(f.ports, f.workspaceId);
  const run = await runs.claimNext("foreground");
  expect(sent.active?.runId, JSON.stringify(sent.operations)).toEqual(expect.any(String));
  expect(run?.id).toBe(sent.active?.runId);
  if (!run) throw new Error("Chat did not queue a foreground Run");

  const tools = createTools(f.ports);
  const submitted = await tools.call(run.token, "m_author_submit", submission, { key: "submit-once", timeoutSeconds: 8 });
  expect(submitted.result, JSON.stringify(submitted)).toMatchObject({ state: "submitted" });
  const receipt = submitted.result as { receiptId: string; member: { moduleId: string; hash: string } };
  const files = await readStoredVersionMaterial(platform, receipt.member.hash);
  expect(JSON.parse(new TextDecoder().decode(files.find(file => file.path === "module.json")!.bytes))).toEqual(candidate);
  const digest = moduleMaterialDigest(files);
  expect(submitted).toMatchObject({ result: { state: "submitted", approvalId: null,
    member: { materialDigest: digest, expectedActiveHash: baseline?.hash ?? null, selected: false } } });
  expect(await tools.call(run.token, "m_author_submit", submission, { key: "submit-once" })).toEqual(submitted);
  expect((await store.reconcile(conversation.id)).active?.interactions).toEqual([]);
  await runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });

  await buildPending(moduleContext(f.ports, f.workspaceId));
  async function readReceipt() {
    const output = (await callSync(f.ports, origin, "modules.receipt", { receiptId: receipt.receiptId })).output;
    return output as { state: string; approvalId: string | null; member: { selected: boolean } };
  }
  async function activeHash() {
    return (await f.db.module.findUniqueOrThrow({ where: { id: receipt.member.moduleId } })).activeHash;
  }
  const checked = await readReceipt();
  if (decision === null) {
    for (const name of ["mind", "web"]) {
      const caller = await f.installCaller(name, ["modules.receipt"]);
      expect((await callSync(f.ports, { ...origin, caller }, "modules.receipt", { receiptId: receipt.receiptId })).output).toEqual(checked);
    }
    await expect(callSync(f.ports, { ...origin, caller: f.caller }, "modules.receipt", { receiptId: receipt.receiptId })).rejects.toMatchObject({ code: "forbidden" });
    expect(checked).toMatchObject({ state: "approved", approvalId: null, member: { selected: true } });
    expect(await activeHash()).toBe(receipt.member.hash);
    return;
  }
  expect(checked).toMatchObject({ state: "pending_approval", member: { selected: false } });
  const approvalId = checked.approvalId;
  if (!approvalId) throw new Error("The candidate has no activation approval");
  const approvals = await callSync(f.ports, owner, "approvals.list", { status: "open" });
  const { items: [card] } = approvals.output as { items: { preview: string; detail: string }[] };
  expect(card?.preview).toContain(receipt.member.hash);
  if (change === "first activation") expect(card?.detail).toContain("此应用尚未启用");
  else expect(card?.preview).toContain(change === "admin" ? '"admin": true' : "service_key");
  expect(card).toMatchObject({ id: approvalId, status: "open", action: "activate_module", moduleId: receipt.member.moduleId });
  expect(await activeHash()).toBe(baseline?.hash ?? null);
  const approved = decision === "approve";
  await callSync(f.ports, owner, "approvals.resolve", { approval: approvalId, decision }, { key: "offline-activation" });
  if (!approved) await buildPending(moduleContext(f.ports, f.workspaceId));
  expect(await readReceipt()).toMatchObject({ state: approved ? "approved" : "rejected", member: { selected: approved } });
  expect(await activeHash()).toBe(approved ? receipt.member.hash : baseline?.hash ?? null);
}, 25_000);
