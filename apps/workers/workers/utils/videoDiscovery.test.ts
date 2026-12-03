import { expect, it, vi } from "vitest";

import type { Page } from "patchright";

import { findMediaUrls, observeVideoPlayback } from "./videoDiscovery";

const pageUrl = "https://example.com/article";

it("selects the main video and ignores a marked ad and an unrelated iframe", () => {
  expect(
    findMediaUrls(
      `<aside data-ad-slot><video src="/promotion.mp4"></video></aside>
       <main><video poster="/preview.jpg"><source src="/clip.mp4"></video></main>
       <iframe src="https://example.org/advertisement"></iframe>`,
      pageUrl,
    ),
  ).toEqual(["https://example.com/clip.mp4"]);
});

it("skips an unrelated clip while the main player has no source", () => {
  expect(
    findMediaUrls(
      `<aside><video src="/promotion.mp4"></video></aside>
       <main><video poster="/preview.jpg"></video></main>`,
      pageUrl,
    ),
  ).toEqual([]);
});

it("skips competing players without corroborating page metadata", () => {
  const players =
    '<main><video src="/promo.mp4"></video><video src="/clip.mp4"></video></main>';
  expect(findMediaUrls(players, pageUrl)).toEqual([]);
  expect(
    findMediaUrls(
      '<meta property="og:video" content="/clip.mp4">' + players,
      pageUrl,
    ),
  ).toEqual(["https://example.com/clip.mp4"]);
});

async function observeSources(sources: string[]) {
  vi.useFakeTimers();
  try {
    const control = {
      filter: () => control,
      count: async () => 1,
      click: vi.fn(),
      evaluate: vi.fn().mockImplementation(() => sources.shift()),
    };
    const page = {
      locator: () => control,
      url: () => pageUrl,
    } as unknown as Page;
    const pending = observeVideoPlayback(page, new AbortController().signal);
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

it("prefers the stable source after a preroll", async () => {
  await expect(
    observeSources([
      "/promo.mp4",
      "/promo.mp4",
      ...Array<string>(6).fill("/clip.mp4"),
    ]),
  ).resolves.toEqual(["https://example.com/clip.mp4"]);
});

it("skips a player still pointing at an ad", async () => {
  await expect(
    observeSources(Array<string>(8).fill("/ads/preroll.mp4")),
  ).resolves.toEqual([]);
});
