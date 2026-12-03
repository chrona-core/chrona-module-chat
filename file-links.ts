const routes = /^\/(?:today|chat|apps|modules|settings|activity|history|sessions|login|logout|p|api|runtime|assets)(?:[/?#]|$)/;
const fileName = /(?:\.[\w-]+|(?:^|[/\\])(?:Makefile|Dockerfile|README|LICENSE))$/i;
const hostPath = /^\/(?:home|Users|tmp|var|opt|etc|srv|root|mnt|workspace|nix|private\/tmp)\//;
const windows = /^[A-Za-z]:[/\\]/;

export function parseChatFileLink(href: string, baseDir?: string) {
  if (!href || /^[#?\s]|^\/[/\\]/.test(href) || href === '/' || routes.test(href) || /^(?:https?:|mailto:|tel:|javascript:|data:|vbscript:)/i.test(href)) return;
  const explicit = /^file:\/\//i.test(href);
  let path: string, hash: string;
  try {
    if (explicit) {
      const url = new URL(href);
      if (url.hostname && url.hostname !== 'localhost') return;
      path = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
      hash = url.hash.slice(1);
    } else {
      const at = href.indexOf('#');
      path = decodeURIComponent(at < 0 ? href : href.slice(0, at));
      hash = at < 0 ? '' : href.slice(at + 1);
      if (path.includes('?')) return;
    }
  } catch { return; }
  if (!path || /[\p{Cc}\p{Cf}]/u.test(path) || /^\/[/\\]/.test(path) || (!explicit && routes.test(path))) return;
  const anchor = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/i.exec(hash);
  const suffix = !anchor && /:(\d+)(?::\d+|-(\d+))?$/.exec(path);
  if (suffix) path = path.slice(0, suffix.index);
  if (!path || path === '/' || (!explicit && routes.test(path))) return;
  if (!explicit && !windows.test(path)) {
    if (/^[a-z][a-z\d+.-]*:/i.test(path)) return;
    if (path.startsWith('/')) {
      if (!hostPath.test(path) && !(baseDir && path.startsWith(`${baseDir.replace(/\/$/, '')}/`)) && !fileName.test(path)) return;
    } else if (!baseDir || (!/^\.\.?\//.test(path) && (/[\s:]/.test(path) || !fileName.test(path)))) return;
  }
  const start = Number(anchor?.[1] ?? (suffix || undefined)?.[1]);
  const end = Number(anchor?.[2] ?? (suffix || undefined)?.[2]);
  return { path, name: path.split(/[/\\]/).filter(Boolean).at(-1) ?? path,
    ...(Number.isSafeInteger(start) && start > 0 ? { startLine: start } : {}),
    ...(Number.isSafeInteger(end) && end >= start ? { endLine: end } : {}) };
}
