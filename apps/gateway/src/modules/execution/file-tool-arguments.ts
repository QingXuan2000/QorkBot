export function validReadArguments(args: Record<string, unknown>): boolean {
  if (typeof args.path !== 'string' || !args.path || Object.keys(args).some(key => !['path','range'].includes(key))) return false;
  if (args.range === undefined) return true;
  if (!args.range || typeof args.range !== 'object' || Array.isArray(args.range)) return false;
  const range = args.range as Record<string, unknown>;
  return Object.keys(range).every(key => key === 'start' || key === 'end')
    && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end)
    && Number(range.start) >= 1 && Number(range.end) >= Number(range.start)
    && Number(range.end) <= 1_000_000 && Number(range.end) - Number(range.start) < 2000;
}

export function validGrepArguments(args: Record<string, unknown>): boolean {
  return typeof args.pattern === 'string' && args.pattern.length > 0
    && (args.path === undefined || typeof args.path === 'string' && args.path.length > 0)
    && Object.keys(args).every(key => key === 'pattern' || key === 'path');
}
