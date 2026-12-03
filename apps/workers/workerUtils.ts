import { and, eq } from "drizzle-orm";

import { db, KarakeepDBTransaction } from "@karakeep/db";
import {
  assets,
  AssetTypes,
  bookmarkLists,
  bookmarks,
  bookmarksInLists,
} from "@karakeep/db/schema";

type DBAssetType = typeof assets.$inferInsert;
export function updateAsset(
  oldAssetId: string | undefined,
  newAsset: DBAssetType,
  txn: KarakeepDBTransaction,
) {
  if (oldAssetId) {
    txn.delete(assets).where(eq(assets.id, oldAssetId)).run();
  }

  txn.insert(assets).values(newAsset).run();
}

export async function getBookmarkDetails(bookmarkId: string) {
  const bookmark = await db.query.bookmarks.findFirst({
    where: eq(bookmarks.id, bookmarkId),
    with: {
      link: true,
      assets: true,
    },
  });

  if (!bookmark || !bookmark.link) {
    throw new Error("The bookmark either doesn't exist or is not a link");
  }
  return {
    url: bookmark.link.url,
    userId: bookmark.userId,
    createdAt: bookmark.createdAt,
    crawledAt: bookmark.link.crawledAt,
    readerViewStatus: bookmark.link.readerViewStatus,
    probeMetadataAt: bookmark.link.probeMetadataAt,
    screenshotAssetId: bookmark.assets.find(
      (a) => a.assetType == AssetTypes.LINK_SCREENSHOT,
    )?.id,
    pdfAssetId: bookmark.assets.find((a) => a.assetType == AssetTypes.LINK_PDF)
      ?.id,
    imageAssetId: bookmark.assets.find(
      (a) => a.assetType == AssetTypes.LINK_BANNER_IMAGE,
    )?.id,
    fullPageArchiveAssetId: bookmark.assets.find(
      (a) => a.assetType == AssetTypes.LINK_FULL_PAGE_ARCHIVE,
    )?.id,
    videoAssetId: bookmark.assets.find(
      (a) => a.assetType == AssetTypes.LINK_VIDEO,
    )?.id,
    videoPosterAssetId: bookmark.assets.find(
      (a) => a.assetType === AssetTypes.LINK_VIDEO_POSTER,
    )?.id,
    precrawledArchiveAssetId: bookmark.assets
      .filter((a) => a.assetType == AssetTypes.LINK_PRECRAWLED_ARCHIVE)
      .at(-1)?.id,
    contentAssetId: bookmark.assets.find(
      (a) => a.assetType == AssetTypes.LINK_HTML_CONTENT,
    )?.id,
  };
}

export async function hasEnabledListSetting(
  bookmarkId: string,
  userId: string,
  setting: "archiveVideos" | "useFlareSolverr",
): Promise<boolean> {
  const [list] = await db
    .select({ id: bookmarkLists.id })
    .from(bookmarksInLists)
    .innerJoin(bookmarkLists, eq(bookmarkLists.id, bookmarksInLists.listId))
    .where(
      and(
        eq(bookmarksInLists.bookmarkId, bookmarkId),
        eq(bookmarkLists.userId, userId),
        eq(bookmarkLists[setting], true),
      ),
    )
    .limit(1);
  return !!list;
}
