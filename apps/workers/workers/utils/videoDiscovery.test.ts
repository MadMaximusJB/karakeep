import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

import type { Page } from "patchright";

import { findMediaUrls, observeVideoPlayback } from "./videoDiscovery";

it("resolves video sources and supported embeds without treating the poster as media", () => {
  expect(
    findMediaUrls(
      `<video poster="/preview.jpg"><source src="/clip.mp4"></video>
       <iframe src="https://player.vimeo.com/video/123"></iframe>
       <iframe src="https://example.org/advertisement"></iframe>
       <video src="blob:https://example.com/player"></video>`,
      "https://example.com/article",
    ),
  ).toEqual([
    "https://example.com/clip.mp4",
    "https://player.vimeo.com/video/123",
  ]);
});

it("records the manifest requested after activating a recognized player", async () => {
  vi.useFakeTimers();
  try {
    const events = new EventEmitter();
    const control = {
      filter: () => control,
      first: () => control,
      isVisible: async () => true,
      click: async () => {
        events.emit("request", {
          url: () => "https://example.com/stream.m3u8",
          method: () => "GET",
          headers: () => ({}),
        });
      },
    };
    const page = Object.assign(events, {
      locator: () => control,
      url: () => "https://example.com/article",
      content: async () => "",
    }) as unknown as Page;

    const pending = observeVideoPlayback(page, new AbortController().signal);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual(["https://example.com/stream.m3u8"]);
    expect(events.listenerCount("request")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
