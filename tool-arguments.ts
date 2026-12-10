export function parseToolArgs(raw?: string): unknown {
  if (!raw) return undefined;
  try { return JSON.parse(raw); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return /^\s*[\[{]/.test(raw) ? undefined : raw;
  }
}

export function summarizeToolArgs(args: unknown) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const fields = Object.entries(args);
  for (const key of ['command', 'path', 'file_path', 'filePath', 'query', 'url', 'pattern']) {
    const value = fields.find(([name]) => name === key)?.[1];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return fields.flatMap(([key, value]) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? [`${key}=${value}`] : [],
  ).slice(0, 3).join(' · ');
}

export function toolArgsSummary(raw?: string) {
  return summarizeToolArgs(parseToolArgs(raw)).replace(/\s+/g, ' ').trim();
}
