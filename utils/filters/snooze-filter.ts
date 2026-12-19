/**
 * Snooze Filter — removes videos/channels that are temporarily snoozed.
 *
 * Checks each video against the active snooze list. Matches by:
 * - videoId (exact video snooze, or video ID extracted from a pasted URL)
 * - channelId / channelHandle / channelName (channel snooze)
 * - keyword in title or channel name (case-insensitive substring match)
 */

import type { SnoozeEntry, VideoCandidate, VideoRenderer } from '../types';
import { candidateFromVideoRenderer, extractVideoIdFromUrl } from '../candidate';

export interface SnoozeFilterResult {
  kept: VideoRenderer[];
  removed: number;
}

function normalizeChannelToken(value: string): string {
  const trimmed = value.trim();
  const channelUrlMatch = trimmed.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/i);
  if (channelUrlMatch) return channelUrlMatch[1].toLowerCase();
  const handleUrlMatch = trimmed.match(/\/(@[^/?#]+)/i);
  if (handleUrlMatch) return handleUrlMatch[1].toLowerCase();
  return trimmed.toLowerCase();
}

export interface CompiledSnoozes {
  videoIds: Set<string>;
  channelTokens: Set<string>;
  channelHandlesBare: Set<string>;
  keywords: string[];
  rawByKey: Map<string, SnoozeEntry>;
}

/**
 * Compile active (non-expired) snoozes once per pass for fast lookup.
 */
export function compileActiveSnoozes(
  snoozes: SnoozeEntry[],
  now = Date.now()
): CompiledSnoozes {
  const videoIds = new Set<string>();
  const channelTokens = new Set<string>();
  const channelHandlesBare = new Set<string>();
  const keywords: string[] = [];
  const rawByKey = new Map<string, SnoozeEntry>();

  for (const entry of snoozes) {
    if (entry.expiresAt <= now) continue;
    const rawId = entry.id.trim();
    if (!rawId) continue;

    switch (entry.type) {
      case 'video': {
        const extracted = extractVideoIdFromUrl(rawId) || rawId;
        videoIds.add(extracted);
        rawByKey.set(`video:${extracted}`, entry);
        break;
      }
      case 'channel': {
        const token = normalizeChannelToken(rawId);
        channelTokens.add(token);
        rawByKey.set(`channel:${token}`, entry);
        if (token.startsWith('@')) {
          channelHandlesBare.add(token.slice(1));
          rawByKey.set(`channel:${token.slice(1)}`, entry);
        }
        break;
      }
      case 'keyword': {
        const kw = rawId.toLowerCase();
        keywords.push(kw);
        rawByKey.set(`keyword:${kw}`, entry);
        break;
      }
    }
  }

  return { videoIds, channelTokens, channelHandlesBare, keywords, rawByKey };
}

/**
 * Return the matching snooze entry for a normalized VideoCandidate, or null.
 */
export function matchesSnooze(
  candidate: Pick<VideoCandidate, 'videoId' | 'title' | 'channelName' | 'channelId' | 'channelHandle'>,
  compiled: CompiledSnoozes
): SnoozeEntry | null {
  if (candidate.videoId && compiled.videoIds.has(candidate.videoId)) {
    return compiled.rawByKey.get(`video:${candidate.videoId}`) ?? null;
  }

  if (compiled.channelTokens.size > 0) {
    const idLower = candidate.channelId.trim().toLowerCase();
    if (idLower && compiled.channelTokens.has(idLower)) {
      return compiled.rawByKey.get(`channel:${idLower}`) ?? null;
    }

    const handleLower = candidate.channelHandle.trim().toLowerCase();
    if (handleLower) {
      if (compiled.channelTokens.has(handleLower)) {
        return compiled.rawByKey.get(`channel:${handleLower}`) ?? null;
      }
      const bare = handleLower.startsWith('@') ? handleLower.slice(1) : handleLower;
      if (compiled.channelHandlesBare.has(bare) || compiled.channelTokens.has(bare)) {
        return compiled.rawByKey.get(`channel:${bare}`) ?? null;
      }
    }

    const nameLower = candidate.channelName.trim().toLowerCase();
    if (nameLower && compiled.channelTokens.has(nameLower)) {
      return compiled.rawByKey.get(`channel:${nameLower}`) ?? null;
    }
  }

  if (compiled.keywords.length > 0) {
    const titleLower = candidate.title.toLowerCase();
    const channelLower = candidate.channelName.toLowerCase();
    for (const kw of compiled.keywords) {
      if (titleLower.includes(kw) || channelLower.includes(kw)) {
        return compiled.rawByKey.get(`keyword:${kw}`) ?? null;
      }
    }
  }

  return null;
}

/**
 * Filter out videos that match active snooze entries.
 */
export function applySnoozeFilter(
  videos: VideoRenderer[],
  activeSnoozes: SnoozeEntry[]
): SnoozeFilterResult {
  if (activeSnoozes.length === 0) {
    return { kept: videos, removed: 0 };
  }

  const compiled = compileActiveSnoozes(activeSnoozes);
  if (
    compiled.videoIds.size === 0 &&
    compiled.channelTokens.size === 0 &&
    compiled.keywords.length === 0
  ) {
    return { kept: videos, removed: 0 };
  }

  let removed = 0;
  const kept = videos.filter((video) => {
    const candidate = candidateFromVideoRenderer(video);
    if (matchesSnooze(candidate, compiled)) {
      removed++;
      return false;
    }
    return true;
  });

  return { kept, removed };
}
