/**
 * Channel Cap Filter — limits the number of videos from any single channel
 * across the lifetime of the current feed (including continuation responses).
 *
 * Uses a persistent `ChannelCapState` so counts survive infinite-scroll
 * continuations and avoid double-counting videos already seen by the API pass
 * when the DOM fallback runs.
 */

import type { VideoCandidate, VideoRenderer } from '../types';
import { candidateFromVideoRenderer } from '../candidate';

export interface ChannelCapState {
  /** Number of accepted videos per normalized channel key */
  counts: Map<string, number>;
  /** Video IDs already counted against the cap (prevents double-counting across API/DOM) */
  countedVideoIds: Set<string>;
  /** Reset all feed-scoped counts (call on actual SPA navigation) */
  reset(): void;
}

export function createChannelCapState(): ChannelCapState {
  const counts = new Map<string, number>();
  const countedVideoIds = new Set<string>();
  return {
    counts,
    countedVideoIds,
    reset() {
      counts.clear();
      countedVideoIds.clear();
    },
  };
}

/**
 * Produce a consistent channel key across API responses and DOM cards.
 * Prefers stable channelId (UC...), then @handle, then lowercased channel name.
 */
export function getChannelCapKey(
  candidate: Pick<VideoCandidate, 'channelId' | 'channelHandle' | 'channelName'>
): string {
  const id = candidate.channelId.trim().toLowerCase();
  if (id) return `id:${id}`;

  const handle = candidate.channelHandle.trim().toLowerCase();
  if (handle) return `handle:${handle.startsWith('@') ? handle : `@${handle}`}`;

  const name = candidate.channelName.trim().toLowerCase();
  if (name) return `name:${name}`;

  return '';
}

export interface ChannelCapEvaluation {
  reject: boolean;
  reason?: string;
}

/**
 * Evaluate a single candidate against the persistent channel cap state.
 */
export function evaluateChannelCap(
  candidate: Pick<VideoCandidate, 'videoId' | 'channelId' | 'channelHandle' | 'channelName'>,
  maxPerChannel: number,
  state: ChannelCapState
): ChannelCapEvaluation {
  if (maxPerChannel <= 0) {
    return { reject: false };
  }

  // Never double-count a video ID that was already evaluated and accepted on this feed
  if (candidate.videoId && state.countedVideoIds.has(candidate.videoId)) {
    return { reject: false };
  }

  const channelKey = getChannelCapKey(candidate);
  if (!channelKey) {
    return { reject: false }; // Can't identify channel — keep conservatively
  }

  const currentCount = state.counts.get(channelKey) ?? 0;
  if (currentCount >= maxPerChannel) {
    return { reject: true, reason: `cap:${channelKey}(${currentCount}/${maxPerChannel})` };
  }

  state.counts.set(channelKey, currentCount + 1);
  if (candidate.videoId) {
    state.countedVideoIds.add(candidate.videoId);
  }
  return { reject: false };
}

export interface ChannelCapFilterResult {
  kept: VideoRenderer[];
  removed: number;
}

/**
 * Apply per-channel cap to a batch of videos.
 * Pass an explicit `state` to persist counts across continuation responses;
 * omit `state` for a single-batch evaluation.
 */
export function applyChannelCapFilter(
  videos: VideoRenderer[],
  maxPerChannel: number,
  state: ChannelCapState = createChannelCapState()
): ChannelCapFilterResult {
  if (maxPerChannel <= 0) {
    return { kept: videos, removed: 0 };
  }

  let removed = 0;
  const kept = videos.filter((video) => {
    const candidate = candidateFromVideoRenderer(video);
    const decision = evaluateChannelCap(candidate, maxPerChannel, state);
    if (decision.reject) {
      removed++;
      return false;
    }
    return true;
  });

  return { kept, removed };
}
