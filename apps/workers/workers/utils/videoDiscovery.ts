import { load } from "cheerio";

import type { Page, Request, Response } from "patchright";

function mediaUrl(value: string | undefined, pageUrl: string) {
  if (!value) {
    return;
  }
  const url = URL.parse(value, pageUrl);
  if (
    url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password
  ) {
    return url;
  }
}

function isMediaFile(url: URL) {
  return /\.(?:mp4|webm|mov|m4v|m3u8|mpd)$/i.test(url.pathname);
}

const VIDEO_EMBED_HOSTS = new Set([
  "www.youtube.com",
  "www.youtube-nocookie.com",
  "player.vimeo.com",
  "www.dailymotion.com",
]);

export function findMediaUrls(html: string, pageUrl: string): string[] {
  const $ = load(html);
  const urls = new Set<string>();

  $(
    'video[src], video source[src], meta[property^="og:video"], [itemtype$="/VideoObject"] [itemprop="contentUrl"], iframe[src]',
  ).each((_, element) => {
    const node = $(element);
    const url = mediaUrl(
      node.attr("src") ?? node.attr("content") ?? node.attr("href"),
      pageUrl,
    );
    if (
      url &&
      (element.tagName !== "iframe" ||
        isMediaFile(url) ||
        VIDEO_EMBED_HOSTS.has(url.hostname))
    ) {
      urls.add(url.href);
    }
    return urls.size < 5;
  });

  return [...urls];
}

// Only activate predictable video controls. Normal crawler request guards
// remain in force, including the route that blocks media bodies.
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
  const play = page.locator(PLAY_CONTROLS).filter({ visible: true }).first();
  const video = page.locator("video").filter({ visible: true }).first();
  const hasPlayControl = await play.isVisible();
  if (!hasPlayControl && !(await video.isVisible())) {
    return [];
  }

  const urls = new Set<string>();
  const onRequest = (request: Request) => {
    const url = mediaUrl(request.url(), page.url());
    if (
      request.method() === "GET" &&
      url &&
      (isMediaFile(url) || request.headers()["sec-fetch-dest"] === "video") &&
      urls.size < 5
    ) {
      urls.add(url.href);
    }
  };
  const onResponse = (response: Response) => {
    const url = mediaUrl(response.url(), page.url());
    const contentType = response.headers()["content-type"] ?? "";
    if (
      response.ok() &&
      response.request().method() === "GET" &&
      url &&
      /^(?:video\/|application\/(?:vnd\.apple\.mpegurl|dash\+xml|x-mpegurl))/i.test(
        contentType,
      ) &&
      urls.size < 5
    ) {
      urls.add(url.href);
    }
  };

  page.on("request", onRequest);
  page.on("response", onResponse);
  try {
    if (hasPlayControl) {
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
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, 2500);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
  } catch {
    // A detached or unresponsive player should not fail the page crawl.
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
  }
  signal.throwIfAborted();
  return [
    ...new Set([...urls, ...findMediaUrls(await page.content(), page.url())]),
  ].slice(0, 5);
}
