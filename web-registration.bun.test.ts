import {test,expect} from 'bun:test';
import {runRegistrationChecks} from './registration-checks';
import {createRegistrationTest} from './test-support/registration-test.mjs';
import type {Conversation} from './view-types';
test('actual activated handler registers the executable Chat workspace page',async()=>{
  expect(await runRegistrationChecks()).toEqual({page:'main',layout:'workspace'});
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvXkAAAAASUVORK5CYII=', 'base64');
const mime = 'image/png';

async function withAttachmentPage(run: (fixture: {
  conversation: Conversation;
  conversationTool: (tool: string, args: Record<string, unknown>) => Promise<Conversation>;
  content: (ref: string) => Promise<unknown>;
  upload: (bytes: Buffer) => Promise<Conversation>;
  calls: { target: string }[];
}) => Promise<void>) {
  const host = await createRegistrationTest(`${import.meta.dir}/index.ts`);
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
      upload: bytes => conversationTool('upload', { id: conversation.id, name: 'fixture.png', mime, base64: bytes.toString('base64') }),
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

test('Chat upload and registered preview accept exactly 2 MiB and reject empty or larger images', async () => {
  await withAttachmentPage(async ({ conversation, conversationTool, content, upload }) => {
    const max = 2 * 1024 * 1024;
    const tooLarge = Buffer.alloc(max + 1);
    png.copy(tooLarge);
    await expect(upload(Buffer.alloc(0))).rejects.toThrow('单张图片须小于2MiB');
    await expect(upload(tooLarge)).rejects.toThrow('单张图片须小于2MiB');
    expect(await conversationTool('read', { id: conversation.id, cached: true })).toMatchObject({ revision: conversation.revision, attachments: [] });

    const bytes = tooLarge.subarray(0, max);
    const uploaded = await upload(bytes);
    expect(uploaded.attachments).toEqual([expect.objectContaining({ size: max, mime, name: 'fixture.png' })]);
    const ref = `chat/${conversation.id}/${uploaded.attachments[0]!.id}`;
    const preview = await content(ref) as { mime: string; base64: string };
    expect(preview.mime).toBe(mime);
    const decoded = Buffer.from(preview.base64, 'base64');
    expect(decoded.length).toBe(max);
    expect(decoded.equals(bytes)).toBe(true);
  });
});
