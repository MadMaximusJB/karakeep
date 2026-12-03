import { load } from "cheerio";

import type { Page } from "patchright";

const AD_REGION = [
  "[data-ad]",
  "[data-ad-slot]",
  "[data-ad-unit]",
  '[aria-label="advertisement" i]',
  ".ad-container",
  ".ad-player",
  ".video-ad",
  ".preroll",
  ".vjs-ad-playing",
  ".jw-flag-ads",
  ".ima-ad-container",
].join(", ");

const SKIP_PLAYERS = `:not(:is(${AD_REGION}, :is(${AD_REGION}) *))`;
const MAIN_CONTENT = 'main, article, [role="main"]';

function mediaUrl(value: string | undefined, pageUrl: string) {
  const url = value ? URL.parse(value, pageUrl) : null;
  if (
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password
  ) {
    return url;
  }
}

function looksLikeAd(url: URL) {
  return /(?:^|\/)(?:ads?|advertisements?|prerolls?)(?:\/|$)/i.test(
    url.pathname,
  );
}

const VIDEO_EMBED_HOSTS = new Set([
  "www.youtube.com",
  "www.youtube-nocookie.com",
  "player.vimeo.com",
  "www.dailymotion.com",
]);

export function findMediaUrls(html: string, pageUrl: string): string[] {
  const $ = load(html);
  const declared = new Set<string>();
  $(
    'meta[property^="og:video"], [itemtype$="/VideoObject"] [itemprop="contentUrl"]',
  ).each((_, element) => {
    const node = $(element);
    const url = mediaUrl(
      node.attr("content") ?? node.attr("href") ?? node.attr("src"),
      pageUrl,
    );
    if (url && !looksLikeAd(url)) {
      declared.add(url.href);
    }
  });

  let unresolvedMainPlayer = false;
  const primary = new Set<string>();
  const other = new Set<string>();
  $("video, iframe[src]").each((_, element) => {
    const node = $(element);
    if (node.closest(AD_REGION).length) {
      return;
    }
    const destinations = node.closest(MAIN_CONTENT).length ? primary : other;
    const sources =
      element.tagName === "video"
        ? [
            node.attr("src"),
            ...node
              .find("source[src]")
              .map((_, source) => $(source).attr("src"))
              .get(),
          ]
        : [node.attr("src")];
    if (
      destinations === primary &&
      element.tagName === "video" &&
      !sources.some((source) => !!mediaUrl(source, pageUrl))
    ) {
      unresolvedMainPlayer = true;
    }
    for (const source of sources) {
      const url = mediaUrl(source, pageUrl);
      if (
        url &&
        !looksLikeAd(url) &&
        (element.tagName === "video" ||
          VIDEO_EMBED_HOSTS.has(url.hostname) ||
          /\.(?:mp4|webm|mov|m4v|m3u8|mpd)$/i.test(url.pathname))
      ) {
        destinations.add(url.href);
      }
    }
  });

  // Page-level video metadata can disambiguate multiple players.
  const hasUnresolvedMainControl =
    !primary.size &&
    $(MAIN_CONTENT).find(`:is(${PLAY_CONTROLS})${SKIP_PLAYERS}`).length > 0;
  if (!declared.size && (unresolvedMainPlayer || hasUnresolvedMainControl)) {
    return [];
  }
  const candidates = declared.size ? declared : primary.size ? primary : other;
  return candidates.size === 1 ? [...candidates] : [];
}

const PLAY_CONTROLS = [
  ".vjs-big-play-button",
  'button[aria-label="play video" i]',
  ".plyr__control--overlaid[data-plyr=play]",
  ".jw-icon-playback[role=button]",
  "button.jw-icon-playback",
  '[data-video-player] button[aria-label="play" i]',
  '.video-player button[aria-label="play" i]',
].join(", ");

export async function observeVideoPlayback(
  page: Page,
  signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted();
  const playSelector = `:is(${PLAY_CONTROLS})${SKIP_PLAYERS}`;
  const mainPlay = page
    .locator(`:is(${MAIN_CONTENT}) ${playSelector}`)
    .filter({ visible: true });
  const hasMainPlay = (await mainPlay.count()) > 0;
  const play = hasMainPlay
    ? mainPlay
    : page.locator(playSelector).filter({ visible: true });
  const mainVideos = page
    .locator(`:is(${MAIN_CONTENT}) video${SKIP_PLAYERS}`)
    .filter({ visible: true });
  const video =
    hasMainPlay || (await mainVideos.count()) > 0
      ? mainVideos
      : page.locator(`video${SKIP_PLAYERS}`).filter({ visible: true });
  const playCount = await play.count();
  if (playCount > 1 || (playCount === 0 && (await video.count()) !== 1)) {
    return [];
  }

  let lastSource: string | undefined;
  let stableSamples = 0;
  try {
    if (playCount === 1) {
      await play.click({ timeout: 1000 });
    } else {
      await video.evaluate(
        (element) => {
          void (element as HTMLVideoElement).play().catch(() => {
            /* Media requests can be blocked by the crawler. */
          });
        },
        undefined,
        { timeout: 1000 },
      );
    }

    // Sample the player rather than page-wide network traffic. A preroll can
    // briefly take over the same player, so prefer its final stable source.
    for (let sample = 0; sample < 8 && !signal.aborted; sample++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      const source =
        (await video.count()) === 1
          ? await video.evaluate(
              (element) => {
                const player = element as HTMLVideoElement;
                return (
                  player.currentSrc || player.getAttribute("src") || undefined
                );
              },
              undefined,
              { timeout: 500 },
            )
          : undefined;
      stableSamples = source && source === lastSource ? stableSamples + 1 : 1;
      lastSource = source;
    }
  } catch {
    // A detached or unresponsive player should not fail the page crawl.
    return [];
  }
  signal.throwIfAborted();
  const url = mediaUrl(lastSource, page.url());
  return stableSamples >= 2 && url && !looksLikeAd(url) ? [url.href] : [];
}
