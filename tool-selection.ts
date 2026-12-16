import type { Conversation } from './view-types';

export const defaultConfirmationTimeoutSeconds = 86_400;

export function delegatedTools(settings: Conversation['settings']) {
 return settings.tools.map(target => {
  const fields = settings.confirmTools?.[targetKey(target)];
  if (fields === undefined) return target;
  const [module, tool] = typeof target === 'string' ? target.split('.') : [];
  const route = typeof target === 'string' ? { moduleId: `system:${module}`, tool } : target;
  const confirmation = fields === false ? false : { previewFields: fields, allowForContext: true };
  return { ...route, confirmation };
 });
}

export const targetKey = (t: any): string => typeof t === 'string' ? t : `${t.moduleId.replace(/^system:/, '')}.${t.tool}`;
export function validateTools(tools: any[]) {
 if (!Array.isArray(tools)) throw Error('工具选择必须是数组');
 if (new Set(tools.map(targetKey)).size !== tools.length) throw Error('工具选择不能重复');
 return tools;
}
export async function discoverTools(call: any, detail = false) {
 async function pages(target: string, args: Record<string, unknown>) {
  const rows: any[] = [];
  let cursor: string | undefined;
  do {
   const page = await call(target, { ...args, limit: 100, ...(cursor ? { cursor } : {}) });
   rows.push(...(page.items ?? []));
   cursor = page.nextCursor;
  } while (cursor);
  return rows;
 }
 const [modules, entries] = await Promise.all([
  pages('modules.list', {}), pages('modules.tools', { audience: 'user', ...(detail && { detail: true }) }),
 ]);
 const names = new Map(modules.map(m=>[m.id,m.name])); const tools = new Map<string, any>();
 for(const t of entries) {
   // audience:user is filtered by the current caller's discoveryAdmission.
   // selectContextTools includes systemEntries as well as module entries.
   const target = t.target;
   const module = typeof target === 'string' ? target.split('.')[0] : names.get(target.moduleId) ?? target.moduleId;
   const name = typeof target === 'string' ? target.split('.')[1] : target.tool;
   const app = modules.find(m=>m.name===module);
   const key = typeof target === 'string' && app ? targetKey({moduleId:app.id,tool:name}) : targetKey(target);
   // module-tools.addModuleTools skips generated Provider names longer than 64.
   // systemEntries uses its own names and is not subject to that module-entry filter.
   const generated = `m_${module.replaceAll('-', '_')}_${name.replaceAll('-', '_')}`;
   const available = !app || generated.length <= 64;
   if (!tools.has(key)) tools.set(key, {...t,module,name,available,...(!available ? {reason:`内核生成的工具名长度${generated.length}超过64，无法委派；请应用作者缩短应用名或工具名后恢复。`} : {})});
 }
 return [...tools.values()];
}
export function defaultTools(tools: any[]) {
 return tools.filter(tool => tool.available !== false).map(tool => tool.target);
}
