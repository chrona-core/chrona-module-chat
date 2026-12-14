import type { Conversation, TurnQueue } from '../view-types';
import { digest, stable } from './store';

export function queueBinding(c: Conversation) {
  return digest(stable([c.context?.contextId, c.settings, c.autoTools, c.workspace]));
}

export function changeQueue(c: Conversation, key: string, input: Record<string, unknown>): TurnQueue {
  if (c.origin || c.delegation) throw Error('渠道和子任务不支持排队');
  const q = c.queue ?? { version: 0, items: [], paused: false, binding: '' };
  if (q.version !== input.version) throw Error('队列已变化，请核对后重试');
  const text = input.text;
  if ((input.action === 'add' || input.action === 'edit') &&
      (typeof text !== 'string' || !text.trim() || text.length > 32_000)) throw Error('排队消息需为 1 至 32000 字符');
  const index = q.items.findIndex(item => item.id === input.itemId);
  if (input.action === 'add') {
    if (!c.active?.runId || c.active.runId !== input.runId || c.active.ended || c.active.stopRequested || !c.context?.contextId) throw Error('原任务已变化，请重新确认');
    if (q.items.length >= 20) throw Error('最多排队 20 条消息');
    if (!q.items.length) {
      q.binding = queueBinding(c);
      q.paused = false;
    }
    q.items.push({ id: key, text: text as string, runId: c.active.runId });
  } else if (input.action === 'pause' || input.action === 'resume') {
    if (!q.items.length) throw Error('队列为空');
    q.paused = input.action === 'pause';
    if (!q.paused) {
      if (c.active?.stopRequested || c.active?.ended) throw Error('请等待停止确认');
      q.binding = queueBinding(c);
      delete q.error;
    }
  } else {
    if (index < 0) throw Error('找不到排队消息');
    if (input.action === 'remove') q.items.splice(index, 1);
    else if (input.action === 'edit') q.items[index].text = text as string;
    else if (input.action === 'up' && index > 0) q.items.splice(index - 1, 0, ...q.items.splice(index, 1));
    else throw Error('无效的队列操作');
  }
  q.version++;
  return q;
}
