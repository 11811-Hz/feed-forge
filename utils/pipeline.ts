/**
 * Filter Pipeline — orchestrates the sequential execution of all filters
 * on YouTube video candidates.
 *
 * Pipeline order: Snooze → Channel Caps → View Velocity
 * Each stage receives only the candidates accepted by the previous stage.
 */

import type {
  FeedForgeSettings,
  FilterDecision,
  SnoozeEntry,
  VideoCandidate,
  VideoRenderer,
} from './types';
import {
  extractCandidateFromItem,
  detectUnknownVideoRenderer,
} from './candidate';
import {
  applySnoozeFilter,
  compileActiveSnoozes,
  matchesSnooze,
  type CompiledSnoozes,
} from './filters/snooze-filter';
import {
  applyChannelCapFilter,
  createChannelCapState,
  evaluateChannelCap,
  type ChannelCapState,
} from './filters/channel-cap-filter';
import {
  applyVelocityFilter,
  evaluateVelocity,
} from './filters/velocity-filter';

export interface PipelineResult {
  videos: VideoRenderer[];
  stats: {
    inputCount: number;
    outputCount: number;
    snoozed: number;
    capped: number;
    velocityFiltered: number;
  };
}

export interface RejectionLogEntry {
  videoId: string;
  title: string;
  rendererType: string;
  filter: 'snooze' | 'channel-cap' | 'velocity';
  reason: string;
  path: string;
}

export interface ResponseFilterReport {
  endpoint: string;
  discoveredCount: number;
  acceptedCount: number;
  rejectedCount: number;
  snoozed: number;
  capped: number;
  velocity: number;
  missingVideoId: number;
  missingTitle: number;
  rendererCounts: Record<string, number>;
  unknownRenderers: Array<{ key: string; path: string }>;
  rejections: RejectionLogEntry[];
  acceptedVideoIds: string[];
  rejectedVideoIds: string[];
  candidatesByVideoId: Map<string, VideoCandidate>;
}

const MAX_TRAVERSAL_DEPTH = 32;
const MAX_REJECTION_LOGS = 50;
const MAX_UNKNOWN_LOGS = 20;

/**
 * Run the full filter pipeline on a batch of VideoRenderers.
 * Pass `channelCapState` to persist channel counts across continuation calls.
 */
export function runPipeline(
  videos: VideoRenderer[],
  settings: FeedForgeSettings,
  activeSnoozes: SnoozeEntry[],
  channelCapState?: ChannelCapState
): PipelineResult {
  const inputCount = videos.length;
  let current = videos;

  // Stage 1: Snooze filter
  const snoozeResult = applySnoozeFilter(current, activeSnoozes);
  current = snoozeResult.kept;

  // Stage 2: View velocity (evaluated before channel cap so rejected videos don't consume cap slots)
  let velocityCount = 0;
  if (settings.velocityEnabled && settings.velocityMode !== 'off') {
    const velocityResult = applyVelocityFilter(current, settings);
    current = velocityResult.kept;
    velocityCount = velocityResult.removed;
  }

  // Stage 3: Channel caps
  let cappedCount = 0;
  if (settings.channelCapEnabled) {
    const capResult = applyChannelCapFilter(
      current,
      settings.maxVideosPerChannel,
      channelCapState
    );
    current = capResult.kept;
    cappedCount = capResult.removed;
  }

  return {
    videos: current,
    stats: {
      inputCount,
      outputCount: current.length,
      snoozed: snoozeResult.removed,
      capped: cappedCount,
      velocityFiltered: velocityCount,
    },
  };
}

/**
 * Evaluate a single normalized VideoCandidate through the full pipeline.
 * Preserves the exact filter order: Snooze → Channel Caps → View Velocity.
 */
export function evaluateCandidate(
  candidate: VideoCandidate,
  settings: Partial<FeedForgeSettings>,
  compiledSnoozes: CompiledSnoozes,
  channelCapState: ChannelCapState
): FilterDecision {
  // Stage 1: Snooze filter
  const matchedSnooze = matchesSnooze(candidate, compiledSnoozes);
  if (matchedSnooze) {
    return {
      accepted: false,
      filter: 'snooze',
      reason: `snooze:${matchedSnooze.type}:${matchedSnooze.id}`,
    };
  }

  // Stage 2: View velocity (evaluated before channel cap so rejected videos don't consume cap slots)
  const velocityMode = settings.velocityMode ?? 'off';
  if (settings.velocityEnabled && velocityMode !== 'off') {
    const velocityDecision = evaluateVelocity(candidate, {
      velocityMode,
      viralThreshold: settings.viralThreshold ?? 50000,
      gemMinVelocity: settings.gemMinVelocity ?? 100,
      gemMaxTotalViews: settings.gemMaxTotalViews ?? 100000,
    });
    if (velocityDecision.reject) {
      return {
        accepted: false,
        filter: 'velocity',
        reason: velocityDecision.reason ?? 'velocity',
      };
    }
  }

  // Stage 3: Channel cap (only increments count for videos that actually survive)
  if (settings.channelCapEnabled) {
    const capDecision = evaluateChannelCap(
      candidate,
      settings.maxVideosPerChannel ?? 2,
      channelCapState
    );
    if (capDecision.reject) {
      return {
        accepted: false,
        filter: 'channel-cap',
        reason: capDecision.reason ?? 'channel-cap',
      };
    }
  }

  return { accepted: true };
}

/**
 * Recursively traverse a YouTube API response in a SINGLE pass, discover and
 * normalize every video candidate regardless of nesting depth or renderer variant,
 * filter arrays in-place (in forward order!), and return a detailed report.
 *
 * Non-video items (continuation tokens, section headers, ads, etc.) are preserved.
 * Non-video container items inside mixed arrays are still traversed recursively.
 */
export function filterApiResponse(
  root: unknown,
  endpoint: string,
  settings: Partial<FeedForgeSettings>,
  activeSnoozes: SnoozeEntry[],
  channelCapState: ChannelCapState = createChannelCapState()
): ResponseFilterReport {
  const compiledSnoozes = compileActiveSnoozes(activeSnoozes);
  const visited = new WeakSet<object>();

  const report: ResponseFilterReport = {
    endpoint,
    discoveredCount: 0,
    acceptedCount: 0,
    rejectedCount: 0,
    snoozed: 0,
    capped: 0,
    velocity: 0,
    missingVideoId: 0,
    missingTitle: 0,
    rendererCounts: {},
    unknownRenderers: [],
    rejections: [],
    acceptedVideoIds: [],
    rejectedVideoIds: [],
    candidatesByVideoId: new Map(),
  };

  function visit(node: unknown, path: string, depth: number): void {
    if (depth > MAX_TRAVERSAL_DEPTH || node === null || typeof node !== 'object') {
      return;
    }

    const obj = node as object;
    if (visited.has(obj)) return;
    visited.add(obj);

    if (Array.isArray(node)) {
      // Iterate in FORWARD order so channel caps always preserve the top/first N videos
      let writeIdx = 0;

      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        const itemPath = `${path}[${i}]`;
        const candidate = extractCandidateFromItem(item, itemPath);

        if (candidate) {
          report.discoveredCount++;
          report.rendererCounts[candidate.rendererType] =
            (report.rendererCounts[candidate.rendererType] ?? 0) + 1;

          if (!candidate.videoId) report.missingVideoId++;
          if (!candidate.title) report.missingTitle++;
          if (candidate.videoId) {
            report.candidatesByVideoId.set(candidate.videoId, candidate);
          }

          const decision = evaluateCandidate(
            candidate,
            settings,
            compiledSnoozes,
            channelCapState
          );

          if (decision.accepted) {
            report.acceptedCount++;
            if (candidate.videoId) report.acceptedVideoIds.push(candidate.videoId);
            node[writeIdx++] = item;
          } else {
            report.rejectedCount++;
            if (candidate.videoId) report.rejectedVideoIds.push(candidate.videoId);
            if (decision.filter === 'snooze') report.snoozed++;
            else if (decision.filter === 'channel-cap') report.capped++;
            else if (decision.filter === 'velocity') report.velocity++;

            if (report.rejections.length < MAX_REJECTION_LOGS) {
              report.rejections.push({
                videoId: candidate.videoId,
                title: candidate.title.slice(0, 80),
                rendererType: candidate.rendererType,
                filter: decision.filter ?? 'snooze',
                reason: decision.reason ?? '',
                path: candidate.path,
              });
            }
          }

          // Do NOT recurse inside a video item we already evaluated (prevents double-counting)
          continue;
        }

        // Not a recognized video item — check for unknown video-like renderers for debug info
        if (report.unknownRenderers.length < MAX_UNKNOWN_LOGS) {
          const unknown = detectUnknownVideoRenderer(item, itemPath);
          if (unknown) {
            report.unknownRenderers.push(unknown);
          }
        }

        // Keep non-video item and recursively scan inside it (e.g. shelves/sections)
        visit(item, itemPath, depth + 1);
        node[writeIdx++] = item;
      }

      if (writeIdx !== node.length) {
        node.length = writeIdx;
      }
      return;
    }

    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      visit(record[key], `${path}.${key}`, depth + 1);
    }
  }

  visit(root, 'root', 0);
  return report;
}

/**
 * Read-only recursive scan to index `videoId -> VideoCandidate` from an existing
 * payload such as `window.ytInitialData` without mutating it.
 */
export function indexCandidatesFromResponse(root: unknown): Map<string, VideoCandidate> {
  const index = new Map<string, VideoCandidate>();
  const visited = new WeakSet<object>();

  function visit(node: unknown, path: string, depth: number): void {
    if (depth > MAX_TRAVERSAL_DEPTH || node === null || typeof node !== 'object') {
      return;
    }
    const obj = node as object;
    if (visited.has(obj)) return;
    visited.add(obj);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        const candidate = extractCandidateFromItem(item, `${path}[${i}]`);
        if (candidate) {
          if (candidate.videoId) {
            index.set(candidate.videoId, candidate);
          }
          continue;
        }
        visit(item, `${path}[${i}]`, depth + 1);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      visit(record[key], `${path}.${key}`, depth + 1);
    }
  }

  visit(root, 'root', 0);
  return index;
}
