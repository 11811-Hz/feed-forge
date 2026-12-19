/**
 * Video Candidate Discovery & Normalization
 *
 * Detects and normalizes YouTube video renderers from API JSON regardless of
 * nesting depth or renderer variant (classic renderers + modern viewModels).
 */

import type { VideoCandidate } from './types';
import {
  calculateViewVelocity,
  extractChannelHandle,
  extractChannelId,
  extractChannelName,
  extractPublishedTimeText,
  extractTitle,
  extractViewCountText,
  getText,
  parsePublishedAgo,
  parsePublishedTimestamp,
  parseViewCountNullable,
} from './parsers';

/** Known top-level / richItem.content renderer keys representing filterable videos */
export const KNOWN_VIDEO_RENDERER_KEYS = new Set<string>([
  'videoRenderer',
  'compactVideoRenderer',
  'gridVideoRenderer',
  'playlistVideoRenderer',
  'reelItemRenderer',
  'lockupViewModel',
  'shortsLockupViewModel',
]);

/** Keys that look like non-video containers/metadata and shouldn't be flagged as unknown video renderers */
const IGNORED_UNKNOWN_KEYS = new Set<string>([
  'continuationItemRenderer',
  'richSectionRenderer',
  'shelfRenderer',
  'richShelfRenderer',
  'itemSectionRenderer',
  'adSlotRenderer',
  'promotedSparklesWebRenderer',
  'promotedVideoRenderer',
  'displayAdRenderer',
  'bannerPromoRenderer',
  'statementBannerRenderer',
  'brandVideoSingletonRenderer',
  'feedEntryRenderer',
  'chipCloudRenderer',
  'feedFilterChipBarRenderer',
  'messageRenderer',
  'showingResultsForRenderer',
  'didYouMeanRenderer',
  'channelRenderer',
  'playlistRenderer',
  'compactPlaylistRenderer',
  'radioRenderer',
  'compactRadioRenderer',
  'videoPrimaryInfoRenderer',
  'videoSecondaryInfoRenderer',
  'videoOwnerRenderer',
  'metadataRowContainerRenderer',
  'playerOverlayVideoDetailsRenderer',
  'reelPlayerOverlayRenderer',
  'endScreenVideoRenderer',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract videoId from a navigation URL such as "/watch?v=abc" or "/shorts/abc".
 */
export function extractVideoIdFromUrl(url: string | undefined): string {
  if (!url) return '';
  const watchMatch = url.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (watchMatch) return watchMatch[1];
  const shortsMatch = url.match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
  if (shortsMatch) return shortsMatch[1];
  return '';
}

/**
 * Extract channel ID or handle from a navigation URL or endpoint object.
 */
function extractChannelIdentityFromEndpoint(endpoint: unknown): { channelId: string; channelHandle: string } {
  if (!isRecord(endpoint)) return { channelId: '', channelHandle: '' };

  const browse = isRecord(endpoint.browseEndpoint) ? endpoint.browseEndpoint : undefined;
  const cmdMeta = isRecord(endpoint.commandMetadata) ? endpoint.commandMetadata : undefined;
  const webCmd = isRecord(cmdMeta?.webCommandMetadata) ? cmdMeta.webCommandMetadata : undefined;

  let channelId = typeof browse?.browseId === 'string' && browse.browseId.startsWith('UC')
    ? browse.browseId
    : '';
  let channelHandle = '';

  const candidateUrls: string[] = [];
  if (typeof browse?.canonicalBaseUrl === 'string') candidateUrls.push(browse.canonicalBaseUrl);
  if (typeof webCmd?.url === 'string') candidateUrls.push(webCmd.url);

  for (const url of candidateUrls) {
    if (!channelId) {
      const idMatch = url.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
      if (idMatch) channelId = idMatch[1];
    }
    if (!channelHandle) {
      const handleMatch = url.match(/\/(@[^/?#]+)/);
      if (handleMatch) channelHandle = handleMatch[1];
    }
  }

  return { channelId, channelHandle };
}

/**
 * Normalize a classic YouTube video renderer (`videoRenderer`, `compactVideoRenderer`,
 * `gridVideoRenderer`, `playlistVideoRenderer`, `reelItemRenderer`).
 */
function normalizeClassicRenderer(
  renderer: Record<string, unknown>,
  rendererType: string,
  path: string
): VideoCandidate | null {
  const navEndpoint = isRecord(renderer.navigationEndpoint) ? renderer.navigationEndpoint : undefined;
  const cmdMeta = isRecord(navEndpoint?.commandMetadata) ? navEndpoint.commandMetadata : undefined;
  const webCmd = isRecord(cmdMeta?.webCommandMetadata) ? cmdMeta.webCommandMetadata : undefined;
  const videoId =
    (typeof renderer.videoId === 'string' ? renderer.videoId : '') ||
    extractVideoIdFromUrl(typeof webCmd?.url === 'string' ? webCmd.url : undefined);

  const title = extractTitle(renderer);
  const channelName = extractChannelName(renderer);
  const channelId = extractChannelId(renderer);
  const channelHandle = extractChannelHandle(renderer);
  const viewCountText = extractViewCountText(renderer);
  const viewCount = parseViewCountNullable(viewCountText);
  const publishedTimeText = extractPublishedTimeText(renderer);

  // Prefer structured timestamp fields when present, otherwise parse relative text
  const microformat = isRecord(renderer.microformat) ? renderer.microformat : undefined;
  const microRenderer = isRecord(microformat?.playerMicroformatRenderer)
    ? microformat.playerMicroformatRenderer
    : undefined;

  const hoursAgo =
    parsePublishedTimestamp(renderer.publishDate ?? renderer.publishedTimestamp ?? microRenderer?.publishDate) ??
    parsePublishedAgo(publishedTimeText);

  const viewVelocity = calculateViewVelocity(viewCount, hoursAgo);

  // Must have at least a videoId or title to be treated as a candidate
  if (!videoId && !title) return null;

  return {
    videoId,
    title,
    channelName,
    channelId,
    channelHandle,
    viewCountText,
    viewCount,
    publishedTimeText,
    hoursAgo,
    viewVelocity,
    rendererType,
    path,
    raw: renderer,
  };
}

/**
 * Try to extract channel metadata + view count + published time from a
 * `lockupViewModel` (YouTube's modern card structure used across Home & Watch Next).
 */
function normalizeLockupViewModel(
  model: Record<string, unknown>,
  path: string
): VideoCandidate | null {
  // Skip playlist/channel lockups — only filter video lockups
  const contentType = typeof model.contentType === 'string' ? model.contentType : '';
  if (contentType && contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO' && contentType !== 'LOCKUP_CONTENT_TYPE_SHORT') {
    return null;
  }

  const contentId = typeof model.contentId === 'string' ? model.contentId : '';
  const rendererContext = isRecord(model.rendererContext) ? model.rendererContext : undefined;
  const commandContext = isRecord(rendererContext?.commandContext) ? rendererContext.commandContext : undefined;
  const onTap = isRecord(commandContext?.onTap) ? commandContext.onTap : undefined;
  const innertube = isRecord(onTap?.innertubeCommand) ? onTap.innertubeCommand : undefined;
  const watchEndpoint = isRecord(innertube?.watchEndpoint) ? innertube.watchEndpoint : undefined;
  const reelWatchEndpoint = isRecord(innertube?.reelWatchEndpoint) ? innertube.reelWatchEndpoint : undefined;

  const videoId =
    (typeof watchEndpoint?.videoId === 'string' ? watchEndpoint.videoId : '') ||
    (typeof reelWatchEndpoint?.videoId === 'string' ? reelWatchEndpoint.videoId : '') ||
    (contentId && /^[a-zA-Z0-9_-]{11}$/.test(contentId) ? contentId : '');

  const metadata = isRecord(model.metadata) ? model.metadata : undefined;
  const lockupMeta = isRecord(metadata?.lockupMetadataViewModel)
    ? metadata.lockupMetadataViewModel
    : undefined;

  const title = getText(lockupMeta?.title);

  // Extract channel link/id from avatar or metadata image endpoint
  let channelId = '';
  let channelHandle = '';
  let channelName = '';
  let viewCountText = '';
  let publishedTimeText = '';

  const image = isRecord(lockupMeta?.image) ? lockupMeta.image : undefined;
  const avatarView = isRecord(image?.decoratedAvatarViewModel)
    ? image.decoratedAvatarViewModel
    : undefined;
  const avatarCtx = isRecord(avatarView?.rendererContext) ? avatarView.rendererContext : undefined;
  const avatarTap = isRecord((avatarCtx?.commandContext as Record<string, unknown> | undefined)?.onTap)
    ? (avatarCtx?.commandContext as Record<string, unknown>).onTap as Record<string, unknown>
    : undefined;
  if (avatarTap?.innertubeCommand) {
    const idInfo = extractChannelIdentityFromEndpoint(avatarTap.innertubeCommand);
    channelId = idInfo.channelId;
    channelHandle = idInfo.channelHandle;
  }

  const contentMeta = isRecord((lockupMeta?.metadata as Record<string, unknown> | undefined)?.contentMetadataViewModel)
    ? (lockupMeta?.metadata as Record<string, unknown>).contentMetadataViewModel as Record<string, unknown>
    : undefined;
  const rows = Array.isArray(contentMeta?.metadataRows) ? contentMeta.metadataRows : [];

  const textParts: string[] = [];
  for (const row of rows) {
    if (!isRecord(row) || !Array.isArray(row.metadataParts)) continue;
    for (const part of row.metadataParts) {
      if (!isRecord(part)) continue;
      const partText = getText(part.text);
      if (!partText) continue;
      textParts.push(partText);

      // Check commandRuns inside the part text for channel endpoint
      const textObj = isRecord(part.text) ? part.text : undefined;
      const commandRuns = Array.isArray(textObj?.commandRuns) ? textObj.commandRuns : [];
      for (const cmdRun of commandRuns) {
        if (!isRecord(cmdRun)) continue;
        const onTapCmd = isRecord(cmdRun.onTap) ? cmdRun.onTap : undefined;
        if (onTapCmd?.innertubeCommand) {
          const idInfo = extractChannelIdentityFromEndpoint(onTapCmd.innertubeCommand);
          if (idInfo.channelId && !channelId) channelId = idInfo.channelId;
          if (idInfo.channelHandle && !channelHandle) channelHandle = idInfo.channelHandle;
          if (!channelName && (idInfo.channelId || idInfo.channelHandle)) {
            channelName = partText;
          }
        }
      }
    }
  }

  // Classify metadata parts when commandRuns didn't identify the channel
  for (const part of textParts) {
    if (!viewCountText && (/\b(views?|watching)\b/i.test(part) || /\bno\s+views?\b/i.test(part))) {
      viewCountText = part;
      continue;
    }
    if (!publishedTimeText && parsePublishedAgo(part) !== null) {
      publishedTimeText = part;
      continue;
    }
    if (!channelName && !/\b(views?|watching)\b/i.test(part) && parsePublishedAgo(part) === null) {
      channelName = part;
    }
  }

  // Fallback: inspect accessibility label for missing view/age info
  const a11yCtx = isRecord(rendererContext?.accessibilityContext)
    ? rendererContext.accessibilityContext
    : undefined;
  if ((!viewCountText || !publishedTimeText) && a11yCtx) {
    const label = typeof a11yCtx.label === 'string' ? a11yCtx.label : '';
    if (label) {
      if (!publishedTimeText && parsePublishedAgo(label) !== null) {
        publishedTimeText = label;
      }
      if (!viewCountText) {
        const viewMatch = label.match(/([\d.,]+\s*[kmbt]?\s*views?|no\s+views?)/i);
        if (viewMatch) viewCountText = viewMatch[1];
      }
    }
  }

  if (!videoId && !title) return null;

  const viewCount = parseViewCountNullable(viewCountText);
  const hoursAgo = parsePublishedAgo(publishedTimeText);
  const viewVelocity = calculateViewVelocity(viewCount, hoursAgo);

  return {
    videoId,
    title,
    channelName,
    channelId,
    channelHandle,
    viewCountText,
    viewCount,
    publishedTimeText,
    hoursAgo,
    viewVelocity,
    rendererType: 'lockupViewModel',
    path,
    raw: model,
  };
}

/**
 * Normalize a `shortsLockupViewModel` (YouTube's modern Shorts shelf/grid item).
 */
function normalizeShortsLockupViewModel(
  model: Record<string, unknown>,
  path: string
): VideoCandidate | null {
  const onTap = isRecord(model.onTap) ? model.onTap : undefined;
  const innertube = isRecord(onTap?.innertubeCommand) ? onTap.innertubeCommand : undefined;
  const reelEndpoint = isRecord(innertube?.reelWatchEndpoint) ? innertube.reelWatchEndpoint : undefined;
  const videoId = typeof reelEndpoint?.videoId === 'string' ? reelEndpoint.videoId : '';

  const overlayMeta = isRecord(model.overlayMetadata) ? model.overlayMetadata : undefined;
  const title =
    getText(overlayMeta?.primaryText) ||
    (typeof model.accessibilityText === 'string' ? model.accessibilityText : '');
  const viewCountText = getText(overlayMeta?.secondaryText);
  const viewCount = parseViewCountNullable(viewCountText);

  if (!videoId && !title) return null;

  return {
    videoId,
    title,
    channelName: '',
    channelId: '',
    channelHandle: '',
    viewCountText,
    viewCount,
    publishedTimeText: '',
    hoursAgo: null,
    viewVelocity: null,
    rendererType: 'shortsLockupViewModel',
    path,
    raw: model,
  };
}

/**
 * Normalize a known renderer payload given its renderer key name.
 */
export function normalizeRendererObject(
  rendererType: string,
  renderer: Record<string, unknown>,
  path: string
): VideoCandidate | null {
  if (rendererType === 'lockupViewModel') {
    return normalizeLockupViewModel(renderer, path);
  }
  if (rendererType === 'shortsLockupViewModel') {
    return normalizeShortsLockupViewModel(renderer, path);
  }
  return normalizeClassicRenderer(renderer, rendererType, path);
}

/**
 * Inspect an array item and extract a normalized VideoCandidate if it directly
 * wraps a known video renderer (including `richItemRenderer.content.<renderer>`).
 *
 * Returns null for non-video items (continuations, section containers, ads, etc.)
 * so the caller knows to keep the item and optionally recurse into it.
 */
export function extractCandidateFromItem(
  item: unknown,
  path: string
): VideoCandidate | null {
  if (!isRecord(item)) return null;

  // 1. Direct known renderer key on the item
  for (const key of KNOWN_VIDEO_RENDERER_KEYS) {
    if (key in item && isRecord(item[key])) {
      return normalizeRendererObject(key, item[key] as Record<string, unknown>, `${path}.${key}`);
    }
  }

  // 2. Wrapped inside richItemRenderer -> content -> <renderer>
  if (isRecord(item.richItemRenderer)) {
    const content = item.richItemRenderer.content;
    if (isRecord(content)) {
      for (const key of KNOWN_VIDEO_RENDERER_KEYS) {
        if (key in content && isRecord(content[key])) {
          return normalizeRendererObject(
            key,
            content[key] as Record<string, unknown>,
            `${path}.richItemRenderer.content.${key}`
          );
        }
      }
    }
  }

  // 3. Direct lockupViewModel wrapped inside gridShelf / item
  return null;
}

/**
 * Detect potential video-like renderer keys that are NOT in our known set,
 * for debug reporting when YouTube introduces new schemas.
 */
export function detectUnknownVideoRenderer(item: unknown, path: string): { key: string; path: string } | null {
  if (!isRecord(item)) return null;

  const containers: Array<{ obj: Record<string, unknown>; prefix: string }> = [
    { obj: item, prefix: path },
  ];

  if (isRecord(item.richItemRenderer) && isRecord(item.richItemRenderer.content)) {
    containers.push({
      obj: item.richItemRenderer.content as Record<string, unknown>,
      prefix: `${path}.richItemRenderer.content`,
    });
  }

  for (const { obj, prefix } of containers) {
    for (const key of Object.keys(obj)) {
      if (KNOWN_VIDEO_RENDERER_KEYS.has(key) || IGNORED_UNKNOWN_KEYS.has(key)) continue;
      if (!/(Renderer|ViewModel)$/.test(key)) continue;
      const val = obj[key];
      if (!isRecord(val)) continue;
      if (typeof val.videoId === 'string' || typeof val.contentId === 'string') {
        return { key, path: `${prefix}.${key}` };
      }
    }
  }

  return null;
}

/**
 * Helper to normalize a bare VideoRenderer object (used by legacy filter signatures).
 */
export function candidateFromVideoRenderer(renderer: Record<string, unknown>): VideoCandidate {
  return (
    normalizeClassicRenderer(renderer, 'videoRenderer', 'videoRenderer') ?? {
      videoId: typeof renderer.videoId === 'string' ? renderer.videoId : '',
      title: extractTitle(renderer),
      channelName: extractChannelName(renderer),
      channelId: extractChannelId(renderer),
      channelHandle: extractChannelHandle(renderer),
      viewCountText: extractViewCountText(renderer),
      viewCount: parseViewCountNullable(extractViewCountText(renderer)),
      publishedTimeText: extractPublishedTimeText(renderer),
      hoursAgo: parsePublishedAgo(extractPublishedTimeText(renderer)),
      viewVelocity: null,
      rendererType: 'videoRenderer',
      path: 'videoRenderer',
      raw: renderer,
    }
  );
}
