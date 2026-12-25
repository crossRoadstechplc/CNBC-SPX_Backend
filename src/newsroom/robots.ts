// What a website allows automatic readers, from its robots.txt (RFC 9309) and the Content-Signal line in it.

const OUR_NAME = 'newsreader';
const MAX_LINES = 5000;

interface Rule { allow: boolean; path: string }
export interface Robots { rules: Rule[]; noAi: boolean; delayMs: number }

export function parseRobots(text: string): Robots {
  const groups: { agents: string[]; rules: Rule[]; noAi: boolean; delayMs: number }[] = [];
  let group: (typeof groups)[number] | null = null;
  let naming = false;
  let everywhereNoAi = false;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/, MAX_LINES)) {
    const clean = line.replace(/#.*/, '');
    const colon = clean.indexOf(':');
    if (colon < 0) continue;
    const name = clean.slice(0, colon).trim().toLowerCase();
    const value = clean.slice(colon + 1).trim();
    if (name === 'user-agent') {
      if (!naming || !group) groups.push(group = { agents: [], rules: [], noAi: false, delayMs: 0 });
      group.agents.push(value.toLowerCase().split('/')[0]!.trim());
      naming = true;
      continue;
    }
    if (name === 'content-signal') {
      const noAi = /(^|[,\s])ai-input\s*=\s*no\b/i.test(value);
      if (group) group.noAi ||= noAi;
      else everywhereNoAi ||= noAi;
    }
    if (name === 'sitemap') continue;
    naming = false;
    if (!group) continue;
    // An empty Disallow forbids nothing.
    if ((name === 'allow' || name === 'disallow') && value) group.rules.push({ allow: name === 'allow', path: value.slice(0, 500) });
    if (name === 'crawl-delay' && Number(value) > 0) group.delayMs = Number(value) * 1000;
  }
  const named = groups.filter((g) => g.agents.includes(OUR_NAME));
  const ours = named.length ? named : groups.filter((g) => g.agents.includes('*'));
  return {
    rules: ours.flatMap((g) => g.rules),
    noAi: everywhereNoAi || ours.some((g) => g.noAi),
    delayMs: Math.max(0, ...ours.map((g) => g.delayMs)),
  };
}

/** `*` stands for anything and a last `$` for the end. Written without a regular expression, which such a file could make very slow. */
function matches(pattern: string, path: string): boolean {
  const toEnd = pattern.endsWith('$');
  const parts = (toEnd ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (const [i, part] of parts.slice(1).entries()) {
    if (toEnd && i === parts.length - 2) return path.length - part.length >= at && path.endsWith(part);
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !toEnd || at === path.length;
}

/** Null when the page may be read, or else the reason. The longest rule wins, and of two equal ones the friendlier. */
export function mayRead({ rules, noAi }: Robots, path: string): string | null {
  if (noAi) return 'The website does not allow its texts to be used with AI (ai-input=no in its robots.txt), so it is not read.';
  let best: Rule | null = null;
  for (const rule of rules) {
    if (!matches(rule.path, path)) continue;
    if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best && !best.allow ? 'The website does not allow automatic readers here (robots.txt), so it is not read.' : null;
}
