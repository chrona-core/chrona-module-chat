import { parseChatFileLink } from '../file-links';
import type { Conversation, ProviderList, Run } from '../view-types';

export function sessionSuggestions(conversation: Conversation | undefined, provider: ProviderList['items'][number] | undefined) {
  const skills = new Set<string>();
  const paths = new Set<string>();
  const context = conversation?.context;
  if (!conversation || !context?.contextId || !provider?.available || provider.id !== context.providerId ||
      conversation.settings.providerId !== provider.id) return { skills: [], paths: [] };
  let latest = true;
  function visit(run: Run | undefined | null) {
    if (!run || !provider || run.contextId !== context?.contextId || run.providerId !== provider.id) return;
    const includeSkills = latest;
    latest = false;
    if (run.hash !== provider.hash || run.revision !== provider.revision) return;
    if (includeSkills) {
      const event = run.events?.findLast(item => item.kind === 'resources');
      const entries = (event?.payload?.value as { skills?: unknown } | undefined)?.skills;
      if (Array.isArray(entries)) for (const name of entries) {
        if (typeof name === 'string' && /^skill:[\w.-]{1,94}$/.test(name)) skills.add(name.slice(6));
      }
    }
    for (const item of run.transcript ?? []) {
      if (paths.size >= 25) break;
      if (item.kind !== 'text' || item.thinking || item.partial) continue;
      for (const match of item.text.matchAll(/\]\(([^()\n]{1,4096})\)/g)) {
        const file = parseChatFileLink(match[1], conversation?.workspace?.path);
        if (file) paths.add(file.path);
        if (paths.size >= 25) break;
      }
    }
  }
  visit(conversation.active);
  for (let i = conversation.messages.length - 1; i >= 0 && paths.size < 25; i--) visit(conversation.messages[i].run);
  return { skills: [...skills], paths: [...paths] };
}
