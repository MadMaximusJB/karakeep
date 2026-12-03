import fs from "fs";
import * as os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import { execa } from "execa";

import { db } from "@karakeep/db";
import { assets, AssetTypes } from "@karakeep/db/schema";
import {
  addLogFields,
  ASSET_TYPES,
  newAssetId,
  QuotaService,
  saveAsset,
  saveAssetFromFile,
  silentDeleteAsset,
  StorageQuotaError,
  VideoWorkerQueue,
  ZVideoRequest,
  zvideoRequestSchema,
} from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";
import { DequeuedJob, getQueueClient } from "@karakeep/shared/queueing";
import { tryCatch } from "@karakeep/shared/tryCatch";
import { isVideoCenteredLink } from "@karakeep/shared/utils/bookmarkUtils";

import { workerStatsCounter } from "../metrics";
import {
  getProxyAgent,
  resolveValidatedRedirectUrl,
  selectRunProxies,
} from "../network";
import { withWorkerEventLog, withWorkerTracing } from "../workerTracing";
import {
  getBookmarkDetails,
  hasEnabledListSetting,
  updateAsset,
} from "../workerUtils";

const TMP_FOLDER = path.join(os.tmpdir(), "video_downloads");

export class VideoWorker {
  static async build() {
    logger.info("Starting video worker ...");

    return (await getQueueClient())!.createRunner<ZVideoRequest>(
      VideoWorkerQueue,
      {
        run: withWorkerTracing(
          "videoWorker.run",
          withWorkerEventLog("videoWorker.run", runWorker),
        ),
        onComplete: async () => {
          workerStatsCounter.labels("video", "completed").inc();
          return Promise.resolve();
        },
        onError: async (job) => {
          workerStatsCounter.labels("video", "failed").inc();
          if (job.numRetriesLeft == 0) {
            workerStatsCounter.labels("video", "failed_permanent").inc();
          }
          const jobId = job.id;
          logger.error(
            `[VideoCrawler][${jobId}] Video Download job failed: ${job.error}`,
          );
          return Promise.resolve();
        },
      },
      {
        pollIntervalMs: 1000,
        timeoutSecs: serverConfig.crawler.downloadVideoTimeout,
        concurrency: 1,
        validator: zvideoRequestSchema,
      },
    );
  }
}

function prepareYtDlpArguments(
  url: string,
  proxy: string | undefined,
  assetPath: string,
) {
  // yt-dlp performs its own HTTP requests and can follow redirects that this
  // process cannot validate. Full SSRF protection depends on an egress proxy or
  // network policy that blocks internal/private targets.
  const ytDlpArguments = [url];
  if (serverConfig.crawler.maxVideoDownloadSize > 0) {
    ytDlpArguments.push(
      "-f",
      `best[filesize<=?${serverConfig.crawler.maxVideoDownloadSize}M]`,
      "--max-filesize",
      `${serverConfig.crawler.maxVideoDownloadSize}M`,
    );
  }

  ytDlpArguments.push(...serverConfig.crawler.ytDlpArguments);
  ytDlpArguments.push("-o", assetPath);
  ytDlpArguments.push("--no-playlist");
  if (proxy) {
    ytDlpArguments.push("--proxy", proxy);
  }
  return ytDlpArguments;
}

async function runWorker(job: DequeuedJob<ZVideoRequest>) {
  const jobId = job.id;
  const { bookmarkId, onDemand } = job.data;
  addLogFields<"videoWorker.run">({ "bookmark.id": bookmarkId });

  const {
    url,
    userId,
    videoAssetId: oldVideoAssetId,
    videoPosterAssetId: oldPosterAssetId,
    readerViewStatus,
  } = await getBookmarkDetails(bookmarkId);

  const downloadEnabled = onDemand
    ? serverConfig.crawler.downloadVideoOnDemand
    : serverConfig.crawler.downloadVideo ||
      (!oldVideoAssetId &&
        (await hasEnabledListSetting(bookmarkId, userId, "archiveVideos")));
  if (!downloadEnabled) {
    logger.info(
      `[VideoCrawler][${jobId}] Skipping video download from "${url}", because it is disabled in the config.`,
    );
    return;
  }

  await fs.promises.mkdir(TMP_FOLDER, { recursive: true });
  const runProxy = selectRunProxies();
  const candidates = new Set(
    job.data.mediaUrls?.length ? job.data.mediaUrls : [url],
  );
  let video: Awaited<ReturnType<typeof downloadVideo>>;
  for (const candidate of candidates) {
    job.abortSignal.throwIfAborted();
    video = await downloadVideo(job, candidate, runProxy, candidate !== url);
    if (video) {
      break;
    }
  }
  if (!video) {
    return;
  }
  const { videoAssetId, assetPath, fileSize } = video;
  let poster: { id: string; size: number } | undefined;

  try {
    const quotaApproved = await QuotaService.checkStorageQuota(
      db,
      userId,
      fileSize,
    );

    if (isVideoCenteredLink({ url, videoAssetId, readerViewStatus })) {
      const { data: frame, error } = await tryCatch(
        execa(
          "ffmpeg",
          [
            "-v",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "file,pipe",
            "-format_whitelist",
            "mov,matroska,webm,mpegts,avi,flv,ogg,mpeg,asf",
            "-i",
            assetPath,
            "-map",
            "0:V:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=640:640:force_original_aspect_ratio=decrease",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "pipe:1",
          ],
          {
            encoding: "buffer",
            timeout: 8000,
            maxBuffer: 1024 * 1024,
            cancelSignal: job.abortSignal,
          },
        ),
      );
      job.abortSignal.throwIfAborted();
      if (error) {
        logger.info(`[VideoCrawler][${jobId}] Could not generate video poster`);
      }
      if (frame?.stdout.length) {
        const asset = Buffer.from(frame.stdout);
        const id = newAssetId();
        const { error: posterError } = await tryCatch(
          (async () => {
            const approval = await QuotaService.checkStorageQuota(
              db,
              userId,
              fileSize + asset.byteLength,
            );
            await saveAsset({
              userId,
              assetId: id,
              asset,
              metadata: { contentType: "image/jpeg" },
              quotaApproved: approval,
            });
          })(),
        );
        if (!posterError) {
          poster = { id, size: asset.byteLength };
        }
      }
    }

    await saveAssetFromFile({
      userId,
      assetId: videoAssetId,
      assetPath,
      metadata: { contentType: ASSET_TYPES.VIDEO_MP4 },
      quotaApproved,
    });

    db.transaction((txn) => {
      updateAsset(
        oldVideoAssetId,
        {
          id: videoAssetId,
          bookmarkId,
          userId,
          assetType: AssetTypes.LINK_VIDEO,
          contentType: ASSET_TYPES.VIDEO_MP4,
          size: fileSize,
        },
        txn,
      );
      if (oldPosterAssetId) {
        txn.delete(assets).where(eq(assets.id, oldPosterAssetId)).run();
      }
      if (poster) {
        txn
          .insert(assets)
          .values({
            ...poster,
            bookmarkId,
            userId,
            assetType: AssetTypes.LINK_VIDEO_POSTER,
            contentType: "image/jpeg",
            fileName: "video-poster.jpg",
          })
          .run();
      }
    });
    await Promise.all([
      silentDeleteAsset(userId, oldVideoAssetId),
      silentDeleteAsset(userId, oldPosterAssetId),
    ]);

    logger.info(
      `[VideoCrawler][${jobId}] Finished downloading video from "${url}" and adding it to the database`,
    );
  } catch (error) {
    await Promise.all([
      silentDeleteAsset(userId, videoAssetId),
      silentDeleteAsset(userId, poster?.id),
    ]);
    if (error instanceof StorageQuotaError) {
      logger.warn(
        `[VideoCrawler][${jobId}] Skipping video storage due to quota exceeded: ${error.message}`,
      );
      return;
    }
    throw error;
  } finally {
    await deleteLeftOverAssetFile(jobId, videoAssetId);
  }
}

async function downloadVideo(
  job: DequeuedJob<ZVideoRequest>,
  candidate: string,
  runProxy: ReturnType<typeof selectRunProxies>,
  discovered: boolean,
) {
  const label = discovered ? "discovered media URL" : "bookmark URL";
  const prefix = `[VideoCrawler][${job.id}]`;
  const videoAssetId = newAssetId();
  const outputPath = path.join(TMP_FOLDER, videoAssetId);
  try {
    const resolvedUrl = await resolveValidatedRedirectUrl(
      candidate,
      { signal: job.abortSignal },
      runProxy,
    );
    const proxy = getProxyAgent(resolvedUrl.href, runProxy);
    const args = prepareYtDlpArguments(
      resolvedUrl.href,
      proxy?.proxy.toString(),
      outputPath,
    );
    if (
      !job.data.onDemand &&
      !discovered &&
      !/\.(?:mp4|webm|mov|m4v|m3u8|mpd)$/i.test(resolvedUrl.pathname)
    ) {
      // The generic extractor can select unrelated media embedded on a page.
      args.push("--use-extractors", "default,-generic");
    }
    logger.info(`${prefix} Attempting video download from ${label}`);
    await execa("yt-dlp", args, { cancelSignal: job.abortSignal });

    const assetPath = await findAssetFile(videoAssetId);
    if (!assetPath) {
      return;
    }
    const { size: fileSize } = await fs.promises.stat(assetPath);
    const maxSizeMb = serverConfig.crawler.maxVideoDownloadSize;
    if (maxSizeMb > 0 && fileSize > maxSizeMb * 1024 * 1024) {
      logger.info(`${prefix} Downloaded video exceeds the size limit`);
      await deleteLeftOverAssetFile(job.id, videoAssetId);
      return;
    }
    return { videoAssetId, assetPath, fileSize };
  } catch (error) {
    await deleteLeftOverAssetFile(job.id, videoAssetId);
    job.abortSignal.throwIfAborted();
    const stderr =
      error && typeof error === "object" && "stderr" in error
        ? String(error.stderr)
        : "";
    if (
      stderr.includes("Unsupported URL:") ||
      stderr.includes("No media found")
    ) {
      logger.info(`${prefix} No supported video found at ${label}`);
      return;
    }
    // Discovered URLs can contain short-lived credentials in query strings.
    const forbidden = /\b403\b/.test(stderr);
    logger.warn(
      `${prefix} Video download from ${label} failed${forbidden ? " (HTTP 403)" : ""}`,
    );
  }
}

/**
 * Deletes leftover assets in case the download fails
 *
 * @param jobId the id of the job
 * @param assetId the id of the asset to delete
 */
async function deleteLeftOverAssetFile(
  jobId: string,
  assetId: string,
): Promise<void> {
  let assetFile;
  try {
    assetFile = await findAssetFile(assetId);
  } catch {
    // ignore exception, no asset file was found
    return;
  }
  if (!assetFile) {
    return;
  }
  logger.info(
    `[VideoCrawler][${jobId}] Deleting leftover video asset "${assetFile}".`,
  );
  try {
    await fs.promises.rm(assetFile);
  } catch {
    logger.error(
      `[VideoCrawler][${jobId}] Failed deleting leftover video asset "${assetFile}".`,
    );
  }
}

/**
 * yt-dlp automatically adds a file ending to the passed in filename --> we have to search it again in the folder
 *
 * @param assetId the id of the asset to search
 * @returns the path to the downloaded asset
 */
async function findAssetFile(assetId: string): Promise<string | null> {
  const files = await fs.promises.readdir(TMP_FOLDER);
  for (const file of files) {
    if (file.startsWith(assetId)) {
      return path.join(TMP_FOLDER, file);
    }
  }
  return null;
}
