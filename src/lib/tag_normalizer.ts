// Shared tag sanitization, fallback extraction, and entity hygiene helpers.

export const DEFAULT_MAX_TAGS = 8;
export const MIN_CALLER_TAGS_SKIP_AUTO = 3;
export const MIN_AUTO_TAGS = 4;

export const IMMUNE_TAGS = new Set(['core', 'identity', 'value', 'principle']);

export const CANONICAL_RELATIONS: ReadonlySet<string> = new Set([
  'uses',
  'runs_on',
  'depends_on',
  'authored',
  'owns',
  'contains',
  'requires',
  'prefers',
  'likes',
  'loves',
  'dislikes',
  'hates',
  'part_of',
  'replaces',
  'connects_to',
  'located_in',
  'works_on',
  'blocks',
]);

const TAG_ALIASES: Record<string, string> = {
  change_log: 'change-log',
  changelog: 'change-log',
  ceo_game: 'ceosim',
  'ceo-game': 'ceosim',
  invisiblehand: 'ceosim',
  'mcp-memory': 'mcp-local-memory',
  'local-memory': 'mcp-local-memory',
  wgsl_docs: 'wgsl-docs',
  hand_lang: 'hand-lang',
};

const TAG_STOPWORDS = new Set([
  // English stopwords & determiners
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
  'could', 'should', 'may', 'might', 'must', 'shall', 'can', 'need', 'to', 'of', 'in',
  'on', 'at', 'by', 'for', 'with', 'about', 'against', 'between', 'into', 'through',
  'during', 'before', 'after', 'above', 'below', 'from', 'up', 'down', 'out', 'off',
  'over', 'under', 'again', 'further', 'then', 'once', 'here', 'there', 'when', 'where',
  'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some',
  'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'just',
  'also', 'now', 'its', 'it', 'they', 'them', 'their', 'we', 'our', 'you', 'your', 'he',
  'she', 'his', 'her', 'and', 'but', 'or', 'if', 'as', 'until', 'while', 'per', 'via',
  // Routine edit verbs/participles & generic adjectives that polluted tags
  'modified', 'added', 'updated', 'fixed', 'implemented', 'created', 'removed', 'replaced',
  'verified', 'changed', 'moved', 'renamed', 'deleted', 'installed', 'configured', 'enabled',
  'disabled', 'started', 'stopped', 'restarted', 'checked', 'tested', 'passed', 'failed',
  'mirrored', 'synced', 'unregistered', 'archived', 'backed', 'restored', 'migrated',
  'full', 'local', 'main', 'active', 'dynamic', 'clean', 'exact', 'single', 'global',
  'shared', 'common', 'simple', 'basic', 'quick', 'fast', 'slow', 'old', 'new', 'latest',
  'recent', 'current', 'next', 'prev', 'previous', 'first', 'last', 'high', 'low', 'large',
  'small', 'long', 'short', 'good', 'bad', 'best', 'better', 'real', 'true', 'false', 'null',
  'none', 'empty', 'stale', 'live', 'raw', 'safe', 'strict', 'direct', 'explicit', 'implicit',
  'optional', 'required', 'mandatory', 'default', 'custom', 'native', 'remote', 'private',
  'public', 'internal', 'external', 'separate', 'existing', 'missing', 'broken', 'working',
  'ready', 'done', 'pending', 'open', 'closed', 'intact', 'valid', 'invalid', 'extra',
  'minor', 'major', 'critical', 'important', 'relevant', 'general', 'specific', 'various',
  'multiple', 'several', 'many', 'total', 'final', 'initial', 'original', 'standard',
  'proper', 'correct', 'wrong', 'hard', 'soft', 'easy', 'clear', 'plain', 'pure', 'rich',
  'todo', 'fixme', 'note', 'info', 'warn', 'error', 'debug', 'ok', 'yes', 'no',
  // Generic nouns that add zero search discrimination
  'file', 'files', 'code', 'line', 'lines', 'text', 'item', 'items', 'thing', 'things',
  'part', 'parts', 'step', 'steps', 'change', 'changes', 'update', 'updates', 'issue',
  'user', 'users', 'system', 'data', 'value', 'values', 'entry', 'entries', 'output',
  'input', 'result', 'results', 'status', 'mode', 'type', 'name', 'path', 'paths',
  'list', 'table', 'field', 'fields', 'check', 'checks', 'test', 'tests', 'run', 'runs',
]);

const ENTITY_LEAD_BLOCKLIST = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'all', 'any', 'some', 'each',
  'modified', 'added', 'updated', 'fixed', 'implemented', 'created', 'removed', 'replaced',
  'verified', 'cached', 'mirrored', 'synced', 'unregistered', 'configured', 'installed',
  'enabled', 'disabled', 'running', 'using', 'based', 'powered', 'built', 'moved',
  'local', 'global', 'single', 'full', 'stale', 'disabled', 'active', 'clean', 'exact',
  'pinned', 'shared', 'common', 'current', 'existing', 'missing', 'broken', 'new', 'old',
  'in', 'on', 'at', 'by', 'for', 'with', 'from', 'under', 'over', 'into', 'not', 'no',
]);

const DOMAIN_KEYWORDS: Array<{ pattern: RegExp; tag: string }> = [
  { pattern: /\b(?:ceosim|ceo_game|invisiblehand)\b/i, tag: 'ceosim' },
  { pattern: /\bhand[-_\s]?lang\b|\bhandc\b/i, tag: 'hand-lang' },
  { pattern: /\bhand[-_\s]?studio\b/i, tag: 'hand-studio' },
  { pattern: /\bwgsl\b/i, tag: 'wgsl' },
  { pattern: /\bwgpu\b/i, tag: 'wgpu' },
  { pattern: /\bvulkan\b/i, tag: 'vulkan' },
  { pattern: /\brust\b|\bcargo\b/i, tag: 'rust' },
  { pattern: /\bsqlite(?:-vec)?\b/i, tag: 'sqlite' },
  { pattern: /\bdocker(?:-compose)?\b/i, tag: 'docker' },
  { pattern: /\bcaddy(?:file)?\b/i, tag: 'caddy' },
  { pattern: /\btailscale\b|\btailnet\b/i, tag: 'tailscale' },
  { pattern: /\bcliproxy(?:api)?\b/i, tag: 'cliproxyapi' },
  { pattern: /\bfirecrawl\b/i, tag: 'firecrawl' },
  { pattern: /\bobsidian\b|\blivesync\b/i, tag: 'obsidian' },
  { pattern: /\bzotero\b|\bbibtex\b/i, tag: 'zotero' },
  { pattern: /\bantigravity\b|\bagy\b/i, tag: 'antigravity' },
  { pattern: /\bclaude(?:\s+code|\s+desktop)?\b/i, tag: 'claude' },
  { pattern: /\bcodex\b/i, tag: 'codex' },
  { pattern: /\bmcp\b/i, tag: 'mcp' },
  { pattern: /\bgpu\b|\bshader\b/i, tag: 'gpu' },
  { pattern: /\bpython\b|\bpytest\b|\buv\b/i, tag: 'python' },
  { pattern: /\btypescript\b|\bnode(?:\.js)?\b/i, tag: 'typescript' },
  { pattern: /\bforgejo\b/i, tag: 'forgejo' },
  { pattern: /\bjules\b/i, tag: 'jules' },
  { pattern: /\bpsycholog(?:y|ie)\b|\bthesis\b|\bbachelor/i, tag: 'psychology' },
  { pattern: /\bvwl\b|\beconomics\b|\bmakro/i, tag: 'economics' },
  { pattern: /\bgewerbe|steuer|finanzamt\b/i, tag: 'finance' },
  { pattern: /\bhardware[-_\s]?bias\b/i, tag: 'hardware-bias' },
  { pattern: /\bsecurity\b|\bbearer\b|\boauth\b/i, tag: 'security' },
];

export function getMaxTags(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.MEMORY_MAX_TAGS || '', 10);
  return Number.isFinite(parsed) ? Math.min(32, Math.max(1, parsed)) : DEFAULT_MAX_TAGS;
}

export function isChangelogContent(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (/^change[_-]?log\s*:/i.test(trimmed)) return true;
  if (
    /^(?:Modified|Updated|Fixed|Added|Implemented|Created|Removed|Replaced|Refactored|Moved|Renamed)\s+(?:[A-Za-z0-9_./\\-]+\.(?:ts|js|mjs|cjs|py|rs|wgsl|json|toml|md|yml|yaml|sh|bat|css|html|tsx|jsx)\b|C:\\|\/|~\/|`)/
      .test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function stripMarkdownAndPaths(text: string): string {
  if (!text) return '';
  return text
    // Remove fenced code blocks
    .replace(/```[\s\S]*?```/g, ' ')
    // Remove inline code spans
    .replace(/`[^`]+`/g, ' ')
    // Remove URLs
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    // Remove Windows paths (C:\... or C:/...)
    .replace(/\b[A-Za-z]:[\\/][^\s,;)]+/g, ' ')
    // Remove Unix/tilde absolute or multi-segment file paths
    .replace(/(?:~\/|\/[A-Za-z0-9._-]+\/)[^\s,;)]+/g, ' ')
    .replace(/\b[A-Za-z0-9_-]+\/[A-Za-z0-9._/-]+/g, ' ')
    // Remove CLI flags (--foo-bar)
    .replace(/(?:^|\s)--?[A-Za-z0-9_-]+/g, ' ')
    // Collapse whitespace
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeTag(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let t = raw.trim().normalize('NFC');
  if (!t) return null;

  // Reject broken hyphen fragments BEFORE stripping (e.g. "higher-", "CMA-", "build-")
  if (t.endsWith('-') || t.startsWith('-')) return null;

  // Reject unbalanced parens/brackets/braces/quotes (e.g. "(INTEL", "(UHD", "data)", '"foo')
  const hasUnbalanced = (open: string, close: string) =>
    (t.includes(open) && !t.includes(close)) || (!t.includes(open) && t.includes(close));
  if (hasUnbalanced('(', ')') || hasUnbalanced('[', ']') || hasUnbalanced('{', '}')) return null;
  const dqCount = (t.match(/"/g) || []).length;
  const sqCount = (t.match(/'/g) || []).length;
  if (dqCount % 2 !== 0 || sqCount % 2 !== 0) return null;

  if (/[()\[\]{}<>`"'\\;,!?&|=$@#%^*~]/.test(t.replace(/^[`"'*_]+|[`"'*_]+$/g, ''))) return null;

  // Strip surrounding quotes/markdown emphasis only
  t = t.replace(/^[`"'*_]+/, '').replace(/[`"'*_:;,.!?/]+$/, '').trim();
  if (!t || t.endsWith('-') || t.startsWith('-')) return null;
  if (t.includes('://') || t.includes('/')) return null;

  // Reject multi-word whitespace phrases starting with stopwords/lead-blocklist (e.g. "is Kepler", "key Rust")
  if (/\s/.test(t)) {
    const words = t.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length > 2) return null;
    if (TAG_STOPWORDS.has(words[0]) || ENTITY_LEAD_BLOCKLIST.has(words[0])) return null;
  }

  // Preserve explicit caller namespace (e.g. source:antigravity, topic:münchen) if clean.
  // Re-normalize NFC after lowercasing; combining marks without NFC precomposition
  // (e.g., Turkish dotted İ -> i\u0307 or Indic \p{Mn}/\p{Mc}) stay excluded to block Zalgo spam.
  let normalized = t.toLowerCase().normalize('NFC');
  if (normalized.includes(':')) {
    const parts = normalized.split(':');
    if (parts.length !== 2) return null;
    const ns = parts[0].replace(/[^\p{L}0-9_-]/gu, '').replace(/_+/g, '-').replace(/^-+|-+$/g, '');
    const val = parts[1].replace(/\s+/g, '-').replace(/[^\p{L}0-9._-]/gu, '').replace(/_+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (
      ns.length < 2 || val.length < 2 || ns.length + val.length + 1 > 32 ||
      !/^[\p{L}0-9](?:[\p{L}0-9-]*[\p{L}0-9])?$/u.test(ns) ||
      !/^[\p{L}0-9](?:[\p{L}0-9._-]*[\p{L}0-9])?$/u.test(val)
    ) return null;
    return `${ns}:${val}`;
  }

  // Collapse whitespace and underscores to single hyphens
  normalized = normalized
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (TAG_ALIASES[normalized]) {
    normalized = TAG_ALIASES[normalized];
  }

  // Length & strict slug charset check
  if (normalized.length < 2 || normalized.length > 32) return null;
  if (!/^[\p{L}0-9][\p{L}0-9._-]{0,30}[\p{L}0-9]$/u.test(normalized)) return null;

  // Reject pure numbers, versions (e.g. 2.2.0, 2026), or hex hashes
  if (/^\d+(?:\.\d+)*$/.test(normalized)) return null;
  if (/^[0-9a-f]{7,}$/.test(normalized)) return null;

  // Reject multi-word noisy phrases (> 2 hyphen segments unless known alias/domain)
  if (normalized.split('-').length > 3) return null;

  if (TAG_STOPWORDS.has(normalized)) return null;

  return normalized;
}

export function sanitizeTags(rawTags: unknown, maxTags = getMaxTags()): string[] {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const clean = sanitizeTag(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxTags) break;
  }
  return out;
}

export function extractFallbackTags(
  text: string,
  existingTags: string[],
  maxTags = getMaxTags(),
): string[] {
  const result = [...existingTags];
  const seen = new Set(result);

  const add = (candidate: string | null) => {
    if (!candidate || seen.has(candidate) || result.length >= maxTags) return;
    seen.add(candidate);
    result.push(candidate);
  };

  // Always ensure changelog tag is present on routine changelog text (even if >=3 caller tags)
  if (isChangelogContent(text) && !seen.has('change-log')) {
    if (result.length >= maxTags) {
      result[result.length - 1] = 'change-log';
    } else {
      result.push('change-log');
    }
    seen.add('change-log');
  }

  // Respect caller-supplied tags: skip auto-tag padding when caller already supplied >= 3 clean tags
  if (existingTags.length >= MIN_CALLER_TAGS_SKIP_AUTO) {
    return result.slice(0, maxTags);
  }

  // 1. Canonical domain/project keyword matches
  for (const { pattern, tag } of DOMAIN_KEYWORDS) {
    if (result.length >= maxTags) break;
    if (pattern.test(text)) add(tag);
  }

  const cleanedText = stripMarkdownAndPaths(text).normalize('NFC');

  // 2. Clean acronyms from stripped text (up to MIN_AUTO_TAGS)
  if (result.length < MIN_AUTO_TAGS) {
    const acronymMatches = cleanedText.matchAll(/(?<![\p{L}\p{N}_])(\p{Lu}[\p{Lu}0-9]{1,7})(?![\p{L}\p{N}_])/gu);
    for (const m of acronymMatches) {
      if (result.length >= MIN_AUTO_TAGS) break;
      const clean = sanitizeTag(m[1]);
      if (clean) add(clean);
    }
  }

  // 3. Clean TitleCase proper nouns/compounds from stripped text (up to MIN_AUTO_TAGS)
  if (result.length < MIN_AUTO_TAGS) {
    const nounMatches = cleanedText.matchAll(
      /(?<![\p{L}\p{N}_])(\p{Lu}[\p{L}0-9]{2,24}(?:-[\p{L}0-9]{2,15})?)(?![\p{L}\p{N}_])/gu,
    );
    for (const m of nounMatches) {
      if (result.length >= MIN_AUTO_TAGS) break;
      const clean = sanitizeTag(m[1]);
      if (clean) add(clean);
    }
  }

  return result.slice(0, maxTags);
}

export function isCleanEntityName(rawName: string): boolean {
  if (typeof rawName !== 'string') return false;
  const name = rawName.trim().normalize('NFC');
  if (name.length < 2 || name.length > 40) return false;

  // Allow C++ / C# explicitly while rejecting unbalanced/code/markdown/punctuation fragments.
  // Internal apostrophes (e.g. "Kepler's", "Kepler’s", "O'Reilly", "L’Équipe") are allowed when followed by a letter;
  // leading/trailing quotes are rejected.
  if (/^['‘’‚]|['‘’‚]$/.test(name)) return false;
  if (/['’](?!\p{L})/u.test(name)) return false;
  if (/[()\[\]{}<>`"„“”\\;,!?&|=$@%^*~/:]/.test(name)) return false;
  if (!/^\p{L}(?:[\p{L}0-9 ._'\u2019-]{0,38}[\p{L}0-9]|[+#]{1,2})$/u.test(name)) return false;

  // Reject pure numbers or versions
  if (/^\d+(?:\.\d+)*$/.test(name)) return false;

  const words = name.split(/\s+/);
  if (words.length > 4) return false;

  const firstLower = words[0].toLowerCase();
  if (ENTITY_LEAD_BLOCKLIST.has(firstLower)) return false;

  if (words.length === 1 && TAG_STOPWORDS.has(firstLower)) return false;

  return true;
}

/**
 * High-precision predicate for read-time filtering of legacy/persisted entities.
 * Rejects provably corrupt NLP surface fragments while preserving valid manual
 * technical names such as `Buffer: firm_wages_lo_buffer`, `Shader: Production`,
 * `C++`, `C#`, `.NET`, `@scope/pkg`, `b2b_logistics.wgsl`, and `UTF-8`.
 */
export function isCorruptEntityName(rawName: string): boolean {
  if (typeof rawName !== 'string') return true;
  const name = rawName.trim().normalize('NFC');
  if (name.length < 2 || name.length > 80) return true;

  // Double quotes (straight or typographic) or backticks anywhere (e.g. `"Running ANOVA`, `„München`, `` `jules- ``)
  if (/["`„“”]/.test(name)) return true;

  // Leading or trailing straight/curly single quote (preserving internal apostrophes like `Kepler's`, `L’Équipe`)
  if (/^['‘’‚]|['‘’‚]$/.test(name)) return true;

  // Leading hyphen or slash fragments (e.g. `- Multiple Choice`, `/api/health/live`)
  if (name.startsWith('-') || name.startsWith('/')) return true;

  // Trailing punctuation artifacts (e.g. `API-`, `IO;`, `high-`, `API:`, `2026)`)
  if (/[-:;.,!?]$/.test(name)) return true;

  // Completely wrapped in outer parens/brackets (e.g. `(BLE)`, `[GPU]`, `(WGSL)`)
  if (/^\(.*\)$/.test(name) || /^\[.*\]$/.test(name) || /^\{.*\}$/.test(name)) return true;

  // Unbalanced parentheses, brackets, or braces (e.g. `(UHD`, `(SWMR`, `BASE)`, `2026)`)
  const isUnbalanced = (open: string, close: string) => {
    let depth = 0;
    for (const ch of name) {
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth < 0) return true;
      }
    }
    return depth !== 0;
  };
  if (isUnbalanced('(', ')') || isUnbalanced('[', ']') || isUnbalanced('{', '}')) return true;

  // Purely numeric or bare version strings (e.g. `100`, `2026`, `22823`)
  if (/^\d+(?:\.\d+)*$/.test(name)) return true;

  // Broken fallback project phrases (e.g. `Project is`, `Operation the`)
  if (/^(?:Project|Operation|Initiative)\s+(?:is|was|are|were|has|have|had|will|can|should|the|a|an|in|on|to|for|of|with)\b/i.test(name)) {
    return true;
  }

  return false;
}

/**
 * Canonical Stage-0 sanitizer for auto-extracted NLP entity candidates.
 * Strips outer wrappers and trailing noise before dedup, tagging, embedding, or DB insert.
 */
export function sanitizeExtractedEntity(rawName: string): string | null {
  if (typeof rawName !== 'string') return null;
  let cleaned = rawName.trim().normalize('NFC');
  if (!cleaned) return null;

  // Strip balanced outer quotes/parens/brackets/markdown emphasis
  for (let i = 0; i < 2; i++) {
    if (
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
      (cleaned.startsWith('„') && cleaned.endsWith('“')) ||
      (cleaned.startsWith('“') && cleaned.endsWith('”')) ||
      (cleaned.startsWith('‘') && cleaned.endsWith('’')) ||
      (cleaned.startsWith('‚') && cleaned.endsWith('‘')) ||
      (cleaned.startsWith('«') && cleaned.endsWith('»')) ||
      (cleaned.startsWith('(') && cleaned.endsWith(')')) ||
      (cleaned.startsWith('[') && cleaned.endsWith(']')) ||
      (cleaned.startsWith('`') && cleaned.endsWith('`'))
    ) {
      cleaned = cleaned.slice(1, -1).trim();
    }
  }

  // Strip leading quote/bracket/bullet noise and trailing punctuation (preserving C++ / C#)
  cleaned = cleaned
    .replace(/^[`"'„“”‘’‚«»*_([{]+/, '')
    .replace(/[-:;.,!?`"'„“”‘’‚«»*_)\]}]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || isCorruptEntityName(cleaned) || !isCleanEntityName(cleaned)) {
    return null;
  }
  return cleaned;
}
