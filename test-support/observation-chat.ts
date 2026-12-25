import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ModelError, readItems } from '../../Chrona/packages/app-sdk/helpers';
import { Store } from '../engine/channels';
import type { Conversation, ProviderList } from '../view-types';

type Args = Record<string, unknown>;
type Target = string | { moduleId: string; tool: string };
type Caller = { kind: 'owner' | 'kernel' } | { kind: 'module'; module: string; moduleId: string; hash: string };
type ToolCall = { executionRunId: string; id?: string; key?: string; deadlineAt?: string };
type ToolHandler = (event: { id: string; args: Args; caller: Caller; call?: ToolCall; params: Args }) => Promise<{ result: unknown }>;
type Call = { target: Target; args: Args; options?: { key?: string } };

export function runRead(runId: string, status = 'running', text?: string) {
  return {
    run: { runId, active: status === 'running', status }, items: [], interactions: [], nextCursor: null,
    ended: status !== 'running', transcript: text === undefined ? [] : [{ id: `${runId}:text`, kind: 'text', text }],
  };
}

export async function observationChat(moduleId: string, directory = mkdtempSync(join(tmpdir(), 'chat-observation-scope-')), observe = false) {
  const moduleDir = join(import.meta.dir, '..');
  const self = { moduleId, name: 'chat', hash: 'fixture-chat-hash' };
  const mind = { kind: 'module', module: 'mind', moduleId: 'fixture-mind', hash: 'fixture-mind-hash' } as const;
  const mindTarget = { moduleId: mind.moduleId, tool: 'updates' };
  const calls: Call[] = [];
  const runReads = new Map<string, ReturnType<typeof runRead> | Error>();
  const providers: (ProviderList['items'][number] & { hash: string; revision: string; capabilities: { images: boolean; restrictedDelegation?: true } })[] = [
    { id: 'pi', name: 'Pi', moduleId: 'fixture-pi', hash: 'provider-hash', revision: 'v1', available: true, capabilities: { conversation: true, images: true } },
  ];
  const inspections = new Map<string, (args: Args) => unknown>();
  const directoryPages = new Map<string, (args: Args) => unknown>();
  const disconnect: (() => void)[] = [];
  const params: Args = {};
  const handlers: { tool?: ToolHandler; activated?: () => Promise<void> } = {};
  const held = new Map<string, (call: Call) => Promise<unknown>>();
  let store: Store | undefined;
  const stop = () => {
    for (const handler of disconnect.splice(0)) handler();
    store?.close();
    store = undefined;
  };
  const close = () => {
    try { stop(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  };
  const sdk = {
    // Retain the real SQLite connection for teardown after testing the entry handler.
    Store: class extends Store {
      constructor(...args: ConstructorParameters<typeof Store>) {
        super(...args);
        store = this;
      }
    },
    ModelError, readItems,
    storage: { resource(name: string) { return join(directory, name === 'images' ? 'content' : 'data'); } },
    on(kind: 'tool' | 'activated', handler: ToolHandler & (() => Promise<void>)) { handlers[kind] = handler; },
    onDisconnect(handler: () => void) { disconnect.push(handler); },
    chrona: {
      self, dependencies: { mind: mind.moduleId, web: 'fixture-web', notify: 'fixture-notify' },
      paths: { module: moduleDir, data: join(directory, 'data'), content: join(directory, 'content') },
      async call(target: Target, args: Args, options?: Call['options']) {
        const call = structuredClone({ target, args, options });
        calls.push(call);
        const address = typeof target === 'string' ? target : `${target.moduleId}.${target.tool}`;
        const paused = held.get(address);
        if (paused) { held.delete(address); return paused(call); }
        switch (address) {
          case 'agent.providers': return directoryPages.get(address)?.(args) ?? { items: providers.filter(provider => !args.id || provider.id === args.id) };
          case 'agent.inspect': return { data: inspections.get(`${args.providerId}:${args.query}`)?.(args.args as Args ?? {}) };
          case 'modules.tools': {
            const target = args.target as { moduleId?: string; tool?: string } | undefined;
            if (target?.tool === 'channel-capabilities' && ['fixture-qq', 'other-qq', 'another-qq'].includes(target.moduleId ?? '')) {
              return { source: { hash: 'fixture-qq-version' }, admission: { readOnly: true } };
            }
          }
          // Fall through for tool lists.
          case 'modules.list': return directoryPages.get(address)?.(args) ?? { items: [], nextCursor: null };
          case 'agent.run': {
            const key = args.parentRunId ? options?.key?.slice(-64) : options?.key;
            return { runId: `${moduleId}:run:${key}`, contextId: args.contextId ?? `${moduleId}:context:${key}`, status: 'running', active: true };
          }
          case 'agent.read': {
            const read = runReads.get(String(args.runId));
            if (read instanceof Error) throw read;
            return read ?? runRead(String(args.runId));
          }
          case 'fixture-web.page-set': return { id: 'main', revision: 'fixture-page' };
          case 'fixture-notify.send': return { id: 'notice', status: 'queued', duplicate: false };
          case 'fixture-web.publish': return { subscribers: 0 };
          case 'fixture-mind.updates': return { json: '{"items":[]}' };
          default: throw Error(`Unexpected Chat fixture call ${address}`);
        }
      },
    },
  };
  const binding = `chat-observation-fixture-${randomUUID()}`;
  Reflect.set(globalThis, binding, sdk);
  try {
    const build = await Bun.build({ entrypoints: [join(moduleDir, 'index.ts')], target: 'bun', plugins: [{
      name: 'observation-chat-sdk', setup(builder) {
        builder.onResolve({ filter: /^(chrona|chrona\/storage|\.\/engine\/channels)$/ }, () => ({ path: 'sdk', namespace: 'observation-chat-sdk' }));
        builder.onLoad({ filter: /.*/, namespace: 'observation-chat-sdk' }, () => ({ loader: 'js', contents:
          `export const {chrona, on, onDisconnect, ModelError, readItems, Store, storage} = globalThis[${JSON.stringify(binding)}];`,
        }));
      },
    }] });
    if (!build.success) throw new AggregateError(build.logs, 'Could not build Chat test entry');
    const entry = join(directory, `${binding}.mjs`);
    writeFileSync(entry, await build.outputs[0]!.text());
    await import(pathToFileURL(entry).href);
    // Drive reconciliation through tools so race tests control every Agent read.
    if (!observe) for (const handler of disconnect.splice(0)) handler();
  } catch (error) { close(); throw error; }
  finally { Reflect.deleteProperty(globalThis, binding); }

  async function tool(id: string, args: Args = {}, caller: Caller = { kind: 'owner' }, call?: ToolCall) {
    return (await handlers.tool!({ id, args, caller, call, params: { ...params } })).result;
  }
  async function json<T>(id: string, args?: Args, caller?: Caller, call?: ToolCall): Promise<T> {
    const result = await tool(id, args, caller, call);
    if (['channel-open', 'channel-send', 'channel-status', 'channel-record-notice', 'channel-quote'].includes(id)) return result as T;
    const envelope = result as { json: string };
    expect(envelope).toEqual({ json: expect.any(String) });
    return JSON.parse(envelope.json);
  }
  return {
    params, self, mind, mindTarget, calls, runReads, providers, inspections, directoryPages, close, stop, tool, json, directory, contentDir: sdk.chrona.paths.content,
    get store() { return store!; },
    activate: () => handlers.activated!(),
    create: (key: string) => json<Conversation>('create', { requestKey: key, providerId: 'pi', emptyTools: true }),
    async send(conversation: Conversation, key: string, text: string) {
      await json('draft', { id: conversation.id, revision: conversation.revision, patch: JSON.stringify({ draft: text }) });
      return json<Conversation>('execute', { id: conversation.id, key, kind: 'send', input: '{}' });
    },
    holdNext(address: string) {
      const started = Promise.withResolvers<Call>();
      const response = Promise.withResolvers<unknown>();
      held.set(address, call => { started.resolve(call); return response.promise; });
      return { started: started.promise, release: response.resolve };
    },
  };
}
