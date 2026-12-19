/**
 * View Velocity Filter — surfaces "hidden gems" or hides mega-viral content
 * based on a views-per-hour metric.
 *
 * Modes:
 * - "hide-viral": Remove videos above the viral threshold
 * - "gems-only": Keep only videos with high velocity but low total views
 * - "off": No filtering
 *
 * Unknown viewCount or unknown age (null velocity) is always handled
 * explicitly and kept conservatively rather than coerced to 0 views/hour.
 */

import type { FeedForgeSettings, VideoCandidate, VideoRenderer } from '../types';
import { candidateFromVideoRenderer } from '../candidate';
import { calculateViewVelocity } from '../parsers';

export type VelocitySettings = Pick<
  FeedForgeSettings,
  'velocityMode' | 'viralThreshold' | 'gemMinVelocity' | 'gemMaxTotalViews'
>;

export interface VelocityEvaluation {
  reject: boolean;
  reason?: string;
}

/**
 * Evaluate a normalized VideoCandidate against the configured velocity mode.
 */
export function evaluateVelocity(
  candidate: Pick<VideoCandidate, 'viewCount' | 'hoursAgo' | 'viewVelocity'>,
  settings: VelocitySettings
): VelocityEvaluation {
  if (settings.velocityMode === 'off') {
    return { reject: false };
  }

  const viewCount = candidate.viewCount;
  const velocity = candidate.viewVelocity ?? calculateViewVelocity(viewCount, candidate.hoursAgo);

  // Unknown age or unknown view count → velocity cannot be determined → keep conservatively
  if (viewCount === null || velocity === null) {
    return { reject: false };
  }

  switch (settings.velocityMode) {
    case 'hide-viral': {
      const threshold = settings.viralThreshold ?? 50000;
      if (velocity > threshold) {
        return { reject: true, reason: `viral:${velocity}v/h>${threshold}` };
      }
      return { reject: false };
    }

    case 'gems-only': {
      const minVelocity = settings.gemMinVelocity ?? 100;
      const maxViews = settings.gemMaxTotalViews ?? 100000;
      if (velocity >= minVelocity && viewCount <= maxViews) {
        return { reject: false };
      }
      return { reject: true, reason: `gems:${velocity}v/h,${viewCount}v` };
    }

    default:
      return { reject: false };
  }
}

export interface VelocityFilterResult {
  kept: VideoRenderer[];
  removed: number;
}

/**
 * Apply view velocity filtering based on user mode.
 */
export function applyVelocityFilter(
  videos: VideoRenderer[],
  settings: VelocitySettings
): VelocityFilterResult {
  if (settings.velocityMode === 'off') {
    return { kept: videos, removed: 0 };
  }

  let removed = 0;
  const kept = videos.filter((video) => {
    const candidate = candidateFromVideoRenderer(video);
    const decision = evaluateVelocity(candidate, settings);
    if (decision.reject) {
      removed++;
      return false;
    }
    return true;
  });

  return { kept, removed };
}
