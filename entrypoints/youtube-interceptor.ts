/**
 * MAIN World Interceptor Script
 *
 * Injected into YouTube's page context (MAIN world). Intercepts YouTube's
 * recommendation/feed API responses (fetch + XHR fallback), recursively
 * discovers and normalizes video candidates, filters them via the shared
 * FeedForge pipeline, and maintains a DOM MutationObserver safety net for
 * SSR/initial-load (`ytInitialData`) or re-hydrated elements.
 */

import {
  CONTENT_TO_MAIN_EVENT,
  MAIN_TO_CONTENT_EVENT,
} from '@/utils/messaging';
import type {
  FeedForgeSettings,
  SnoozeEntry,
  VideoCandidate,
} from '@/utils/types';
import { extractVideoIdFromUrl } from '@/utils/candidate';
import {
  calculateViewVelocity,
  parsePublishedAgo,
  parseViewCountNullable,
} from '@/utils/parsers';
import { compileActiveSnoozes } from '@/utils/filters/snooze-filter';
import { createChannelCapState } from '@/utils/filters/channel-cap-filter';
import {
  evaluateCandidate,
  filterApiResponse,
  indexCandidatesFromResponse,
  type ResponseFilterReport,
} from '@/utils/pipeline';

interface PipelineConfigPayload {
  settings: Partial<FeedForgeSettings>;
  snoozes: SnoozeEntry[];
}

interface FeedForgeDebugApi {
  setDebug: (enabled: boolean) => void;
  getState: () => Record<string, unknown>;
  getLastReport: () => Record<string, unknown> | null;
  resetState: () => void;
  refilterDom: () => void;
}

declare global {
  interface Window {
    ytInitialData?: unknown;
    __feedforgeDebug?: boolean;
    __feedforge?: FeedForgeDebugApi;
  }
}

export default defineUnlistedScript(() => {
  const YOUTUBE_API_PATTERNS = [
    '/youtubei/v1/browse',
    '/youtubei/v1/next',
    '/youtubei/v1/search',
    '/youtubei/v1/reel/reel_watch_sequence',
    '/youtubei/v1/reel/reel_item_watch',
  ];

  const CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-playlist-video-renderer',
    'ytd-reel-item-renderer',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'yt-lockup-view-model',
  ].join(', ');

  const OUTER_CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-playlist-video-renderer',
    'ytd-reel-item-renderer',
  ].join(', ');

  const CARD_TAG_NAMES = new Set([
    'YTD-RICH-ITEM-RENDERER',
    'YTD-VIDEO-RENDERER',
    'YTD-COMPACT-VIDEO-RENDERER',
    'YTD-GRID-VIDEO-RENDERER',
    'YTD-PLAYLIST-VIDEO-RENDERER',
    'YTD-REEL-ITEM-RENDERER',
    'YTM-SHORTS-LOCKUP-VIEW-MODEL',
    'YTM-SHORTS-LOCKUP-VIEW-MODEL-V2',
    'YT-LOCKUP-VIEW-MODEL',
  ]);

  // ─── State ──────────────────────────────────────────────────────────────────

  let pipelineConfig: PipelineConfigPayload | null = null;
  let lastConfigJson = '';
  let configVersion = 0;

  const channelCapState = createChannelCapState();
  const apiAcceptedVideoIds = new Set<string>();
  const apiRejectedVideoIds = new Set<string>();
  const knownCandidatesByVideoId = new Map<string, VideoCandidate>();
  const initialPageUrl = getNormalizedUrl();
  let initialDataIndexed = false;
  const seenUnhandledEndpoints = new Set<string>();
  let lastReport: ResponseFilterReport | null = null;

  const schemaTracker = {
    totalChecked: 0,
    consecutiveFailures: 0,
    lastStatus: 'healthy' as 'healthy' | 'degraded' | 'broken',
    lastIssues: [] as string[],
  };

  let feedUrl = getNormalizedUrl();
  let domObserverStarted = false;
  let domRefilterScheduled = false;

  // ─── Helpers ────────────────────────────────────────────────────────────────

  function getNormalizedUrl(): string {
    return `${location.pathname}${location.search}`;
  }

  function isTargetApiUrl(url: string): boolean {
    if (!url) return false;
    return YOUTUBE_API_PATTERNS.some((pattern) => url.includes(pattern));
  }

  function extractEndpoint(url: string): string {
    return url.split('/youtubei/v1/')[1]?.split('?')[0] ?? url;
  }

  function isDebugEnabled(): boolean {
    if (window.__feedforgeDebug === false) return false;
    if (window.__feedforgeDebug === true) return true;
    try {
      const stored = localStorage.getItem('feedforge:debug');
      if (stored === '0') return false;
      if (stored === '1') return true;
    } catch {
      // ignore storage errors
    }
    if (pipelineConfig?.settings?.debugLogging === false) return false;
    // Verbose logging on by default for easier debugging
    return true;
  }

  function debugLog(...args: unknown[]): void {
    if (isDebugEnabled()) {
      console.log('[FeedForge:debug]', ...args);
    }
  }

  function resetFeedState(reason: string): void {
    channelCapState.reset();
    apiAcceptedVideoIds.clear();
    apiRejectedVideoIds.clear();
    knownCandidatesByVideoId.clear();
    feedUrl = getNormalizedUrl();
    configVersion++;
    debugLog(`Feed state reset (${reason}) -> ${feedUrl}`);
  }

  function ensureFeedUrlCurrent(): void {
    const current = getNormalizedUrl();
    if (current !== feedUrl) {
      resetFeedState('url-changed');
    }
  }

  function indexInitialDataIfAvailable(): void {
    // window.ytInitialData is only populated on the initial HTML page load;
    // YouTube does NOT update it on SPA navigations, so skip it after leaving initialPageUrl.
    if (initialDataIndexed || getNormalizedUrl() !== initialPageUrl) return;
    if (!window.ytInitialData || typeof window.ytInitialData !== 'object') return;

    try {
      const indexed = indexCandidatesFromResponse(window.ytInitialData);
      for (const [videoId, candidate] of indexed) {
        if (!knownCandidatesByVideoId.has(videoId)) {
          knownCandidatesByVideoId.set(videoId, candidate);
        }
      }
      initialDataIndexed = true;
      debugLog(`Indexed ${indexed.size} candidate(s) from initial ytInitialData (${initialPageUrl})`);
    } catch (err) {
      debugLog('Failed to index ytInitialData:', err);
    }
  }

  function dispatchToContent(type: string, payload: unknown): void {
    window.dispatchEvent(
      new CustomEvent(MAIN_TO_CONTENT_EVENT, {
        detail: JSON.stringify({ type, payload }),
      })
    );
  }

  function dispatchHealthEvent(): void {
    const status: 'healthy' | 'degraded' | 'broken' =
      schemaTracker.consecutiveFailures === 0
        ? 'healthy'
        : schemaTracker.consecutiveFailures < 4
          ? 'degraded'
          : 'broken';

    if (status !== schemaTracker.lastStatus || schemaTracker.totalChecked % 10 === 0) {
      schemaTracker.lastStatus = status;
      dispatchToContent('SCHEMA_HEALTH', {
        status,
        issues: schemaTracker.lastIssues,
        totalChecked: schemaTracker.totalChecked,
        consecutiveFailures: schemaTracker.consecutiveFailures,
      });
    }
  }

  function updateSchemaHealth(report: ResponseFilterReport, rawBody: unknown): void {
    // Only validate feed endpoints that typically return video lists
    const isFeedEndpoint =
      report.endpoint.startsWith('browse') ||
      report.endpoint.startsWith('next') ||
      report.endpoint.startsWith('search');
    if (!isFeedEndpoint) return;

    const hasContents =
      rawBody !== null &&
      typeof rawBody === 'object' &&
      ('contents' in (rawBody as Record<string, unknown>) ||
        'onResponseReceivedActions' in (rawBody as Record<string, unknown>) ||
        'onResponseReceivedEndpoints' in (rawBody as Record<string, unknown>));

    if (!hasContents) return;

    const issues: string[] = [];
    if (report.discoveredCount === 0 && report.unknownRenderers.length > 0) {
      issues.push(
        `Unrecognized video renderer(s): ${report.unknownRenderers.map((u) => u.key).join(', ')}`
      );
    } else if (report.discoveredCount > 0) {
      if (report.missingVideoId === report.discoveredCount) {
        issues.push('All discovered video candidates are missing videoId');
      }
      if (report.missingTitle === report.discoveredCount) {
        issues.push('All discovered video candidates are missing title');
      }
    }

    // Don't mark empty/non-video browse pages (e.g., History settings or empty tabs) as broken
    if (report.discoveredCount === 0 && report.unknownRenderers.length === 0) {
      return;
    }

    schemaTracker.totalChecked++;
    if (issues.length === 0) {
      schemaTracker.consecutiveFailures = 0;
      schemaTracker.lastIssues = [];
    } else {
      schemaTracker.consecutiveFailures++;
      schemaTracker.lastIssues = issues;
      console.warn('[FeedForge] Schema issues detected:', issues);
    }

    dispatchHealthEvent();
  }

  function serializeReport(report: ResponseFilterReport): Record<string, unknown> {
    return {
      endpoint: report.endpoint,
      discoveredCount: report.discoveredCount,
      acceptedCount: report.acceptedCount,
      rejectedCount: report.rejectedCount,
      snoozed: report.snoozed,
      capped: report.capped,
      velocity: report.velocity,
      missingVideoId: report.missingVideoId,
      missingTitle: report.missingTitle,
      rendererCounts: report.rendererCounts,
      unknownRenderers: report.unknownRenderers,
      sampleRejections: report.rejections.slice(0, 15),
    };
  }

  // ─── Core API Response Processing ───────────────────────────────────────────

  function processResponseBody(url: string, body: unknown): ResponseFilterReport | null {
    if (!pipelineConfig || !pipelineConfig.settings?.enabled) {
      return null;
    }
    if (!body || typeof body !== 'object') {
      return null;
    }

    ensureFeedUrlCurrent();

    const endpoint = extractEndpoint(url);
    const report = filterApiResponse(
      body,
      endpoint,
      pipelineConfig.settings,
      pipelineConfig.snoozes ?? [],
      channelCapState
    );

    lastReport = report;

    for (const [videoId, candidate] of report.candidatesByVideoId) {
      knownCandidatesByVideoId.set(videoId, candidate);
    }
    for (const id of report.acceptedVideoIds) {
      apiAcceptedVideoIds.add(id);
      apiRejectedVideoIds.delete(id);
    }
    for (const id of report.rejectedVideoIds) {
      apiRejectedVideoIds.add(id);
      apiAcceptedVideoIds.delete(id);
    }

    if (isDebugEnabled()) {
      const unknownKeys = [...new Set(report.unknownRenderers.map((u) => u.key))];
      const header =
        `[FeedForge] ${endpoint} | found:${report.discoveredCount} kept:${report.acceptedCount} ` +
        `rejected:${report.rejectedCount} (snoozed:${report.snoozed} capped:${report.capped} velocity:${report.velocity})` +
        (unknownKeys.length > 0 ? ` | UNKNOWN: ${unknownKeys.join(', ')}` : '');

      if (report.rejections.length > 0 || report.unknownRenderers.length > 0) {
        console.groupCollapsed(header);
        console.log('renderers:', report.rendererCounts);
        if (report.rejections.length > 0) {
          console.log('rejections:', report.rejections);
        }
        if (report.unknownRenderers.length > 0) {
          console.warn('unknownRenderers:', report.unknownRenderers);
        }
        console.log('channelCounts:', Object.fromEntries(channelCapState.counts));
        console.groupEnd();
      } else {
        console.log(header, { renderers: report.rendererCounts });
      }
    }

    if (report.rejectedCount > 0) {
      dispatchToContent('FILTER_STATS', {
        snoozed: report.snoozed,
        capped: report.capped,
        velocity: report.velocity,
      });
    }

    updateSchemaHealth(report, body);
    return report;
  }

  function buildFilteredResponse(original: Response, filteredBody: unknown): Response {
    const headers = new Headers(original.headers);
    // Body length and transfer encoding change after re-serialization
    headers.delete('content-length');
    headers.delete('content-encoding');
    if (!headers.get('content-type')?.includes('json')) {
      headers.set('content-type', 'application/json; charset=UTF-8');
    }

    return new Response(JSON.stringify(filteredBody), {
      status: original.status,
      statusText: original.statusText,
      headers,
    });
  }

  // ─── Navigation Listeners ───────────────────────────────────────────────────

  window.addEventListener('yt-navigate-start', () => {
    resetFeedState('yt-navigate-start');
  });

  window.addEventListener('popstate', () => {
    ensureFeedUrlCurrent();
  });

  // ─── Config Updates from Content Script ─────────────────────────────────────

  window.addEventListener(CONTENT_TO_MAIN_EVENT, ((event: CustomEvent) => {
    let data: Record<string, unknown> | null = null;
    try {
      data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
    } catch {
      return;
    }

    if (data?.type !== 'PIPELINE_CONFIG') return;

    const payloadJson = JSON.stringify(data.payload);
    if (payloadJson === lastConfigJson) {
      // Unchanged config re-pushed (e.g. on yt-navigate-finish) — avoid resetting mid-feed state
      ensureDomObserver();
      scheduleDomFilter(false);
      return;
    }

    lastConfigJson = payloadJson;
    pipelineConfig = data.payload as PipelineConfigPayload;
    configVersion++;
    // Re-evaluate API-accepted/rejected state on config change so DOM can unhide/re-hide accurately
    apiAcceptedVideoIds.clear();
    apiRejectedVideoIds.clear();

    debugLog('Pipeline config updated', {
      configVersion,
      enabled: pipelineConfig?.settings?.enabled,
      snoozes: pipelineConfig?.snoozes?.length ?? 0,
      channelCapEnabled: pipelineConfig?.settings?.channelCapEnabled,
      maxVideosPerChannel: pipelineConfig?.settings?.maxVideosPerChannel,
      velocityEnabled: pipelineConfig?.settings?.velocityEnabled,
      velocityMode: pipelineConfig?.settings?.velocityMode,
    });

    ensureDomObserver();
    scheduleDomFilter(true);
  }) as EventListener);

  // ─── Fetch Interceptor ──────────────────────────────────────────────────────

  const originalFetch = window.fetch;

  window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input instanceof Request
            ? input.url
            : '';

    if (!isTargetApiUrl(url)) {
      if (url.includes('/youtubei/v1/')) {
        const ep = extractEndpoint(url);
        if (!seenUnhandledEndpoints.has(ep)) {
          seenUnhandledEndpoints.add(ep);
          debugLog(`Unhandled youtubei endpoint seen (fetch): ${ep}`);
        }
      }
      return originalFetch.call(this, input, init);
    }

    const response = await originalFetch.call(this, input, init);

    if (!response.ok) {
      debugLog(`Skipped ${extractEndpoint(url)} (HTTP ${response.status})`);
      return response;
    }

    if (!pipelineConfig) {
      debugLog(`Skipped ${extractEndpoint(url)} (no pipelineConfig yet)`);
      return response;
    }

    if (!pipelineConfig.settings?.enabled) {
      debugLog(`Skipped ${extractEndpoint(url)} (FeedForge disabled)`);
      return response;
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('json')) {
      debugLog(`Skipped ${extractEndpoint(url)} (non-JSON content-type: ${contentType || 'none'})`);
      return response;
    }

    try {
      const cloned = response.clone();
      const body = await cloned.json();
      const report = processResponseBody(url, body);

      // Preserve the original Response instance untouched when nothing was filtered
      if (!report || report.rejectedCount === 0) {
        return response;
      }

      debugLog(`Returning filtered response for ${extractEndpoint(url)} (-${report.rejectedCount} items)`);
      return buildFilteredResponse(response, body);
    } catch (error) {
      console.error('[FeedForge] Error filtering fetch response (returning original):', error);
      // Never re-fire originalFetch — return the untouched original response
      return response;
    }
  };

  // ─── XMLHttpRequest Fallback Interceptor ────────────────────────────────────

  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();

  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null
  ): void {
    const urlStr = typeof url === 'string' ? url : url.href;
    xhrUrls.set(this, urlStr);
    return xhrOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
  } as typeof xhrOpen;

  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null
  ): void {
    const url = xhrUrls.get(this) ?? '';
    if (!isTargetApiUrl(url) && url.includes('/youtubei/v1/')) {
      const ep = extractEndpoint(url);
      if (!seenUnhandledEndpoints.has(ep)) {
        seenUnhandledEndpoints.add(ep);
        debugLog(`Unhandled youtubei endpoint seen (xhr): ${ep}`);
      }
    }
    if (isTargetApiUrl(url)) {
      let cachedReady = false;
      let cachedText: string | null = null;
      let cachedJson: unknown = null;

      const textDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
      const respDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');

      const ensureProcessed = (): void => {
        if (cachedReady || this.readyState !== 4 || !pipelineConfig?.settings?.enabled) return;
        cachedReady = true;
        debugLog(`XHR intercepted: ${extractEndpoint(url)} (responseType=${this.responseType || 'text'})`);
        try {
          if (this.responseType === '' || this.responseType === 'text') {
            const rawText = textDesc?.get?.call(this) as string;
            if (!rawText) return;
            const parsed = JSON.parse(rawText);
            const report = processResponseBody(url, parsed);
            if (report && report.rejectedCount > 0) {
              cachedText = JSON.stringify(parsed);
            }
          } else if (this.responseType === 'json') {
            const rawJson = respDesc?.get?.call(this);
            if (!rawJson || typeof rawJson !== 'object') return;
            const report = processResponseBody(url, rawJson);
            if (report && report.rejectedCount > 0) {
              cachedJson = rawJson;
            }
          }
        } catch (err) {
          debugLog('XHR intercept skipped due to error:', err);
        }
      };

      if (textDesc?.get) {
        Object.defineProperty(this, 'responseText', {
          configurable: true,
          get: () => {
            ensureProcessed();
            return cachedText ?? (textDesc.get!.call(this) as string);
          },
        });
      }

      if (respDesc?.get) {
        Object.defineProperty(this, 'response', {
          configurable: true,
          get: () => {
            ensureProcessed();
            if (this.responseType === 'json' && cachedJson !== null) return cachedJson;
            if ((this.responseType === '' || this.responseType === 'text') && cachedText !== null) {
              return cachedText;
            }
            return respDesc.get!.call(this);
          },
        });
      }
    }

    return xhrSend.call(this, body ?? null);
  };

  // ─── DOM Safety Net (MutationObserver) ──────────────────────────────────────

  function getTopLevelCardElements(): HTMLElement[] {
    const matched = document.querySelectorAll(CARD_SELECTOR);
    const result: HTMLElement[] = [];
    matched.forEach((node) => {
      if (!(node instanceof HTMLElement)) return;
      // Avoid double-evaluating a yt-lockup-view-model nested inside an outer card element
      if (node.tagName === 'YT-LOCKUP-VIEW-MODEL' && node.parentElement?.closest(OUTER_CARD_SELECTOR)) {
        return;
      }
      result.push(node);
    });
    return result;
  }

  function setCardHidden(el: HTMLElement, hidden: boolean): void {
    if (hidden) {
      if (el.dataset.feedforgeHidden !== 'true') {
        el.dataset.feedforgePrevDisplay = el.style.display;
        el.dataset.feedforgeHidden = 'true';
        el.style.display = 'none';
      }
    } else if (el.dataset.feedforgeHidden === 'true') {
      el.style.display = el.dataset.feedforgePrevDisplay ?? '';
      delete el.dataset.feedforgePrevDisplay;
      delete el.dataset.feedforgeHidden;
    }
  }

  function extractDomCandidate(el: HTMLElement): VideoCandidate {
    // 1. Video ID from watch/shorts link
    let videoId = '';
    const videoLink = el.querySelector('a[href*="watch?v="], a[href*="/shorts/"]');
    if (videoLink) {
      videoId = extractVideoIdFromUrl(videoLink.getAttribute('href') ?? undefined);
    }

    // 2. If we indexed this videoId from API or ytInitialData, start with that richer metadata
    const indexed = videoId ? knownCandidatesByVideoId.get(videoId) : undefined;
    if (indexed) {
      return indexed;
    }

    // 3. Extract title
    const titleEl =
      el.querySelector('yt-lockup-view-model h3 a, h3 a') ??
      el.querySelector('#video-title, #video-title-link, a#video-title-link') ??
      el.querySelector('#headline, [id*="title"]') ??
      el.querySelector('h3');
    const title =
      titleEl?.textContent?.trim() ||
      el.getAttribute('aria-label')?.trim() ||
      el.querySelector('[aria-label]')?.getAttribute('aria-label')?.trim() ||
      '';

    // 4. Extract channel identity (ID, @handle, name)
    let channelId = '';
    let channelHandle = '';
    let channelName = '';

    const channelLinks = el.querySelectorAll(
      'yt-content-metadata-view-model a, ytd-channel-name a, a[href*="/@"], a[href*="/channel/"]'
    );
    for (const link of channelLinks) {
      const href = link.getAttribute('href') ?? '';
      if (!channelId) {
        const idMatch = href.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
        if (idMatch) channelId = idMatch[1];
      }
      if (!channelHandle) {
        const handleMatch = href.match(/\/(@[^/?#]+)/);
        if (handleMatch) channelHandle = handleMatch[1];
      }
      const txt = link.textContent?.trim() ?? '';
      if (!channelName && txt && txt.length < 100 && (href.includes('/@') || href.includes('/channel/'))) {
        channelName = txt;
      }
    }

    if (!channelName) {
      const fallbackChannel = el.querySelector(
        'yt-content-metadata-view-model a, #channel-name #text, ytd-channel-name #text'
      );
      channelName = fallbackChannel?.textContent?.trim() ?? '';
    }

    // 5. Extract view count & published age text from DOM metadata lines
    let viewCountText = '';
    let publishedTimeText = '';

    const metaNodes = el.querySelectorAll(
      '#metadata-line span, .inline-metadata-item, yt-content-metadata-view-model span'
    );
    metaNodes.forEach((node) => {
      const text = node.textContent?.trim() ?? '';
      if (!text) return;
      if (!viewCountText && (/\b(views?|watching)\b/i.test(text) || /\bno\s+views?\b/i.test(text))) {
        viewCountText = text;
      } else if (!publishedTimeText && parsePublishedAgo(text) !== null) {
        publishedTimeText = text;
      }
    });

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
      rendererType: el.tagName.toLowerCase(),
      path: `dom:${el.tagName.toLowerCase()}`,
    };
  }

  function filterRenderedVideos(forceFullReeval = false): void {
    ensureFeedUrlCurrent();
    indexInitialDataIfAvailable();

    const cards = getTopLevelCardElements();

    // If disabled or no config, make sure nothing remains hidden
    if (!pipelineConfig || !pipelineConfig.settings?.enabled) {
      for (const el of cards) {
        setCardHidden(el, false);
        delete el.dataset.feedforgeVersion;
      }
      return;
    }

    const settings = pipelineConfig.settings;
    const compiledSnoozes = compileActiveSnoozes(pipelineConfig.snoozes ?? []);
    const currentVersionStr = String(configVersion);

    if (forceFullReeval) {
      channelCapState.reset();
    }

    let hiddenThisPass = 0;
    let snoozedThisPass = 0;
    let cappedThisPass = 0;
    let velocityThisPass = 0;

    for (const el of cards) {
      if (!forceFullReeval && el.dataset.feedforgeVersion === currentVersionStr) {
        continue;
      }

      if (forceFullReeval) {
        setCardHidden(el, false);
      }

      const candidate = extractDomCandidate(el);
      el.dataset.feedforgeVersion = currentVersionStr;

      // Catch videos that were rejected by the API pass but still rendered anyway
      if (candidate.videoId && apiRejectedVideoIds.has(candidate.videoId)) {
        setCardHidden(el, true);
        hiddenThisPass++;
        debugLog(`DOM safety net caught API-rejected video: ${candidate.videoId} ("${candidate.title.slice(0, 50)}")`);
        continue;
      }

      // Skip re-counting videos already accepted by the API pass on this config version
      if (!forceFullReeval && candidate.videoId && apiAcceptedVideoIds.has(candidate.videoId)) {
        setCardHidden(el, false);
        continue;
      }

      const decision = evaluateCandidate(
        candidate,
        settings,
        compiledSnoozes,
        channelCapState
      );

      if (decision.accepted) {
        setCardHidden(el, false);
      } else {
        setCardHidden(el, true);
        hiddenThisPass++;
        if (decision.filter === 'snooze') snoozedThisPass++;
        else if (decision.filter === 'channel-cap') cappedThisPass++;
        else if (decision.filter === 'velocity') velocityThisPass++;
        debugLog(
          `DOM filter hid [${candidate.rendererType}] "${candidate.title.slice(0, 50)}" (${decision.reason})`
        );
      }
    }

    if (hiddenThisPass > 0) {
      console.log(
        `[FeedForge] DOM fallback hid ${hiddenThisPass} video(s) ` +
        `(snoozed:${snoozedThisPass} capped:${cappedThisPass} velocity:${velocityThisPass})`
      );
      if (snoozedThisPass + cappedThisPass + velocityThisPass > 0) {
        dispatchToContent('FILTER_STATS', {
          snoozed: snoozedThisPass,
          capped: cappedThisPass,
          velocity: velocityThisPass,
        });
      }
    }
  }

  let pendingForceFullReeval = false;
  function scheduleDomFilter(forceFullReeval = false): void {
    if (forceFullReeval) pendingForceFullReeval = true;
    if (domRefilterScheduled) return;
    domRefilterScheduled = true;
    requestAnimationFrame(() => {
      domRefilterScheduled = false;
      const force = pendingForceFullReeval;
      pendingForceFullReeval = false;
      filterRenderedVideos(force);
    });
  }

  function ensureDomObserver(): void {
    if (domObserverStarted) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => ensureDomObserver(), { once: true });
      return;
    }

    domObserverStarted = true;
    const observer = new MutationObserver((mutations) => {
      let hasNewCards = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (CARD_TAG_NAMES.has(node.tagName) || node.querySelector?.(CARD_SELECTOR)) {
            hasNewCards = true;
            break;
          }
        }
        if (hasNewCards) break;
      }

      if (hasNewCards) {
        scheduleDomFilter(false);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
    debugLog('DOM MutationObserver started');
  }

  // ─── Debug Console Helper ───────────────────────────────────────────────────

  window.__feedforge = {
    setDebug(enabled: boolean) {
      window.__feedforgeDebug = enabled;
      try {
        localStorage.setItem('feedforge:debug', enabled ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      console.log(`[FeedForge] Debug logging ${enabled ? 'enabled' : 'disabled'}`);
    },
    getState() {
      return {
        feedUrl,
        configVersion,
        debugEnabled: isDebugEnabled(),
        settings: pipelineConfig?.settings ?? null,
        snoozeCount: pipelineConfig?.snoozes?.length ?? 0,
        channelCounts: Object.fromEntries(channelCapState.counts),
        countedVideoIds: channelCapState.countedVideoIds.size,
        apiAcceptedVideoIds: apiAcceptedVideoIds.size,
        apiRejectedVideoIds: apiRejectedVideoIds.size,
        knownCandidatesByVideoId: knownCandidatesByVideoId.size,
        unhandledEndpoints: [...seenUnhandledEndpoints],
        schemaTracker: { ...schemaTracker },
      };
    },
    getLastReport() {
      return lastReport ? serializeReport(lastReport) : null;
    },
    resetState() {
      resetFeedState('manual');
      scheduleDomFilter(true);
    },
    refilterDom() {
      scheduleDomFilter(true);
    },
  };

  ensureDomObserver();
  console.log(
    '[FeedForge] MAIN world interceptor loaded — fetch & XHR patched (debug logging ON)\n' +
    '  Helpers: window.__feedforge.getState() | getLastReport() | refilterDom() | setDebug(false)'
  );
});
