/**
 * Utility functions for parsing YouTube's human-readable metadata strings
 * into machine-usable numbers.
 */

const SUFFIX_MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  m: 1_000_000,
  b: 1_000_000_000,
  t: 1_000_000_000_000,
};

const UNIT_TO_HOURS: Record<string, number> = {
  second: 1 / 3600,
  sec: 1 / 3600,
  s: 1 / 3600,
  minute: 1 / 60,
  min: 1 / 60,
  m: 1 / 60,
  hour: 1,
  hr: 1,
  h: 1,
  day: 24,
  d: 24,
  week: 24 * 7,
  wk: 24 * 7,
  w: 24 * 7,
  month: 24 * 30,
  mo: 24 * 30,
  year: 24 * 365,
  yr: 24 * 365,
  y: 24 * 365,
};

/**
 * Safely extract display text from YouTube's various text container formats:
 * - plain string
 * - `{ simpleText: string }`
 * - `{ content: string }` (lockupViewModel / newer view models)
 * - `{ runs: Array<{ text?: string }> }`
 * - optionally `{ accessibility: { accessibilityData: { label?: string } } }`
 */
export function getText(value: unknown, includeAccessibility = false): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';

  const obj = value as Record<string, unknown>;
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (typeof obj.content === 'string') return obj.content.trim();

  if (Array.isArray(obj.runs)) {
    const joined = obj.runs
      .map((run) => (run && typeof run === 'object' && typeof (run as Record<string, unknown>).text === 'string'
        ? (run as Record<string, unknown>).text as string
        : ''))
      .join('')
      .trim();
    if (joined) return joined;
  }

  if (includeAccessibility) {
    const a11y = obj.accessibility as Record<string, unknown> | undefined;
    const data = a11y?.accessibilityData as Record<string, unknown> | undefined;
    if (typeof data?.label === 'string') return data.label.trim();
  }

  return '';
}

/**
 * Extract a numeric value from a view count string like "1,234,567 views",
 * "10K views", "1.2M views", "1.5T views", or "No views".
 * Returns null when the view count cannot be reliably determined.
 */
export function parseViewCountNullable(text: string | undefined): number | null {
  if (!text) return null;

  const normalized = text
    .replace(/[\u00a0\u202f\u2009]/g, ' ')
    .toLowerCase()
    .trim();

  if (!normalized) return null;
  if (/\bno\s+views?\b/.test(normalized)) return 0;

  // Reject pure time/live-unrelated strings (prevents "2 months ago" parsing as 2 views)
  if (
    (/\b(scheduled|upcoming|premiere[sd]?)\b/.test(normalized) ||
      /\b(ago|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/.test(normalized)) &&
    !/\b(views?|watching)\b/.test(normalized)
  ) {
    return null;
  }

  // Strip common view labels and separators around the numeric token
  const cleaned = normalized
    .replace(/\b(views?|watching(\s+now)?|streamed|premiered|ago)\b/gi, ' ')
    .replace(/[•·|]/g, ' ')
    .trim();

  if (!cleaned) return null;

  // Prefer explicit suffixed numbers: "1.2K", "1,2M", "3.4B", "1.5T"
  const suffixMatch = cleaned.match(/(?:^|\s)([\d]+(?:[.,][\d]+)?)\s*([kmbt])(?:\b|$)/i);
  if (suffixMatch) {
    const numStr = suffixMatch[1].replace(',', '.');
    const num = parseFloat(numStr);
    const suffix = suffixMatch[2].toLowerCase();
    const multiplier = SUFFIX_MULTIPLIERS[suffix];
    if (!Number.isNaN(num) && multiplier) {
      return Math.round(num * multiplier);
    }
  }

  // Plain numbers with optional thousand separators ("1,234,567", "1.234.567", "1 234 567")
  const plainMatch = cleaned.match(/(?:^|\s)(\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:\s|$)/);
  if (plainMatch) {
    const digitsOnly = plainMatch[1].replace(/[.,\s]/g, '');
    const parsed = parseInt(digitsOnly, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }

  return null;
}

/**
 * Parse a view count string into a raw number (returns 0 when unknown).
 * Prefer `parseViewCountNullable()` when callers need to distinguish unknown from 0.
 */
export function parseViewCount(text: string | undefined): number {
  return parseViewCountNullable(text) ?? 0;
}

/**
 * Parse an ISO timestamp or epoch string/number into hours elapsed since then.
 * Returns null if invalid or in the future.
 */
export function parsePublishedTimestamp(value: unknown, nowMs = Date.now()): number | null {
  if (value === null || value === undefined) return null;

  let tsMs = NaN;
  if (typeof value === 'number' && Number.isFinite(value)) {
    tsMs = value > 1e12 ? value : value * 1000;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    tsMs = Date.parse(trimmed);
  }

  if (Number.isNaN(tsMs)) return null;
  const diffHours = (nowMs - tsMs) / (1000 * 60 * 60);
  if (diffHours < 0) return null;
  return diffHours === 0 ? 1 / 60 : diffHours;
}

function amountAndUnitToHours(amount: number, rawUnit: string): number | null {
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = rawUnit.toLowerCase().replace(/s$/, '');
  const factor = UNIT_TO_HOURS[unit];
  if (!factor) return null;
  const hours = amount * factor;
  return hours === 0 ? 1 / 60 : hours;
}

/**
 * Parse a relative time string like "2 hours ago", "Streamed 3 days ago",
 * "3h ago", "1mo ago", or common localized equivalents into hours elapsed.
 *
 * Returns null if the text is missing, represents an active/upcoming stream,
 * or cannot be parsed — callers MUST handle null explicitly rather than
 * treating it as Infinity.
 */
export function parsePublishedAgo(text: string | undefined): number | null {
  if (!text) return null;

  const cleaned = text
    .replace(/[\u00a0\u202f\u2009]/g, ' ')
    .toLowerCase()
    .replace(/[•·|]/g, ' ')
    .trim();

  if (!cleaned) return null;

  // Live / upcoming videos do not have a valid elapsed age
  if (/\b(live\s*now|watching\s*now|scheduled|upcoming|premieres?)\b/.test(cleaned)) {
    return null;
  }

  // Immediate / special relative English strings
  if (
    cleaned.includes('just now') ||
    cleaned.includes('moments ago') ||
    cleaned.includes('less than a minute ago') ||
    cleaned.includes('a moment ago')
  ) {
    return 1 / 60;
  }
  if (/\byesterday\b/.test(cleaned)) {
    return 24;
  }

  // Standard & abbreviated English patterns (handles "Streamed live 2 hours ago", "3d ago", "1mo ago", etc.)
  const enMatch = cleaned.match(
    /(\d+)\s*(second|sec|minute|min|hour|hr|day|week|wk|month|mo|year|yr|s|m|h|d|w|y)s?\s*ago\b/
  );
  if (enMatch) {
    const unit = enMatch[2];
    // Disambiguate single-letter 'm' (minute) — 'mo' is matched earlier by alternation order
    return amountAndUnitToHours(parseInt(enMatch[1], 10), unit);
  }

  // Common English "a/an <unit> ago"
  const anMatch = cleaned.match(/\b(?:a|an)\s*(second|minute|hour|day|week|month|year)\s*ago\b/);
  if (anMatch) {
    return amountAndUnitToHours(1, anMatch[1]);
  }

  // Bare abbreviated forms used inside compact lockup metadata ("2h", "3d", "1mo", "4w")
  const compactMatch = cleaned.match(/^(?:streamed\s+|premiered\s+)?(\d+)\s*(mo|yr|wk|hr|min|sec|y|w|d|h|m|s)$/);
  if (compactMatch) {
    return amountAndUnitToHours(parseInt(compactMatch[1], 10), compactMatch[2]);
  }

  // Common localized YouTube formats (ES / PT / FR / DE)
  const esPtMatch = cleaned.match(
    /(?:hace|há)\s+(\d+)\s*(segundo|seg|minuto|min|hora|día|dia|semana|mes|mês|año|ano)s?/
  );
  if (esPtMatch) {
    const map: Record<string, string> = {
      segundo: 'second', seg: 'second',
      minuto: 'minute', min: 'minute',
      hora: 'hour',
      'día': 'day', dia: 'day',
      semana: 'week',
      mes: 'month', 'mês': 'month',
      'año': 'year', ano: 'year',
    };
    const mapped = map[esPtMatch[2]];
    if (mapped) return amountAndUnitToHours(parseInt(esPtMatch[1], 10), mapped);
  }

  const frMatch = cleaned.match(
    /il y a\s+(\d+)\s*(seconde|minute|heure|jour|semaine|mois|an)s?/
  );
  if (frMatch) {
    const map: Record<string, string> = {
      seconde: 'second',
      minute: 'minute',
      heure: 'hour',
      jour: 'day',
      semaine: 'week',
      mois: 'month',
      an: 'year',
    };
    const mapped = map[frMatch[2]];
    if (mapped) return amountAndUnitToHours(parseInt(frMatch[1], 10), mapped);
  }

  const deMatch = cleaned.match(
    /vor\s+(\d+)\s*(sekunde|minute|stunde|tag|woche|monat|jahr)(?:n|en|e)?/
  );
  if (deMatch) {
    const map: Record<string, string> = {
      sekunde: 'second',
      minute: 'minute',
      stunde: 'hour',
      tag: 'day',
      woche: 'week',
      monat: 'month',
      jahr: 'year',
    };
    const mapped = map[deMatch[2]];
    if (mapped) return amountAndUnitToHours(parseInt(deMatch[1], 10), mapped);
  }

  return null;
}

/**
 * Calculate view velocity: views per hour since publication.
 * Returns null if viewCount or age is unknown/non-positive — callers should
 * treat null as "velocity cannot be determined" (conservative: keep the video).
 */
export function calculateViewVelocity(viewCount: number | null, hoursAgo: number | null): number | null {
  if (viewCount === null || hoursAgo === null || hoursAgo <= 0) return null;
  if (!Number.isFinite(viewCount) || !Number.isFinite(hoursAgo)) return null;
  return Math.round(viewCount / hoursAgo);
}

/**
 * Extract the video title from a VideoRenderer
 */
export function extractTitle(renderer: {
  title?: unknown;
  headline?: unknown;
}): string {
  return (
    getText(renderer.title, true) ||
    getText(renderer.headline, true) ||
    ''
  );
}

/**
 * Extract channel name from a VideoRenderer (or raw renderer record)
 */
export function extractChannelName(renderer: {
  longBylineText?: unknown;
  shortBylineText?: unknown;
  ownerText?: unknown;
}): string {
  for (const field of [renderer.longBylineText, renderer.shortBylineText, renderer.ownerText]) {
    const obj = field && typeof field === 'object' ? (field as Record<string, unknown>) : undefined;
    const runs = Array.isArray(obj?.runs) ? obj.runs : undefined;
    const first = runs?.[0] && typeof runs[0] === 'object' ? (runs[0] as Record<string, unknown>) : undefined;
    if (typeof first?.text === 'string' && first.text.trim()) {
      return first.text.trim();
    }
  }
  return '';
}

/**
 * Extract channel ID from a VideoRenderer (or raw renderer record).
 * Falls back to channelThumbnailSupportedRenderers / avatar endpoint for
 * collaborative videos whose byline text lacks a direct browseEndpoint.
 */
export function extractChannelId(renderer: {
  longBylineText?: unknown;
  shortBylineText?: unknown;
  ownerText?: unknown;
  channelThumbnailSupportedRenderers?: unknown;
  avatar?: unknown;
}): string {
  for (const field of [renderer.longBylineText, renderer.shortBylineText, renderer.ownerText]) {
    const obj = field && typeof field === 'object' ? (field as Record<string, unknown>) : undefined;
    const runs = Array.isArray(obj?.runs) ? obj.runs : undefined;
    const first = runs?.[0] && typeof runs[0] === 'object' ? (runs[0] as Record<string, unknown>) : undefined;
    const nav = first?.navigationEndpoint && typeof first.navigationEndpoint === 'object'
      ? (first.navigationEndpoint as Record<string, unknown>)
      : undefined;
    const browse = nav?.browseEndpoint && typeof nav.browseEndpoint === 'object'
      ? (nav.browseEndpoint as Record<string, unknown>)
      : undefined;
    if (typeof browse?.browseId === 'string' && browse.browseId) {
      return browse.browseId;
    }
  }

  // Fallback: channelThumbnailSupportedRenderers -> channelThumbnailWithLinkRenderer
  const thumbSupport = renderer.channelThumbnailSupportedRenderers && typeof renderer.channelThumbnailSupportedRenderers === 'object'
    ? (renderer.channelThumbnailSupportedRenderers as Record<string, unknown>)
    : undefined;
  const thumbLink = thumbSupport?.channelThumbnailWithLinkRenderer && typeof thumbSupport.channelThumbnailWithLinkRenderer === 'object'
    ? (thumbSupport.channelThumbnailWithLinkRenderer as Record<string, unknown>)
    : undefined;
  const thumbNav = thumbLink?.navigationEndpoint && typeof thumbLink.navigationEndpoint === 'object'
    ? (thumbLink.navigationEndpoint as Record<string, unknown>)
    : undefined;
  const thumbBrowse = thumbNav?.browseEndpoint && typeof thumbNav.browseEndpoint === 'object'
    ? (thumbNav.browseEndpoint as Record<string, unknown>)
    : undefined;
  if (typeof thumbBrowse?.browseId === 'string' && thumbBrowse.browseId) {
    return thumbBrowse.browseId;
  }

  // Fallback: avatar -> decoratedAvatarViewModel -> rendererContext -> commandContext -> onTap -> innertubeCommand
  const avatar = renderer.avatar && typeof renderer.avatar === 'object'
    ? (renderer.avatar as Record<string, unknown>)
    : undefined;
  const decAvatar = avatar?.decoratedAvatarViewModel && typeof avatar.decoratedAvatarViewModel === 'object'
    ? (avatar.decoratedAvatarViewModel as Record<string, unknown>)
    : undefined;
  const rCtx = decAvatar?.rendererContext && typeof decAvatar.rendererContext === 'object'
    ? (decAvatar.rendererContext as Record<string, unknown>)
    : undefined;
  const cCtx = rCtx?.commandContext && typeof rCtx.commandContext === 'object'
    ? (rCtx.commandContext as Record<string, unknown>)
    : undefined;
  const onTap = cCtx?.onTap && typeof cCtx.onTap === 'object'
    ? (cCtx.onTap as Record<string, unknown>)
    : undefined;
  const cmd = onTap?.innertubeCommand && typeof onTap.innertubeCommand === 'object'
    ? (onTap.innertubeCommand as Record<string, unknown>)
    : undefined;
  const avBrowse = cmd?.browseEndpoint && typeof cmd.browseEndpoint === 'object'
    ? (cmd.browseEndpoint as Record<string, unknown>)
    : undefined;
  if (typeof avBrowse?.browseId === 'string' && avBrowse.browseId) {
    return avBrowse.browseId;
  }

  return '';
}

/**
 * Extract channel handle (e.g. "@veritasium") from a renderer if available.
 */
export function extractChannelHandle(renderer: {
  longBylineText?: unknown;
  shortBylineText?: unknown;
  ownerText?: unknown;
}): string {
  for (const field of [renderer.longBylineText, renderer.shortBylineText, renderer.ownerText]) {
    const obj = field && typeof field === 'object' ? (field as Record<string, unknown>) : undefined;
    const runs = Array.isArray(obj?.runs) ? obj.runs : undefined;
    const first = runs?.[0] && typeof runs[0] === 'object' ? (runs[0] as Record<string, unknown>) : undefined;
    const nav = first?.navigationEndpoint && typeof first.navigationEndpoint === 'object'
      ? (first.navigationEndpoint as Record<string, unknown>)
      : undefined;
    const browse = nav?.browseEndpoint && typeof nav.browseEndpoint === 'object'
      ? (nav.browseEndpoint as Record<string, unknown>)
      : undefined;
    const cmdMeta = nav?.commandMetadata && typeof nav.commandMetadata === 'object'
      ? (nav.commandMetadata as Record<string, unknown>)
      : undefined;
    const webCmd = cmdMeta?.webCommandMetadata && typeof cmdMeta.webCommandMetadata === 'object'
      ? (cmdMeta.webCommandMetadata as Record<string, unknown>)
      : undefined;
    const rawUrl =
      (typeof browse?.canonicalBaseUrl === 'string' ? browse.canonicalBaseUrl : '') ||
      (typeof webCmd?.url === 'string' ? webCmd.url : '');
    const match = rawUrl.match(/\/(@[^/?#]+)/);
    if (match) return match[1];
  }
  return '';
}

/**
 * Extract view count text from a VideoRenderer
 */
export function extractViewCountText(renderer: {
  viewCountText?: unknown;
  shortViewCountText?: unknown;
}): string {
  return (
    getText(renderer.viewCountText) ||
    getText(renderer.shortViewCountText) ||
    ''
  );
}

/**
 * Extract published time text from a VideoRenderer, checking both simpleText and runs.
 */
export function extractPublishedTimeText(renderer: {
  publishedTimeText?: unknown;
}): string {
  return getText(renderer.publishedTimeText);
}
