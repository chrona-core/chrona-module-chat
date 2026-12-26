import {afterAll, beforeAll, test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startModule} from '../Chrona/packages/app-sdk/testing';
import {runRegistrationChecks} from './registration-checks';
import {createRegistrationTest} from '../chrona-module-web/registration-test';
const release = join(import.meta.dir, '../release/chat');
const entry = join(release, 'index.ts');
const previousModule = process.env.CHRONA_MODULE;
beforeAll(() => { process.env.CHRONA_MODULE = release; });
afterAll(() => {
  if (previousModule === undefined) delete process.env.CHRONA_MODULE;
  else process.env.CHRONA_MODULE = previousModule;
});
import type {Conversation} from './view-types';
test('[CHAT-001] actual register handler registers the executable Chat workspace page', async () => {
  expect(await runRegistrationChecks(entry)).toEqual({page:'main',layout:'workspace'});
});

test('[CHAT-001] activation fails before registration when Web is unbound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chrona-chat-unbound-web-'));
  const previous = { CHRONA_MODULE: process.env.CHRONA_MODULE, CHRONA_DATA: process.env.CHRONA_DATA, CHRONA_CONTENT: process.env.CHRONA_CONTENT };
  try {
    const manifest = await Bun.file(join(release, 'module.json')).json();
    await Bun.write(join(root, 'module.json'), JSON.stringify({ ...manifest, uses: manifest.uses.filter((use: string) => !use.startsWith('web.')) }));
    process.env.CHRONA_MODULE = root;
    process.env.CHRONA_DATA = root;
    process.env.CHRONA_CONTENT = join(root, 'content');
    const app = await startModule(entry);
    try {
      const now = '2026-11-22T10:00:00.000Z';
      const reply = await app.send({ trigger: { kind: 'register', id: 'register', firedAt: now }, now, params: {} });
      expect(reply.error).toBe('Chat requires Web');
      expect(app.calls).toEqual([]);
    } finally { await app.stop(); }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('Chat publishes conversation changes outside the Web tool event', async () => {
  const data = await mkdtemp(join(tmpdir(), 'chrona-chat-publish-'));
  const previous = { CHRONA_DATA: process.env.CHRONA_DATA, CHRONA_CONTENT: process.env.CHRONA_CONTENT };
  process.env.CHRONA_DATA = data;
  process.env.CHRONA_CONTENT = join(data, 'content');
  const published = Promise.withResolvers<unknown>();
  try {
    const app = await startModule('index.ts', { stubs: {
      'web.publish': args => { published.resolve(args); return { published: true }; },
    } });
    try {
      const now = '2026-11-22T10:00:00.000Z';
      const caller = { kind: 'module', module: 'web', moduleId: 'web', hash: 'web-fixture' } as const;
      const reply = await app.send({ trigger: { kind: 'tool', id: 'create', caller, firedAt: now,
        args: { requestKey: 'web-create', providerId: 'fixture', emptyTools: true } }, now, params: {} });
      expect(reply.error).toBeUndefined();
      const { id } = JSON.parse((reply.result!.result as { json: string }).json);
      expect(await published.promise).toEqual({ topic: 'conversation.updated', payload: { id, list: true }, invalidate: ['runs', 'today', 'recent-chat'] });
      const call = app.calls.find(call => (call.params.target as { tool?: string })?.tool === 'publish');
      expect(call).toBeDefined();
      expect(call).not.toHaveProperty('eventId');
    } finally { await app.stop(); }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(data, { recursive: true, force: true });
  }
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvXkAAAAASUVORK5CYII=', 'base64');
const mime = 'image/png';

async function withAttachmentPage(run: (fixture: {
  conversation: Conversation;
  conversationTool: (tool: string, args: Record<string, unknown>) => Promise<Conversation>;
  content: (ref: string) => Promise<unknown>;
  upload: (bytes: Buffer, type?: string) => Promise<Conversation>;
  calls: { target: string }[];
}) => Promise<void>) {
  const host = await createRegistrationTest(entry);
  try {
    await host.activate();
    const page = await host.pages.get('chat', 'main');
    expect(page).toMatchObject({ moduleId: host.caller.moduleId, hash: host.caller.hash, content: { tool: 'attachment-content' } });
    const contentTool = page.content.tool;
    const conversationTool = async (tool: string, args: Record<string, unknown>): Promise<Conversation> =>
      JSON.parse((await host.callTool(tool, args)).json);
    const conversation = await conversationTool('create', { requestKey: 'attachment-conversation', providerId: 'fixture', emptyTools: true });
    await run({ conversation, conversationTool, calls: host.calls,
      content: ref => host.callTool(contentTool, { ref }),
      upload: (bytes, type = mime) => conversationTool('upload', { id: conversation.id, name: 'fixture', mime: type, base64: bytes.toString('base64') }),
    });
  } finally { await host.close(); }
}

test('Chat attachment preview is conversation-bound and detach invalidates a saved send reference', async () => {
  await withAttachmentPage(async ({ conversation, conversationTool, content, upload, calls }) => {
    const { id } = conversation;
    const uploaded = await upload(png);
    const attachmentId = uploaded.attachments[0]!.id;
    const ref = `chat/${id}/${attachmentId}`;
    expect(await content(ref)).toEqual({ mime, base64: png.toString('base64') });
    const other = await conversationTool('create', { requestKey: 'other-conversation', providerId: 'fixture', emptyTools: true });
    await expect(content(`chat/${other.id}/${attachmentId}`)).rejects.toThrow('附件不属于此会话');
    await expect(content(`chat/${attachmentId}`)).rejects.toThrow('无效的对话附件引用');

    const drafted = await conversationTool('draft', { id, revision: uploaded.revision, patch: JSON.stringify({ draft: 'Keep this draft' }) });
    const detached = await conversationTool('detach', { id, attachmentId });
    expect(detached.attachments).toEqual([]);
    await expect(content(ref)).rejects.toThrow('附件不属于此会话');

    const refused = await conversationTool('execute', { id, key: 'stale-image-send', kind: 'send', input: {
      snapshot: { draft: drafted.draft, revision: drafted.revision, attachmentIds: [attachmentId], settings: drafted.settings },
    } });
    expect(refused).toMatchObject({ draft: drafted.draft, revision: detached.revision, active: null, messages: [], attachments: [],
      operations: [{ key: 'stale-image-send', status: 'rejected', stage: 'preflight', notAccepted: true, error: '原发送引用的图片已不在待发送列表，未启动任务' }],
    });
    expect(calls.filter(call => call.target.startsWith('agent.'))).toEqual([]);
  });
});

test('[CHAT-016] Chat stores four image formats and rejects invalid or excess images without modifying the draft', async () => {
  await withAttachmentPage(async ({ conversation, conversationTool, content, upload }) => {
    const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const formats = [[mime, png], ['image/jpeg', jpeg], ['image/gif', gif], ['image/webp', webp]] as const;
    let saved = conversation;
    for (const [type, bytes] of formats) {
      saved = await upload(bytes, type);
      const attachment = saved.attachments.at(-1)!;
      expect(attachment).toMatchObject({ mime: type, size: bytes.length });
      expect(await content(`chat/${conversation.id}/${attachment.id}`)).toEqual({ mime: type, base64: bytes.toString('base64') });
    }
    await expect(upload(png, 'image/jpeg')).rejects.toThrow('图片内容与格式不匹配');
    await expect(upload(Buffer.from('%PDF-1.7'), 'application/pdf')).rejects.toThrow('PDF 不支持');
    const read = () => conversationTool('read', { id: conversation.id, cached: true });
    expect(await read()).toMatchObject({ revision: saved.revision, attachments: saved.attachments });
    for (let count = 4; count < 10; count++) saved = await upload(png);
    expect(saved.attachments).toHaveLength(10);
    await expect(upload(png)).rejects.toThrow('最多10个附件');
    expect(await read()).toMatchObject({ revision: saved.revision, attachments: saved.attachments });
  });
});

test('[CHAT-016] [CHAT-017] Chat upload and registered preview accept exactly 2 MiB and reject empty or larger images', async () => {
  await withAttachmentPage(async ({ conversation, conversationTool, content, upload }) => {
    const max = 2 * 1024 * 1024;
    const tooLarge = Buffer.alloc(max + 1);
    png.copy(tooLarge);
    await expect(upload(Buffer.alloc(0))).rejects.toThrow('单张图片须小于2MiB');
    await expect(upload(tooLarge)).rejects.toThrow('单张图片须小于2MiB');
    expect(await conversationTool('read', { id: conversation.id, cached: true })).toMatchObject({ revision: conversation.revision, attachments: [] });

    const bytes = tooLarge.subarray(0, max);
    const uploaded = await upload(bytes);
    expect(uploaded.attachments).toEqual([expect.objectContaining({ size: max, mime, name: 'fixture' })]);
    const ref = `chat/${conversation.id}/${uploaded.attachments[0]!.id}`;
    const preview = await content(ref) as { mime: string; base64: string };
    expect(preview.mime).toBe(mime);
    const decoded = Buffer.from(preview.base64, 'base64');
    expect(decoded.length).toBe(max);
    expect(decoded.equals(bytes)).toBe(true);
  });
});
