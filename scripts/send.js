#!/usr/bin/env node
/**
 * C4 Communication Bridge Interface for zylos-feishu
 *
 * Usage:
 *   ./send.js <endpoint_id> "message text"
 *   ./send.js <endpoint_id> "[MEDIA:image]/path/to/image.png"
 *   ./send.js <endpoint_id> "[MEDIA:file]/path/to/document.pdf"
 *   ./send.js <endpoint_id> "[MEDIA:video]/path/to/video.mp4"
 *
 * Exit codes:
 *   0 - Success
 *   1 - Error
 */

import '../src/lib/load-env.js';
import fs from 'fs';
import path from 'path';

import { getConfig, DATA_DIR } from '../src/lib/config.js';
import { chooseReplyTarget } from '../src/lib/reply-target.js';
import { buildPostTextParagraph, convertAtMentionsForCard, senderMentionOnce } from '../src/lib/at-mention.js';
import { installConsoleRedaction, registerSecrets } from '../src/lib/redact.js';
import { readOutbound, withOpenAttachments } from '../src/lib/outbound-attachments.js';
import { planMedia, sendBatch, sendMediaFile, uploadBudgetMs } from '../src/lib/media-send.js';
import { parseMediaMessage } from '../src/lib/media-directive.js';
import { buildMarkdownCard, sendToGroup, sendMessage, uploadImage, uploadFile, replyToMessage, sendMarkdownCard, replyMarkdownCard } from '../src/lib/message.js';

// Same log redaction as the service (src/lib/redact.js).
installConsoleRedaction();

const TYPING_DIR = path.join(DATA_DIR, 'typing');

const MAX_LENGTH = 2000;  // Feishu message max length
// The C4 broker stops this script after 135 s; finish media sends before then
// so the agent always gets this script's own result.
const MEDIA_DEADLINE = Date.now() + 125000;

let outbound;
try {
  outbound = readOutbound(process.argv.slice(2), () => fs.readFileSync(0, 'utf8'));
} catch (error) {
  console.error(`Error: ${error instanceof SyntaxError ? 'Invalid delivery packet JSON' : error.message}`);
  process.exit(1);
}
const { endpoint: rawEndpoint, text: message, attachments } = outbound;

/**
 * Parse structured endpoint string.
 * Format: chatId|type:group|root:rootId|parent:parentId|msg:messageId|thread:threadId|req:openId
 * `req` is the asker; `sender` is its former name, still read for messages
 * queued before the upgrade.
 * Backward compatible: plain chatId without | works as before.
 */
const ENDPOINT_KEYS = new Set(['type', 'root', 'parent', 'msg', 'thread', 'req', 'sender']);

function parseEndpoint(endpoint) {
  const parts = endpoint.split('|');
  const result = { chatId: parts[0] };
  for (const part of parts.slice(1)) {
    const colonIdx = part.indexOf(':');
    if (colonIdx > 0) {
      const key = part.substring(0, colonIdx);
      if (!ENDPOINT_KEYS.has(key)) continue;
      const value = part.substring(colonIdx + 1);
      result[key] = value;
    }
  }
  return result;
}

const parsedEndpoint = parseEndpoint(rawEndpoint);
const endpointId = parsedEndpoint.chatId;
// Only the first text message this run sends @-mentions the asker (groups only).
const senderMention = senderMentionOnce(parsedEndpoint);

if (!attachments.length && message.trim() === '[SKIP]') {
  markTypingDone(parsedEndpoint.msg);
  process.exit(0);
}

// Check if component is enabled
const config = getConfig();
if (!config.enabled) {
  console.error('Error: feishu is disabled in config');
  process.exit(1);
}

const media = parseMediaMessage(message);

/**
 * Split long message into chunks (markdown-aware).
 * Ensures code blocks (```) are not split across chunks.
 */
function splitMessage(text, maxLength) {
  if (text.length <= maxLength) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      const finalChunk = remaining.trim();
      if (finalChunk.length > 0) {
        chunks.push(finalChunk);
      }
      break;
    }

    let breakAt = maxLength;

    // Check if we're inside a code block at the break point
    const segment = remaining.substring(0, breakAt);
    const fenceMatches = segment.match(/```/g);
    const insideCodeBlock = fenceMatches && fenceMatches.length % 2 !== 0;

    if (insideCodeBlock) {
      // Find the start of this unclosed code block and break before it
      const lastFenceStart = segment.lastIndexOf('```');
      // Look for a newline before the code fence to break cleanly
      const lineBeforeFence = remaining.lastIndexOf('\n', lastFenceStart - 1);
      if (lineBeforeFence > maxLength * 0.2) {
        breakAt = lineBeforeFence;
      } else {
        // Code block is too large; find its end and include the whole block
        const fenceEnd = remaining.indexOf('```', lastFenceStart + 3);
        if (fenceEnd !== -1) {
          const blockEnd = remaining.indexOf('\n', fenceEnd + 3);
          breakAt = blockEnd !== -1 ? blockEnd + 1 : fenceEnd + 3;
        }
        // If block end exceeds maxLength, fall back to hard break
        if (breakAt > maxLength) {
          breakAt = maxLength;
        }
      }
    } else {
      // Not inside code block: try to break at a clean boundary
      const chunk = remaining.substring(0, breakAt);

      // Prefer breaking at double newline (paragraph boundary)
      const lastParaBreak = chunk.lastIndexOf('\n\n');
      if (lastParaBreak > maxLength * 0.3) {
        breakAt = lastParaBreak + 1;
      } else {
        // Try to break at last newline
        const lastNewline = chunk.lastIndexOf('\n');
        if (lastNewline > maxLength * 0.3) {
          breakAt = lastNewline;
        } else {
          // Try to break at last space
          const lastSpace = chunk.lastIndexOf(' ');
          if (lastSpace > maxLength * 0.3) {
            breakAt = lastSpace;
          }
        }
      }
    }

    const nextChunk = remaining.substring(0, breakAt).trim();
    if (nextChunk.length > 0) {
      chunks.push(nextChunk);
    }
    remaining = remaining.substring(breakAt).trim();
  }

  return chunks;
}

/**
 * Check if text contains markdown formatting worth rendering as a card.
 * Returns true for code blocks, headers, bold, lists, tables, etc.
 */
function hasMarkdownContent(text) {
  // Code blocks (``` or indented)
  if (/```/.test(text)) return true;
  // Headers (# at start of line)
  if (/^#{1,6}\s/m.test(text)) return true;
  // Bold (**text**)
  if (/\*\*[^*]+\*\*/.test(text)) return true;
  // Bullet or numbered lists (- item or 1. item at start of line)
  if (/^[\s]*[-*]\s/m.test(text) || /^[\s]*\d+\.\s/m.test(text)) return true;
  // Tables (| col | col |)
  if (/\|.+\|/.test(text) && /^[\s]*\|[\s]*[-:]+/m.test(text)) return true;
  return false;
}

// Card max content length (Feishu card body limit ~28KB JSON; keep text under 4000 for safety)
const CARD_MAX_LENGTH = 4000;

// Inside a Feishu topic thread (endpoint has `thread:`), keep replies in the thread.
function threadOpts() {
  return { replyInThread: Boolean(parsedEndpoint.thread) };
}

/**
 * Send a single chunk as a markdown card, with routing logic.
 * Falls back to plain text on card failure.
 */
async function sendCardChunk(chunk, isFirstChunk) {
  const { chatId } = parsedEndpoint;
  // The card API speaks a different @-mention syntax than text messages do
  // (<at id=x></at> vs <at user_id="x">Name</at>). Callers write the text form —
  // it is the only one documented for c4-send and the one that works on the
  // text path — so convert here, or every mention in a markdown-bearing message
  // renders as literal text and notifies nobody. See src/lib/at-mention.js.
  let cardChunk = convertAtMentionsForCard(chunk);
  if (isFirstChunk) cardChunk = senderMention.prefix('card', cardChunk) + cardChunk;
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyMarkdownCard(replyTarget, cardChunk, threadOpts());
    } catch (err) {
      console.log('[feishu] Card reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      result = await sendMarkdownCard(chatId, cardChunk);
    }
  } else {
    result = await sendMarkdownCard(chatId, cardChunk);
  }

  return result;
}

/**
 * Send text message with auto-chunking.
 * When useMarkdownCard is enabled and text contains markdown, sends as interactive card.
 * Routing logic (unified for DM and group):
 *   - Topic/reply (root exists): ALL chunks reply to parent||root (stay in thread)
 *   - Group @mention (no root): first chunk replies to msg, rest use sendToGroup
 *   - DM (no root): sendMessage directly
 *   - Fallback: sendToGroup
 * Reply failures fall back to sendMessage (DM) or sendToGroup (group).
 */
async function sendText(endpoint, text) {
  const useCard = config.message?.useMarkdownCard && hasMarkdownContent(text);
  const maxLen = useCard ? CARD_MAX_LENGTH : MAX_LENGTH;
  const chunks = splitMessage(text, maxLen);
  const { chatId, root, parent, msg, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  const isGroup = type === 'group';

  for (let i = 0; i < chunks.length; i++) {
    let result;
    const isFirstChunk = i === 0;

    if (useCard) {
      result = await sendCardChunk(chunks[i], isFirstChunk);
      // Fall back to plain text if card sending fails
      if (!result.success) {
        console.log('[feishu] Card send failed, falling back to text:', result.message);
        // Re-split: card chunks (up to 4000) may exceed plain text limit (2000)
        const subChunks = splitMessage(chunks[i], MAX_LENGTH);
        for (let j = 0; j < subChunks.length; j++) {
          result = await sendPlainTextChunk(endpoint, subChunks[j], isFirstChunk && j === 0);
          if (!result.success) break;
        }
      }
    } else {
      result = await sendPlainTextChunk(endpoint, chunks[i], isFirstChunk);
    }

    if (!result.success) {
      throw new Error(result.message);
    }
    senderMention.sent();
    // Small delay between chunks
    if (i < chunks.length - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  if (chunks.length > 1) {
    console.log(`Sent ${chunks.length} chunks`);
  }
}

/**
 * Send a single chunk as plain text with routing logic.
 */
async function sendPlainTextChunk(endpoint, chunk, isFirstChunk) {
  const { chatId, type } = parsedEndpoint;
  const isDM = type === 'p2p';
  if (isFirstChunk) chunk = senderMention.prefix('text', chunk) + chunk;
  // p2p DMs only reply-to inside a topic thread (see reply-target.js).
  const replyTarget = chooseReplyTarget(parsedEndpoint, { isFirstChunk });
  let result;

  if (replyTarget) {
    try {
      result = await replyToMessage(replyTarget, chunk, 'text', threadOpts());
    } catch (err) {
      console.log('[feishu] Reply threw, falling back:', err.message);
      result = { success: false };
    }
    if (!result.success) {
      console.log('[feishu] Reply failed, falling back:', result.message);
      result = isDM
        ? await sendMessage(chatId, chunk, 'chat_id', 'text')
        : await sendToGroup(endpoint, chunk);
    }
  } else if (isDM) {
    result = await sendMessage(chatId, chunk, 'chat_id', 'text');
  } else {
    result = await sendToGroup(endpoint, chunk);
  }

  return result;
}

/**
 * Upload every attachment, then send caption, images and files in order.
 * Returns the sendBatch result; throws when an upload fails (nothing was sent).
 */
async function sendAttachments(files) {
  const images = [];
  const imageNames = [];
  const fileMessages = [];
  for (const attachment of files) {
    const plan = planMedia(attachment.kind, attachment.name, attachment.size);
    const deps = { deadlineMs: uploadBudgetMs(MEDIA_DEADLINE) };
    if (attachment.kind === 'image') {
      const result = await uploadImage(attachment.path, 'message', attachment, deps);
      if (!result.success) throw new Error(`${attachment.name}: ${result.message}`);
      images.push({ tag: 'img', image_key: result.imageKey });
      imageNames.push(attachment.name);
    } else {
      const result = await uploadFile(attachment.path, plan.uploadType, attachment, deps);
      if (!result.success) throw new Error(`${attachment.name}: ${result.message}`);
      fileMessages.push({ label: attachment.name, msgType: plan.msgType, content: { file_key: result.fileKey }, key: result.fileKey });
    }
  }

  const useCard = config.message?.useMarkdownCard && hasMarkdownContent(message);
  const chunks = message.trim() ? splitMessage(message, MAX_LENGTH) : [];
  const outgoing = [];
  const imageKey = images[0]?.image_key;
  for (const [index, rawChunk] of chunks.entries()) {
    // Posts and text messages share the text mention syntax; cards convert it.
    const chunk = senderMention.prefix('text', rawChunk) + rawChunk;
    senderMention.sent();
    const label = chunks.length > 1 ? `text part ${index + 1}` : 'text';
    if (images.length && index === chunks.length - 1) {
      const body = useCard
        ? [{ tag: 'md', text: chunk }]
        : buildPostTextParagraph(chunk);
      const content = [body, ...images.map(image => [image])];
      outgoing.push({ label: `${label} with ${imageNames.join(', ')}`, msgType: 'post', content: { zh_cn: { content } }, key: imageKey });
    } else if (useCard) {
      const card = buildMarkdownCard(convertAtMentionsForCard(chunk));
      outgoing.push({ label, msgType: 'interactive', content: card, fallback: { msgType: 'text', content: { text: chunk } } });
    } else {
      outgoing.push({ label, msgType: 'text', content: { text: chunk } });
    }
  }
  if (!chunks.length && images.length) {
    const content = images.map(image => [image]);
    outgoing.push({ label: imageNames.join(', '), msgType: 'post', content: { zh_cn: { content } }, key: imageKey });
  }
  return sendBatch([...outgoing, ...fileMessages], { endpoint: parsedEndpoint, deadline: MEDIA_DEADLINE });
}

/**
 * Write a typing-done marker file so index.js can remove the typing indicator.
 * The marker file name is the original trigger message ID.
 */
function markTypingDone(msgId) {
  if (!msgId) return;
  try {
    const safeMsgId = String(msgId).replace(/[^a-zA-Z0-9_-]/g, '_');
    fs.mkdirSync(TYPING_DIR, { recursive: true });
    const donePath = path.resolve(TYPING_DIR, `${safeMsgId}.done`);
    if (!donePath.startsWith(path.resolve(TYPING_DIR) + path.sep)) return;
    fs.writeFileSync(donePath, String(Date.now()));
  } catch {
    // Non-critical
  }
}

/**
 * Notify index.js to record the bot's outgoing message into in-memory history.
 */
async function recordOutgoing(text, names = []) {
  let internalSecret = process.env.FEISHU_INTERNAL_SECRET;
  if (!internalSecret) {
    // Fallback: read token from file (written by index.js at startup)
    try {
      internalSecret = fs.readFileSync(path.join(DATA_DIR, '.internal-token'), 'utf8').trim();
    } catch {}
  }
  registerSecrets(internalSecret);
  if (!internalSecret) {
    console.warn('[feishu] Warning: FEISHU_INTERNAL_SECRET not set — record-outgoing will be rejected (403)');
    return;
  }
  const port = config.webhook_port || 3458;
  const mediaText = names.length ? names.map(name => `[sent attachment: ${name}]`).join('\n') : '';
  const safeText = mediaText
    ? [text.slice(0, Math.max(0, 3999 - mediaText.length)), mediaText].filter(Boolean).join('\n').slice(0, 4000)
    : String(text || '').slice(0, 4000);
  const body = JSON.stringify({
    chatId: parsedEndpoint.chatId,
    threadId: parsedEndpoint.thread || null,
    text: safeText
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`http://127.0.0.1:${port}/internal/record-outgoing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': internalSecret,
      },
      body,
      signal: controller.signal
    });
  } catch { /* non-critical */ }
  finally {
    clearTimeout(timer);
  }
}

/** Print the one line the C4 broker hands back to the agent; exit 1 unless sent. */
function reportResult({ status, text }, note = '') {
  console.log(`C4-RESULT: ${text}${status === 'sent' ? '' : note}`);
  if (status !== 'sent') process.exit(1);
}

async function send() {
  try {
    if (attachments.length) {
      let result;
      try {
        result = await withOpenAttachments(attachments, sendAttachments);
      } catch (err) {
        console.log(`C4-RESULT: not sent: ${err.message}. Nothing reached the chat.`);
        throw err;
      }
      reportResult(result);
      await recordOutgoing(message, attachments.map(({ name }) => name));
    } else if (media) {
      // Text before the media may fail normally: nothing has been sent yet.
      if (media.before) await sendText(endpointId, media.before);
      const result = await sendMediaFile({ endpoint: parsedEndpoint, type: media.type, filePath: media.path, deadline: MEDIA_DEADLINE });
      reportResult(result, media.before ? ' The text before it did reach the chat; do not send that text again.' : '');
      // Text after the media is best effort: the media already landed, so a
      // failure here must not fail the send and cause a duplicate on retry.
      if (media.after) {
        try {
          await sendText(endpointId, media.after);
        } catch (capErr) {
          console.error(`Warning: media sent but trailing text failed: ${capErr.message}`);
        }
      }
      await recordOutgoing([media.before, result.recordLabel, media.after].filter(Boolean).join('\n'));
    } else {
      await sendText(endpointId, message);
      await recordOutgoing(message);
    }
    // Mark the trigger message as replied (for typing indicator removal)
    markTypingDone(parsedEndpoint.msg);
    console.log('Message sent successfully');
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

send();
