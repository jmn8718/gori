// YouTube (#34 reads, #65 writes) on a connected Google account. Writes and comment reads need youtube.force-ssl.
import { google } from '../google.js';
import { accessOf, connected, count, object, output, str } from '../schema.js';
import { parseYoutubeInput, runYoutube } from './api.js';

const YOUTUBE_READONLY = 'https://www.googleapis.com/auth/youtube.readonly';
const YOUTUBE_WRITE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const video = {
  id: str,
  title: str,
  channel_id: str,
  channel_title: str,
  published_at: str,
  description: str,
};
const videos = output({ videos: { type: 'array', items: output(video) } });
const deleted = output({ deleted: { type: 'boolean' } });
const created = output({ id: str });
const max = (top, description) => ({
  type: 'integer',
  minimum: 1,
  maximum: top,
  default: 10,
  description,
});
const channelId = {
  type: 'string',
  pattern: '^UC[A-Za-z0-9_-]{22}$',
  description: 'Channel id (UC…).',
};
const videoId = {
  type: 'string',
  pattern: '^[A-Za-z0-9_-]{11}$',
  description: '11-character video id.',
};
const playlistId = { type: 'string', pattern: '^[A-Za-z0-9_-]{2,64}$' };
const itemId = { type: 'string', pattern: '^[A-Za-z0-9_.-]{2,128}$' };
const privacy = {
  type: 'string',
  enum: ['private', 'unlisted', 'public'],
  default: 'private',
};
// On an update, leaving privacy out means unchanged, so no default: a client that fills defaults must not make a public video private.
const { default: _unused, ...updatePrivacy } = privacy;
const mine = {
  type: 'boolean',
  const: true,
  description: "The connected account's own channel.",
};
const tool = (
  id,
  title,
  summary,
  description,
  properties,
  required,
  out,
  write = false,
) => ({
  ...accessOf(write),
  id,
  title,
  summary,
  description,
  scope:
    write || id === 'youtube.list_comment_threads'
      ? YOUTUBE_WRITE
      : YOUTUBE_READONLY,
  input: object(properties, required),
  output: out,
  ...connected(id, parseYoutubeInput, runYoutube),
});

export default {
  id: 'youtube',
  contract: 1,
  kind: 'oauth',
  name: { en: 'YouTube', ko: '유튜브' },
  description: {
    en: 'Search YouTube and read videos, channels, playlists and subscriptions through the Google accounts people connect, and manage their playlists, videos, ratings and comments.',
    ko: '연결한 구글 계정으로 유튜브를 검색하고 동영상, 채널, 재생목록, 구독 정보를 읽으며, 재생목록, 동영상, 평가, 댓글을 관리합니다.',
  },
  oauth: google,
  tools: [
    tool(
      'youtube.search_videos',
      'YouTube video search',
      "Search YouTube videos. Costs 100 of the app's daily YouTube quota units; prefer the other tools when they answer.",
      '유튜브 동영상 검색',
      {
        query: { type: 'string', minLength: 1, maxLength: 200 },
        max_results: max(25, 'Results, 1–25.'),
      },
      ['query'],
      videos,
    ),
    tool(
      'youtube.get_video',
      'YouTube video details',
      'Details and view, like and comment counts of up to 50 videos by id.',
      '유튜브 동영상 정보',
      {
        ids: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: { type: 'string', pattern: '^[A-Za-z0-9_-]{11}$' },
          description: '11-character video ids.',
        },
      },
      ['ids'],
      output({
        videos: {
          type: 'array',
          items: output({
            ...video,
            duration: str,
            view_count: count,
            like_count: count,
            comment_count: count,
          }),
        },
      }),
    ),
    tool(
      'youtube.list_my_videos',
      'My YouTube uploads',
      "The connected account's own uploaded videos, newest first.",
      '내 유튜브 채널 동영상',
      { max_results: max(50, 'Results, 1–50.') },
      [],
      videos,
    ),
    tool(
      'youtube.get_channel',
      'YouTube channel',
      "A channel's profile and counts. Give exactly one of id, handle or mine.",
      '유튜브 채널 정보',
      {
        id: channelId,
        handle: {
          type: 'string',
          pattern: '^@?[^\\s@/?#&]{3,30}$',
          description: 'Channel handle, with or without @, in any script.',
        },
        mine,
      },
      [],
      output({
        id: str,
        title: str,
        description: str,
        handle: str,
        published_at: str,
        subscriber_count: count,
        video_count: count,
        view_count: count,
        uploads_playlist_id: str,
      }),
    ),
    tool(
      'youtube.list_channel_videos',
      'YouTube channel uploads',
      "A channel's uploaded videos, newest first.",
      '유튜브 채널 동영상',
      { channel_id: channelId, max_results: max(50, 'Results, 1–50.') },
      ['channel_id'],
      videos,
    ),
    tool(
      'youtube.list_playlists',
      'YouTube playlists',
      "A channel's playlists. Give exactly one of channel_id or mine.",
      '유튜브 재생목록',
      { channel_id: channelId, mine, max_results: max(50, 'Results, 1–50.') },
      [],
      output({
        playlists: {
          type: 'array',
          items: output({
            id: str,
            title: str,
            description: str,
            published_at: str,
            item_count: count,
          }),
        },
      }),
    ),
    tool(
      'youtube.list_playlist_items',
      'YouTube playlist videos',
      'The videos in a playlist, in playlist order.',
      '유튜브 재생목록 동영상',
      {
        playlist_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{2,64}$' },
        max_results: max(50, 'Results, 1–50.'),
      },
      ['playlist_id'],
      videos,
    ),
    tool(
      'youtube.list_subscriptions',
      'YouTube subscriptions',
      'Channels the connected account subscribes to.',
      '유튜브 구독 채널',
      { max_results: max(50, 'Results, 1–50.') },
      [],
      output({
        channels: {
          type: 'array',
          items: output({ id: str, title: str, description: str }),
        },
      }),
    ),
    tool(
      'youtube.list_categories',
      'YouTube video categories',
      'Video categories for a region (default KR).',
      '유튜브 동영상 카테고리',
      {
        region_code: {
          type: 'string',
          pattern: '^[A-Za-z]{2}$',
          default: 'KR',
          description: 'ISO 3166-1 alpha-2 country code.',
        },
      },
      [],
      output({
        categories: { type: 'array', items: output({ id: str, title: str }) },
      }),
    ),
    tool(
      'youtube.create_playlist',
      'YouTube create playlist',
      'Create a playlist (private by default). Costs 50 YouTube quota units.',
      '유튜브 재생목록 만들기',
      {
        title: { type: 'string', minLength: 1, maxLength: 150 },
        description: { type: 'string', maxLength: 5000 },
        privacy,
      },
      ['title'],
      created,
      'soft',
    ),
    tool(
      'youtube.update_playlist',
      'YouTube update playlist',
      "Change a playlist's title, description or privacy (at least one). Costs 50 YouTube quota units.",
      '유튜브 재생목록 수정',
      {
        id: playlistId,
        title: { type: 'string', minLength: 1, maxLength: 150 },
        description: { type: 'string', maxLength: 5000 },
        privacy: updatePrivacy,
      },
      ['id'],
      created,
      true,
    ),
    tool(
      'youtube.delete_playlist',
      'YouTube delete playlist',
      'Delete a playlist. Costs 50 YouTube quota units.',
      '유튜브 재생목록 삭제',
      { id: playlistId },
      ['id'],
      deleted,
      true,
    ),
    tool(
      'youtube.add_playlist_item',
      'YouTube add video to playlist',
      'Add a video to a playlist, at the end or at a position. Costs 50 YouTube quota units.',
      '유튜브 재생목록에 동영상 추가',
      {
        playlist_id: playlistId,
        video_id: videoId,
        position: {
          type: 'integer',
          minimum: 0,
          description: 'Zero-based position; omitted appends.',
        },
      },
      ['playlist_id', 'video_id'],
      created,
      'soft',
    ),
    tool(
      'youtube.delete_playlist_item',
      'YouTube remove playlist item',
      'Remove an item from a playlist by its playlist item id (the id add_playlist_item returns). Costs 50 YouTube quota units.',
      '유튜브 재생목록 항목 삭제',
      { id: itemId },
      ['id'],
      deleted,
      true,
    ),
    tool(
      'youtube.update_video',
      'YouTube update video',
      "Change a video's title, description, tags, category or privacy (at least one). Costs 50 YouTube quota units.",
      '유튜브 동영상 수정',
      {
        id: videoId,
        title: { type: 'string', minLength: 1, maxLength: 100 },
        description: { type: 'string', maxLength: 5000 },
        tags: {
          type: 'array',
          maxItems: 30,
          items: { type: 'string', minLength: 1, maxLength: 500 },
        },
        category_id: {
          type: 'string',
          pattern: '^\\d{1,4}$',
          description: 'From youtube.list_categories.',
        },
        privacy: updatePrivacy,
      },
      ['id'],
      created,
      true,
    ),
    tool(
      'youtube.delete_video',
      'YouTube delete video',
      'Permanently delete a video. Costs 50 YouTube quota units.',
      '유튜브 동영상 삭제',
      { id: videoId },
      ['id'],
      deleted,
      true,
    ),
    tool(
      'youtube.rate_video',
      'YouTube rate video',
      'Like, dislike or clear the rating of a video. Costs 50 YouTube quota units.',
      '유튜브 동영상 평가',
      {
        id: videoId,
        rating: { type: 'string', enum: ['like', 'dislike', 'none'] },
      },
      ['id', 'rating'],
      output({ id: str, rating: str }),
      'soft',
    ),
    tool(
      'youtube.list_comment_threads',
      'YouTube comments',
      'Top-level comments of a video with reply counts.',
      '유튜브 댓글 목록',
      {
        video_id: videoId,
        max_results: { ...max(100, 'Results, 1–100.'), default: 20 },
        order: { type: 'string', enum: ['time', 'relevance'], default: 'time' },
      },
      ['video_id'],
      output({
        threads: {
          type: 'array',
          items: output({
            id: str,
            comment_id: str,
            author: str,
            text: str,
            like_count: count,
            reply_count: count,
            published_at: str,
          }),
        },
      }),
    ),
    tool(
      'youtube.post_comment',
      'YouTube post comment',
      'Post a top-level comment on a video. Costs 50 YouTube quota units.',
      '유튜브 댓글 작성',
      {
        video_id: videoId,
        text: { type: 'string', minLength: 1, maxLength: 10000 },
      },
      ['video_id', 'text'],
      created,
      'soft',
    ),
    tool(
      'youtube.reply_to_comment',
      'YouTube reply to comment',
      'Reply to a comment. Costs 50 YouTube quota units.',
      '유튜브 댓글 답글',
      {
        comment_id: itemId,
        text: { type: 'string', minLength: 1, maxLength: 10000 },
      },
      ['comment_id', 'text'],
      created,
      'soft',
    ),
    tool(
      'youtube.delete_comment',
      'YouTube delete comment',
      'Delete a comment. Costs 50 YouTube quota units.',
      '유튜브 댓글 삭제',
      { id: itemId },
      ['id'],
      deleted,
      true,
    ),
    tool(
      'youtube.moderate_comment',
      'YouTube moderate comment',
      "Set a comment on the account's own channel to heldForReview, published or rejected. Costs 50 YouTube quota units.",
      '유튜브 댓글 관리',
      {
        id: itemId,
        status: {
          type: 'string',
          enum: ['heldForReview', 'published', 'rejected'],
        },
      },
      ['id', 'status'],
      output({ id: str, status: str }),
      true,
    ),
  ],
};
