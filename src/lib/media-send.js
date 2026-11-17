/**
 * Outbound media (image, file, video) for the C4 send bridge: check, upload,
 * send, and confirm, returning one plain result for the agent.
 *
 * - Size is checked against Feishu's limits before any upload: images 10 MB
 *   (im/v1/images), files and MP4 video 30 MB (im/v1/files). An image over
 *   10 MB goes as a file attachment; anything over 30 MB is refused at once.
 *   Three Elaine videos (2026-10-26, 11-07, 11-08) failed upload with
 *   `234006 file size exceed` after the full upload wait.
 * - Every message carries one `uuid` (Feishu dedupes requests with the same
 *   uuid for an hour), so no retry inside this run can create a second copy.
 * - A send that ends without Feishu's answer (timeout, dropped connection,
 *   5xx) is checked by reading the chat back for the uploaded key. Only a
 *   confirmed "not there" is sent again; a check that cannot run is reported
 *   as unknown, never resent.
 *
 * Everything external is injectable so tests run without the Feishu API.
 */
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import axios from 'axios';
import { getProxyConfig } from './config.js';
import { getTenantToken, describeUploadError } from './upload.js';
import { chooseReplyTarget } from './reply-target.js';
import { uploadImage as defaultUploadImage, uploadFile as defaultUploadFile } from './message.js';

const MB = 1024 * 1024;
export const IMAGE_MAX_BYTES = 10 * MB;
export const FILE_MAX_BYTES = 30 * MB;
const MESSAGES_API = 'https://open.feishu.cn/open-apis/im/v1/messages';
const POST_TIMEOUT_MS = 15000;
const CHECK_TIMEOUT_MS = 8000;
/** Feishu needs a moment before a just-created message is listed. */
const CHECK_DELAY_MS = 3000;
/** Time kept back from the upload for sending and confirming. */
export const SEND_RESERVE_MS = 30000;

const mb = bytes => `${(bytes / MB).toFixed(1)} MB`;

/**
 * Decide how a `[MEDIA:type]` file goes out, from its type and size only.
 * Returns { kind, msgType, uploadType, label, noun, note } or { refuse }.
 */
export function planMedia(type, filePath, size) {
  if (type === 'image') {
    if (size > FILE_MAX_BYTES) {
      return { refuse: `the image is ${mb(size)}, over Feishu's 10 MB image limit and its 30 MB file limit. Make it smaller than 10 MB and send it again.` };
    }
    if (size > IMAGE_MAX_BYTES) {
      return {
        kind: 'file', msgType: 'file', uploadType: 'stream', label: '[sent file]', noun: 'image',
        note: `the image is ${mb(size)}, over Feishu's 10 MB image limit, so it went as a file attachment`,
      };
    }
    return { kind: 'image', msgType: 'image', label: '[sent image]', noun: 'image' };
  }
  if (type !== 'file' && type !== 'video') {
    throw new Error(`Unsupported media type: ${type}`);
  }
  const isVideo = type === 'video' || path.extname(filePath).toLowerCase() === '.mp4';
  const noun = isVideo ? 'video' : 'file';
  if (size > FILE_MAX_BYTES) {
    return { refuse: `the ${noun} is ${mb(size)}, over Feishu's 30 MB limit for videos and files. Compress or split it below 30 MB and send it again.` };
  }
  return isVideo
    ? { kind: 'file', msgType: 'media', uploadType: 'mp4', label: '[sent video]', noun }
    : { kind: 'file', msgType: 'file', uploadType: undefined, label: '[sent file]', noun };
}

/**
 * One create or reply call. Returns
 *   { status: 'sent', messageId } | { status: 'failed', reason } | { status: 'unknown', reason }.
 * 'failed' only when Feishu answered with an error code: nothing was sent.
 */
export async function postMessage({ replyTo, chatId, msgType, content, uuid, timeoutMs = POST_TIMEOUT_MS }, { http = axios } = {}) {
  let token;
  try {
    token = await getTenantToken({ http, timeoutMs });
  } catch (err) {
    return { status: 'failed', reason: `no Feishu token: ${describeUploadError(err)}` };
  }
  const request = replyTo
    ? { url: `${MESSAGES_API}/${encodeURIComponent(replyTo)}/reply`, data: { msg_type: msgType, content, uuid } }
    : { url: `${MESSAGES_API}?receive_id_type=chat_id`, data: { receive_id: chatId, msg_type: msgType, content, uuid } };
  try {
    const res = await http({
      method: 'POST',
      ...request,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      timeout: timeoutMs,
      proxy: getProxyConfig(),
    });
    const body = res?.data;
    if (body?.code === 0 && body.data?.message_id) return { status: 'sent', messageId: body.data.message_id };
    return { status: 'failed', reason: `code ${body?.code}, ${body?.msg}` };
  } catch (err) {
    const httpStatus = err?.response?.status;
    const body = err?.response?.data;
    // A 4xx with Feishu's own code is a definite refusal. No answer, or a
    // gateway 5xx, may have been accepted: the outcome is unknown.
    if (httpStatus && httpStatus < 500 && body && typeof body === 'object' && body.code != null) {
      return { status: 'failed', reason: describeUploadError(err) };
    }
    return { status: 'unknown', reason: describeUploadError(err) };
  }
}

/**
 * Read the chat (or topic thread) back for a bot message carrying `key`.
 * Returns its message id, or null when it is not there. Throws when the
 * chat cannot be read.
 */
export async function findSentMessage({ chatId, thread, key, sinceMs, timeoutMs = CHECK_TIMEOUT_MS }, { http = axios } = {}) {
  const token = await getTenantToken({ http, timeoutMs });
  const params = new URLSearchParams({
    container_id_type: thread ? 'thread' : 'chat',
    container_id: thread || chatId,
    start_time: String(Math.floor(sinceMs / 1000) - 5),
    sort_type: 'ByCreateTimeDesc',
    page_size: '20',
  });
  const res = await http({
    method: 'GET',
    url: `${MESSAGES_API}?${params}`,
    headers: { Authorization: `Bearer ${token}` },
    timeout: timeoutMs,
    proxy: getProxyConfig(),
  });
  const body = res?.data;
  if (body?.code !== 0) throw new Error(`code ${body?.code}, ${body?.msg}`);
  const hit = (body.data?.items || []).find(item =>
    item.sender?.sender_type === 'app' && String(item.body?.content || '').includes(key));
  return hit ? hit.message_id : null;
}

/**
 * Upload and send one media file. Returns
 *   { status: 'sent' | 'not_sent' | 'unknown', text, messageId?, recordLabel }
 * where `text` is the sentence the agent reads. Never throws for an API
 * outcome; throws only for a programming error such as an unknown type.
 */
export async function sendMediaFile({ endpoint, type, filePath, deadline }, deps = {}) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const uploadImage = deps.uploadImage ?? defaultUploadImage;
  const uploadFile = deps.uploadFile ?? defaultUploadFile;
  const post = deps.postMessage ?? (args => postMessage(args, deps));
  const find = deps.findSentMessage ?? (args => findSentMessage(args, deps));
  const size = deps.fileSize ?? (p => fs.statSync(p).size);
  const end = deadline ?? now() + 125000;

  const trimmedPath = filePath.trim();
  let bytes;
  try {
    bytes = size(trimmedPath);
  } catch (err) {
    return notSent(`the file cannot be read (${err.code || err.message}).`);
  }
  const plan = planMedia(type, trimmedPath, bytes);
  if (plan.refuse) return notSent(plan.refuse);

  // Upload. An upload only returns a key; it never puts anything in the chat.
  const uploadDeps = { deadlineMs: Math.max(0, end - now() - SEND_RESERVE_MS) };
  const up = plan.kind === 'image'
    ? await uploadImage(trimmedPath, 'message', uploadDeps)
    : await uploadFile(trimmedPath, plan.uploadType, uploadDeps);
  const key = plan.kind === 'image' ? up.imageKey : up.fileKey;
  if (!up.success || !key) {
    if (/234006/.test(up.message || '')) {
      return notSent(`Feishu says the ${plan.noun} (${mb(bytes)}) is over its upload size limit (10 MB for images, 30 MB for videos and files). Make it smaller and send it again.`);
    }
    return notSent(`the ${plan.noun} upload to Feishu failed (${up.message}). Nothing reached the chat, so it is safe to send it again.`);
  }

  const content = JSON.stringify(plan.kind === 'image' ? { image_key: key } : { file_key: key });
  const uuid = crypto.randomUUID();
  const { chatId, root, parent, thread } = endpoint;
  const replyTarget = chooseReplyTarget(endpoint);
  // Existing routing: reply to parent, then to the topic root, then the chat.
  const targets = [];
  if (replyTarget) targets.push(replyTarget);
  if (replyTarget && parent && root && parent !== root) targets.push(root);
  targets.push(null);

  const sentText = (messageId, how = '') => {
    const what = plan.note ? `${plan.note}` : `the ${plan.noun} is in the chat`;
    return { status: 'sent', messageId, recordLabel: plan.label, text: `sent: ${what}${how} (message ${messageId}).` };
  };
  const left = () => end - now();
  let refused = '';

  for (const replyTo of targets) {
    let unanswered = null; // why the previous attempt at this target got no answer
    const since = now();
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (left() < 5000) {
        return unanswered
          ? unknown(`Feishu did not answer the send (${unanswered}) and there was no time left to check again`)
          : notSent(`there was no time left to send the ${plan.noun} after the upload. Nothing reached the chat, so it is safe to send it again.`);
      }
      const r = await post({ replyTo, chatId, msgType: plan.msgType, content, uuid, timeoutMs: Math.min(POST_TIMEOUT_MS, left() - 2000) });
      if (r.status === 'sent') return sentText(r.messageId);
      if (r.status === 'failed') {
        // After an unanswered send a refusal proves nothing: the first may have landed.
        if (unanswered) return unknown(`Feishu did not answer the first send (${unanswered}) and refused the second (${r.reason})`);
        refused = r.reason;
        console.warn(`[feishu] ${plan.noun} ${replyTo ? `reply to ${replyTo}` : 'send'} refused (${r.reason})`);
        break; // nothing was sent: try the next routing target
      }
      unanswered = r.reason;
      await sleep(CHECK_DELAY_MS);
      let found;
      try {
        found = await find({ chatId, thread: replyTo ? thread : null, key, sinceMs: since });
      } catch (err) {
        return unknown(`Feishu did not answer the send (${r.reason}) and the chat could not be read (${err.message})`);
      }
      if (found) return sentText(found, ', confirmed by reading the chat after Feishu did not answer');
      if (attempt === 2) return unknown(`Feishu did not answer twice (${r.reason}) and the ${plan.noun} is not in the chat yet`);
      console.warn(`[feishu] ${plan.noun} send got no answer (${r.reason}) and is not in the chat; sending once more with the same uuid`);
    }
  }
  return notSent(`Feishu refused the ${plan.noun} message (${refused}). Nothing reached the chat.`);

  function unknown(why) {
    return {
      status: 'unknown', recordLabel: plan.label,
      text: `unknown: ${why}. Do not send it again yet: ask the user whether the ${plan.noun} arrived.`,
    };
  }
}

function notSent(why) {
  return { status: 'not_sent', text: `not sent: ${why}` };
}
