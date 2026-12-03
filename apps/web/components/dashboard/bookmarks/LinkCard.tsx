"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTranslation } from "@/lib/i18n/client";
import { cn } from "@/lib/utils";
import { Play } from "lucide-react";
import { useUserSettings } from "@/lib/userSettings";

import type { ZBookmarkTypeLink } from "@karakeep/shared/types/bookmarks";
import {
  getBookmarkLinkImageUrl,
  getBookmarkTitle,
  getBookmarkVideoPosterUrl,
  getSourceUrl,
  isBookmarkStillCrawling,
  isVideoCenteredLink,
} from "@karakeep/shared/utils/bookmarkUtils";

import { BookmarkLayoutAdaptingCard } from "./BookmarkLayoutAdaptingCard";
import FooterLinkURL from "./FooterLinkURL";

const useOnClickUrl = (bookmark: ZBookmarkTypeLink) => {
  const userSettings = useUserSettings();
  return {
    urlTarget:
      userSettings.bookmarkClickAction === "open_original_link"
        ? ("_blank" as const)
        : ("_self" as const),
    onClickUrl:
      userSettings.bookmarkClickAction === "expand_bookmark_preview"
        ? `/dashboard/preview/${bookmark.id}`
        : bookmark.content.url,
  };
};

function LinkTitle({ bookmark }: { bookmark: ZBookmarkTypeLink }) {
  const { onClickUrl, urlTarget } = useOnClickUrl(bookmark);
  const parsedUrl = new URL(bookmark.content.url);
  return (
    <Link href={onClickUrl} target={urlTarget} rel="noreferrer">
      {getBookmarkTitle(bookmark) ?? parsedUrl.host}
    </Link>
  );
}

function LinkImage({
  bookmark,
  className,
}: {
  bookmark: ZBookmarkTypeLink;
  className?: string;
}) {
  const { onClickUrl, urlTarget } = useOnClickUrl(bookmark);
  const link = bookmark.content;

  const imgComponent = (url: string, unoptimized: boolean) => (
    <Image
      unoptimized={unoptimized}
      className={className}
      alt="card banner"
      fill={true}
      src={url}
    />
  );

  const imageDetails = getBookmarkLinkImageUrl(link);

  let img: React.ReactNode;
  if (isBookmarkStillCrawling(bookmark)) {
    img = imgComponent("/blur.avif", false);
  } else if (imageDetails) {
    img = imgComponent(imageDetails.url, true);
  } else {
    // No image found
    // A dummy white pixel for when there's no image.
    img = imgComponent(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAA1JREFUGFdj+P///38ACfsD/QVDRcoAAAAASUVORK5CYII=",
      true,
    );
  }

  return (
    <Link
      href={onClickUrl}
      target={urlTarget}
      rel="noreferrer"
      className={className}
    >
      <div className="relative size-full flex-1">{img}</div>
    </Link>
  );
}

function LinkVideo({
  bookmark,
  className,
}: {
  bookmark: ZBookmarkTypeLink;
  className: string;
}) {
  const { t } = useTranslation();
  const [playingAssetId, setPlayingAssetId] = useState<string>();
  const link = bookmark.content;
  const assetId = link.videoAssetId;
  const poster = getBookmarkVideoPosterUrl(link);
  const title = getBookmarkTitle(bookmark) ?? t("common.video");

  if (assetId && playingAssetId === assetId) {
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption -- archived videos do not include caption tracks
      <video
        className={cn(className, "bg-black object-contain")}
        src={`/api/assets/${assetId}`}
        poster={poster}
        aria-label={title}
        controls
        playsInline
        autoPlay
      />
    );
  }

  return (
    <button
      type="button"
      aria-label={`${t("common.video")} ? ${title}`}
      className={cn(
        className,
        "relative grid place-items-center overflow-hidden bg-black text-white focus-visible:outline-2 focus-visible:outline-offset-[-3px]",
      )}
      onClick={() => setPlayingAssetId(assetId ?? undefined)}
    >
      {poster && (
        <Image unoptimized alt="" fill className={className} src={poster} />
      )}
      <span className="relative flex size-11 items-center justify-center rounded-full bg-black/70">
        <Play aria-hidden className="size-5 fill-current" />
      </span>
    </button>
  );
}

export default function LinkCard({
  bookmark: bookmarkLink,
  className,
  bookmarkIndex,
}: {
  bookmark: ZBookmarkTypeLink;
  className?: string;
  bookmarkIndex?: number;
}) {
  return (
    <BookmarkLayoutAdaptingCard
      title={<LinkTitle bookmark={bookmarkLink} />}
      footer={<FooterLinkURL url={getSourceUrl(bookmarkLink)} />}
      bookmark={bookmarkLink}
      wrapTags={false}
      image={(_layout, className) =>
        isVideoCenteredLink(bookmarkLink.content) ? (
          <LinkVideo className={className} bookmark={bookmarkLink} />
        ) : (
          <LinkImage className={className} bookmark={bookmarkLink} />
        )
      }
      className={className}
      bookmarkIndex={bookmarkIndex}
    />
  );
}
