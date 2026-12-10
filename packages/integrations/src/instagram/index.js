// Instagram (#35): reads, publishing and comment moderation on a connected Instagram Business or Creator account, through Instagram Login.
import {
  accessOf,
  connected,
  count,
  nullable,
  object,
  output,
  str,
} from '../schema.js';
import {
  ACCOUNT_METRICS,
  MEDIA_METRICS,
  parseInstagramInput,
  runInstagram,
} from './api.js';

const media = output({
  id: str,
  media_type: nullable,
  caption: nullable,
  permalink: nullable,
  media_url: nullable,
  thumbnail_url: nullable,
  timestamp: nullable,
  like_count: count,
  comments_count: count,
});
const comments = output({
  comments: {
    type: 'array',
    items: output({
      id: str,
      text: nullable,
      username: nullable,
      timestamp: nullable,
      like_count: count,
    }),
  },
});
const id = (description) => ({
  type: 'string',
  pattern: '^[0-9]{1,30}$',
  description,
});
const max = (top) => ({
  type: 'integer',
  minimum: 1,
  maximum: 50,
  default: top,
  description: 'Results, 1–50.',
});
const date = (description) => ({
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description,
});
const metrics = (allowed) => ({
  type: 'array',
  minItems: 1,
  maxItems: 10,
  items: { type: 'string', enum: allowed },
});
const tool = (
  toolId,
  scope,
  title,
  summary,
  description,
  properties,
  required,
  out,
  write = false,
) => ({
  ...accessOf(write),
  id: toolId,
  title,
  summary,
  description,
  scope,
  input: object(properties, required),
  output: out,
  ...connected(toolId, parseInstagramInput, runInstagram),
});
const BASIC = 'instagram_business_basic';
const COMMENTS = 'instagram_business_manage_comments';
const INSIGHTS = 'instagram_business_manage_insights';
const PUBLISH = 'instagram_business_content_publish';
const mediaUrl = (description) => ({
  type: 'string',
  format: 'uri',
  pattern: '^https://',
  maxLength: 2000,
  description,
});
const comment = id('Comment id.');

export default {
  id: 'instagram',
  contract: 1,
  kind: 'oauth',
  name: { en: 'Instagram', ko: '인스타그램' },
  description: {
    en: 'Read the profile, posts, comments and insights of the Instagram Business or Creator accounts people connect, publish posts, and reply to, hide or delete comments. Personal accounts cannot connect.',
    ko: '연결한 인스타그램 비즈니스·크리에이터 계정의 프로필, 게시물, 댓글, 인사이트를 보고, 게시물을 올리며, 댓글에 답글을 달거나 숨기거나 삭제합니다. 개인 계정은 연결할 수 없습니다.',
  },
  // No refresh token, user-info or revoke endpoint: core's `instagram` style keeps a long-lived token refreshed with itself. Meta documents no PKCE.
  oauth: {
    title: 'Instagram',
    authUrl: 'https://www.instagram.com/oauth/authorize',
    tokenUrl: 'https://api.instagram.com/oauth/access_token',
    allowedScopes: [BASIC, INSIGHTS, COMMENTS, PUBLISH],
    baseScopes: [BASIC],
    scopeSeparator: ',',
    pkce: false,
    style: 'instagram',
    reauthParams: { force_reauth: 'true' },
  },
  tools: [
    tool(
      'instagram.get_profile',
      BASIC,
      'Instagram profile',
      "The connected account's profile and follower, following and post counts.",
      '인스타그램 프로필',
      {},
      [],
      output({
        id: str,
        username: nullable,
        name: nullable,
        account_type: nullable,
        biography: nullable,
        website: nullable,
        profile_picture_url: nullable,
        followers_count: count,
        follows_count: count,
        media_count: count,
      }),
    ),
    tool(
      'instagram.list_media',
      BASIC,
      'Instagram posts',
      "The connected account's posts, newest first (stories are not included).",
      '인스타그램 게시물 목록',
      {
        max_results: max(10),
        since: date('Posted on or after this day, YYYY-MM-DD (UTC).'),
        until: date('Posted on or before this day, YYYY-MM-DD (UTC).'),
      },
      [],
      output({ media: { type: 'array', items: media } }),
    ),
    tool(
      'instagram.get_media',
      BASIC,
      'Instagram post',
      'One post of the connected account by id.',
      '인스타그램 게시물',
      { id: id('Media id.') },
      ['id'],
      media,
    ),
    tool(
      'instagram.list_media_children',
      BASIC,
      'Instagram carousel items',
      'The images and videos in a carousel post.',
      '인스타그램 캐러셀 항목',
      { id: id('Carousel media id.') },
      ['id'],
      output({ media: { type: 'array', items: media } }),
    ),
    tool(
      'instagram.list_comments',
      COMMENTS,
      'Instagram comments',
      'Top-level comments on a post, newest first.',
      '인스타그램 댓글',
      { media_id: id('Media id.'), max_results: max(20) },
      ['media_id'],
      comments,
    ),
    tool(
      'instagram.list_comment_replies',
      COMMENTS,
      'Instagram comment replies',
      'Replies to a comment.',
      '인스타그램 답글',
      { comment_id: id('Comment id.'), max_results: max(20) },
      ['comment_id'],
      comments,
    ),
    tool(
      'instagram.get_media_insights',
      INSIGHTS,
      'Instagram post insights',
      'Lifetime metrics of one post. Not every metric exists for every media type; data can lag up to 48 hours.',
      '인스타그램 게시물 인사이트',
      { id: id('Media id.'), metrics: metrics(MEDIA_METRICS) },
      ['id', 'metrics'],
      output({
        metrics: { type: 'array', items: output({ name: str, value: count }) },
      }),
    ),
    tool(
      'instagram.get_account_insights',
      INSIGHTS,
      'Instagram account insights',
      'Account totals over a date range of at most 30 days (UTC).',
      '인스타그램 계정 인사이트',
      {
        metrics: metrics(ACCOUNT_METRICS),
        since: date('First day, YYYY-MM-DD (UTC).'),
        until: date('Last day, YYYY-MM-DD (UTC).'),
      },
      ['metrics', 'since', 'until'],
      output({
        metrics: { type: 'array', items: output({ name: str, total: count }) },
      }),
    ),
    tool(
      'instagram.get_publishing_limit',
      BASIC,
      'Instagram publishing limit',
      'How many posts the connected account has published in the last 24 hours and its limit.',
      '인스타그램 게시 한도',
      {},
      [],
      output({ quota_usage: count, quota_total: count }),
    ),
    tool(
      'instagram.create_post',
      PUBLISH,
      'Instagram create post',
      'Publish an image, a video (as a Reel) or a 2-10 item carousel with an optional caption, or publish an existing container_id. If Instagram is still processing the media the result is status in_progress with a container_id: call again with that container_id to publish. An error after the container was created also carries container_id: retry with it instead of the media, or a second post may be created. Needs Meta app review for instagram_business_content_publish.',
      '인스타그램 게시물 올리기',
      {
        image_url: mediaUrl('Public https URL of one JPEG image.'),
        video_url: mediaUrl(
          'Public https URL of one video, published as a Reel.',
        ),
        items: {
          type: 'array',
          minItems: 2,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              image_url: mediaUrl('Image URL.'),
              video_url: mediaUrl('Video URL.'),
            },
            additionalProperties: false,
            description: 'Exactly one of image_url or video_url.',
          },
          description: 'Carousel items.',
        },
        container_id: id(
          'A container from an earlier in_progress result: publish it.',
        ),
        caption: { type: 'string', maxLength: 2200 },
      },
      [],
      output({ status: str, media_id: str, container_id: str }),
      'soft',
    ),
    tool(
      'instagram.reply_to_comment',
      COMMENTS,
      'Instagram reply to comment',
      "Reply publicly to a comment on the connected account's post.",
      '인스타그램 댓글에 답글 달기',
      {
        comment_id: comment,
        message: { type: 'string', minLength: 1, maxLength: 2200 },
      },
      ['comment_id', 'message'],
      output({ id: str }),
      'soft',
    ),
    tool(
      'instagram.hide_comment',
      COMMENTS,
      'Instagram hide comment',
      "Hide a comment on the connected account's post, or show it again with hide false.",
      '인스타그램 댓글 숨기기',
      { comment_id: comment, hide: { type: 'boolean' } },
      ['comment_id', 'hide'],
      output({ hidden: { type: 'boolean' } }),
      true,
    ),
    tool(
      'instagram.delete_comment',
      COMMENTS,
      'Instagram delete comment',
      "Permanently delete a comment on the connected account's post.",
      '인스타그램 댓글 삭제',
      { comment_id: comment },
      ['comment_id'],
      output({ deleted: { type: 'boolean' } }),
      true,
    ),
  ],
};
