/**
 * Outbound media for the C4 send bridge: check, upload, send, and confirm,
 * returning one plain result for the agent. sendMediaFile handles a [MEDIA:]
 * directive, sendBatch the messages of a native C4 attachment packet.
 *
 * - Size is checked against Feishu's limits before any upload: images 10 MB
 *   (im/v1/images), files and MP4 video 30 MB (im/v1/files). An image over
 *   10 MB goes as a file attachment; anything over 30 MB is refused at once.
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
export async function postMessage({ replyTo, replyInThread, chatId, msgType, content, uuid, timeoutMs = POST_TIMEOUT_MS }, { http = axios } = {}) {
  let token;
  try {
    token = await getTenantToken({ http, timeoutMs });
  } catch (err) {
    return { status: 'failed', reason: `no Feishu token: ${describeUploadError(err)}` };
  }
  const request = replyTo
    ? { url: `${MESSAGES_API}/${encodeURIComponent(replyTo)}/reply`, data: { msg_type: msgType, content, uuid, ...(replyInThread ? { reply_in_thread: true } : {}) } }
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

/** Time an upload may take so that sending and confirming still fit before `deadline`. */
export function uploadBudgetMs(deadline, now = Date.now()) {
  return Math.max(0, deadline - now - SEND_RESERVE_MS);
}

/**
 * Deliver one message without ever creating a second copy. Routing: reply to
 * `replyTarget`, then to the topic root, then a plain send to the chat; the
 * next target is tried only after Feishu refused the previous one. `key` is the
 * uploaded key to look for when Feishu does not answer; without one (text) the
 * same uuid alone makes the single resend safe.
 *
 * Returns { status: 'sent', messageId, confirmed } or
 * { status: 'not_sent' | 'unknown', reason, timedOut? }. Never throws.
 */
export async function deliverMessage({ endpoint, replyTarget, msgType, content, key, noun, deadline }, deps = {}) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const post = deps.postMessage ?? (args => postMessage(args, deps));
  const find = deps.findSentMessage ?? (args => findSentMessage(args, deps));
  const left = () => deadline - now();
  const unknown = reason => ({ status: 'unknown', reason });

  const uuid = crypto.randomUUID();
  const { chatId, root, thread } = endpoint;
  const targets = [];
  if (replyTarget) targets.push(replyTarget);
  if (replyTarget && root && root !== replyTarget) targets.push(root);
  targets.push(null);
  let refused = '';

  for (const replyTo of targets) {
    let unanswered = null; // why the previous attempt at this target got no answer
    const since = now();
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (left() < 5000) {
        return unanswered
          ? unknown(`Feishu did not answer the send (${unanswered}) and there was no time left to check again`)
          : { status: 'not_sent', timedOut: true, reason: `there was no time left to send the ${noun} after the upload` };
      }
      const r = await post({
        replyTo, replyInThread: Boolean(replyTo && thread), chatId, msgType, content, uuid,
        timeoutMs: Math.min(POST_TIMEOUT_MS, left() - 2000),
      });
      if (r.status === 'sent') return { status: 'sent', messageId: r.messageId };
      if (r.status === 'failed') {
        // After an unanswered send a refusal proves nothing: the first may have landed.
        if (unanswered) return unknown(`Feishu did not answer the first send (${unanswered}) and refused the second (${r.reason})`);
        refused = r.reason;
        console.warn(`[feishu] ${noun} ${replyTo ? `reply to ${replyTo}` : 'send'} refused (${r.reason})`);
        break; // nothing was sent: try the next routing target
      }
      unanswered = r.reason;
      await sleep(CHECK_DELAY_MS);
      if (key) {
        let found;
        try {
          found = await find({ chatId, thread: replyTo ? thread : null, key, sinceMs: since });
        } catch (err) {
          return unknown(`Feishu did not answer the send (${r.reason}) and the chat could not be read (${err.message})`);
        }
        if (found) return { status: 'sent', messageId: found, confirmed: true };
      }
      if (attempt === 2) return unknown(`Feishu did not answer twice (${r.reason})${key ? ` and the ${noun} is not in the chat yet` : ''}`);
      console.warn(`[feishu] ${noun} send got no answer (${r.reason})${key ? ' and is not in the chat' : ''}; sending once more with the same uuid`);
    }
  }
  return { status: 'not_sent', reason: `Feishu refused the ${noun} message (${refused})` };
}

/**
 * Upload and send one media file. Returns
 *   { status: 'sent' | 'not_sent' | 'unknown', text, messageId?, recordLabel }
 * where `text` is the sentence the agent reads. Never throws for an API
 * outcome; throws only for a programming error such as an unknown type.
 */
export async function sendMediaFile({ endpoint, type, filePath, deadline }, deps = {}) {
  const now = deps.now ?? Date.now;
  const uploadImage = deps.uploadImage ?? defaultUploadImage;
  const uploadFile = deps.uploadFile ?? defaultUploadFile;
  const size = deps.fileSize ?? (p => fs.statSync(p).size);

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
  const uploadDeps = { deadlineMs: uploadBudgetMs(deadline, now()) };
  const up = plan.kind === 'image'
    ? await uploadImage(trimmedPath, 'message', undefined, uploadDeps)
    : await uploadFile(trimmedPath, plan.uploadType, undefined, uploadDeps);
  const key = plan.kind === 'image' ? up.imageKey : up.fileKey;
  if (!up.success || !key) {
    if (/234006/.test(up.message || '')) {
      return notSent(`Feishu says the ${plan.noun} (${mb(bytes)}) is over its upload size limit (10 MB for images, 30 MB for videos and files). Make it smaller and send it again.`);
    }
    return notSent(`the ${plan.noun} upload to Feishu failed (${up.message}). Nothing reached the chat, so it is safe to send it again.`);
  }

  const r = await deliverMessage({
    endpoint,
    replyTarget: chooseReplyTarget(endpoint),
    msgType: plan.msgType,
    content: JSON.stringify(plan.kind === 'image' ? { image_key: key } : { file_key: key }),
    key,
    noun: plan.noun,
    deadline,
  }, deps);
  if (r.status === 'sent') {
    const what = plan.note ?? `the ${plan.noun} is in the chat`;
    const how = r.confirmed ? ', confirmed by reading the chat after Feishu did not answer' : '';
    return { status: 'sent', messageId: r.messageId, recordLabel: plan.label, text: `sent: ${what}${how} (message ${r.messageId}).` };
  }
  if (r.status === 'unknown') {
    return { status: 'unknown', recordLabel: plan.label, text: `unknown: ${r.reason}. Do not send it again yet: ask the user whether the ${plan.noun} arrived.` };
  }
  return notSent(`${r.reason}. Nothing reached the chat${r.timedOut ? ', so it is safe to send it again' : ''}.`);
}

/**
 * Deliver the messages of one C4 attachment packet in order, stopping at the
 * first that is not confirmed. Each is { label, msgType, content, key?,
 * fallback? }; `fallback` ({ msgType, content }) replaces a refused message.
 * Returns { status, text } where `text` also names what did and did not reach
 * the chat, so a partly delivered packet is not sent again as a whole.
 */
export async function sendBatch(messages, { endpoint, deadline }, deps = {}) {
  const sent = [];
  for (const [index, message] of messages.entries()) {
    const deliver = ({ msgType, content }) => deliverMessage({
      endpoint,
      replyTarget: chooseReplyTarget(endpoint, { isFirstChunk: index === 0 }),
      msgType,
      content: JSON.stringify(content),
      key: message.key,
      noun: message.label,
      deadline,
    }, deps);
    let r = await deliver(message);
    if (r.status === 'not_sent' && message.fallback) {
      console.log('[feishu] Card send failed, falling back to text:', r.reason);
      r = await deliver(message.fallback);
    }
    if (r.status === 'sent') {
      sent.push({ label: message.label, messageId: r.messageId });
      continue;
    }

    const rest = messages.slice(index + 1).map(m => m.label);
    const parts = [r.status === 'unknown'
      ? `unknown: ${r.reason}. Do not send it again yet: ask the user whether the ${message.label} arrived.`
      : `not sent: ${r.reason}.`];
    parts.push(sent.length
      ? `Already in the chat, do not send again: ${sent.map(m => m.label).join(', ')}.`
      : r.status === 'not_sent' && 'Nothing reached the chat.');
    if (rest.length) parts.push(`Not sent: ${rest.join(', ')}.`);
    return { status: r.status, text: parts.filter(Boolean).join(' ') };
  }
  return {
    status: 'sent',
    text: `sent: ${sent.map(m => m.label).join(', ')} (message ${sent.map(m => m.messageId).join(', ')}).`,
  };
}

function notSent(why) {
  return { status: 'not_sent', text: `not sent: ${why}` };
}
