import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sendMediaFile, sendBatch, postMessage, findSentMessage, planMedia, SEND_RESERVE_MS,
} from '../src/lib/media-send.js';
import { resetTenantToken } from '../src/lib/upload.js';

const MB = 1024 * 1024;

/**
 * Fake Feishu for sendMediaFile: uploads return keys, `posts` replays post
 * outcomes in order, `finds` replays read-back outcomes (an Error throws).
 */
function fakeFeishu({ size = 2 * MB, posts = [], finds = [], upload } = {}) {
  const calls = { upload: [], post: [], find: [], sleep: [] };
  let clock = 1_000_000;
  const deps = {
    now: () => clock,
    sleep: async (ms) => { calls.sleep.push(ms); clock += ms; },
    fileSize: () => size,
    uploadImage: async (...args) => { calls.upload.push(['image', ...args]); return upload ?? { success: true, imageKey: 'img_k1' }; },
    uploadFile: async (...args) => { calls.upload.push(['file', ...args]); return upload ?? { success: true, fileKey: 'file_k1' }; },
    postMessage: async (args) => {
      calls.post.push(args);
      clock += 1000;
      return posts.shift() ?? { status: 'sent', messageId: `om_sent${calls.post.length}` };
    },
    findSentMessage: async (args) => {
      calls.find.push(args);
      const next = finds.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
  };
  return { calls, deps };
}

const dm = { chatId: 'oc_dm', type: 'p2p', msg: 'om_trigger' };
const send = (deps, { endpoint = dm, type = 'image', filePath = '/w/photo.jpg' } = {}) =>
  sendMediaFile({ endpoint, type, filePath, deadline: 1_000_000 + 125000 }, deps);

// --- Size check before upload (3 videos over 30 MB, 2026-10-26 / 11-07 / 11-08)

test('a video over 30 MB is refused before any upload, with a plain reason', async () => {
  const { calls, deps } = fakeFeishu({ size: 39530469 });
  const r = await send(deps, { type: 'file', filePath: '/w/clip.mp4' });
  assert.equal(r.status, 'not_sent');
  assert.equal(r.text, "not sent: the video is 37.7 MB, over Feishu's 30 MB limit for videos and files. Compress or split it below 30 MB and send it again.");
  assert.deepEqual(calls.upload, []);
  assert.deepEqual(calls.post, []);
});

test('an upload that Feishu still rejects as too large (234006) gets the same plain reason', async () => {
  const { calls, deps } = fakeFeishu({
    size: 25815780,
    upload: { success: false, message: 'HTTP 400 (code 234006, The file size exceed the max value., log_id L)' },
  });
  const r = await send(deps, { type: 'video', filePath: '/w/clip.mp4' });
  assert.equal(r.status, 'not_sent');
  assert.match(r.text, /^not sent: Feishu says the video \(24\.6 MB\) is over its upload size limit/);
  assert.deepEqual(calls.post, []);
});

test('an image over 10 MB goes unchanged as a file attachment (2026-10-12: 15 MB PNG rejected)', async () => {
  const { calls, deps } = fakeFeishu({ size: 15131579 });
  const r = await send(deps, { type: 'image', filePath: '/w/big.png' });
  assert.deepEqual(calls.upload[0].slice(0, 3), ['file', '/w/big.png', 'stream']);
  assert.equal(calls.post[0].msgType, 'file');
  assert.equal(calls.post[0].content, JSON.stringify({ file_key: 'file_k1' }));
  assert.equal(r.status, 'sent');
  assert.equal(r.text, "sent: the image is 14.4 MB, over Feishu's 10 MB image limit, so it went as a file attachment (message om_sent1).");
  assert.equal(r.recordLabel, '[sent file]');
});

test('an image over 30 MB is refused before upload', () => {
  assert.match(planMedia('image', '/w/x.png', 31 * MB).refuse, /over Feishu's 10 MB image limit and its 30 MB file limit/);
});

test('a failed upload is reported as not sent and safe to resend; nothing is posted', async () => {
  const { calls, deps } = fakeFeishu({ upload: { success: false, message: 'timeout of 40000ms exceeded' } });
  const r = await send(deps);
  assert.equal(r.text, 'not sent: the image upload to Feishu failed (timeout of 40000ms exceeded). Nothing reached the chat, so it is safe to send it again.');
  assert.deepEqual(calls.post, []);
});

test('the upload leaves time for sending and confirming before the broker bound', async () => {
  const { calls, deps } = fakeFeishu();
  await send(deps);
  assert.equal(calls.upload[0][4].deadlineMs, 125000 - SEND_RESERVE_MS);
});

// --- Plain sends and routing (unchanged behavior)

test('an image in a DM is sent to the chat, never as a reply, and says sent with its id', async () => {
  const { calls, deps } = fakeFeishu();
  const r = await send(deps);
  assert.equal(calls.post.length, 1);
  assert.equal(calls.post[0].replyTo, null);
  assert.equal(calls.post[0].chatId, 'oc_dm');
  assert.equal(calls.post[0].msgType, 'image');
  assert.equal(calls.post[0].content, JSON.stringify({ image_key: 'img_k1' }));
  assert.match(calls.post[0].uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(r, { status: 'sent', messageId: 'om_sent1', recordLabel: '[sent image]', text: 'sent: the image is in the chat (message om_sent1).' });
});

test('MEDIA:file with an mp4 uploads as mp4 and sends an inline media message', async () => {
  const { calls, deps } = fakeFeishu();
  const r = await send(deps, { type: 'file', filePath: '/w/CLIP.MP4' });
  assert.deepEqual(calls.upload[0].slice(0, 3), ['file', '/w/CLIP.MP4', 'mp4']);
  assert.equal(calls.post[0].msgType, 'media');
  assert.equal(r.recordLabel, '[sent video]');
});

test('an ordinary file keeps the inferred upload type and the file message type', async () => {
  const { calls, deps } = fakeFeishu();
  const r = await send(deps, { type: 'file', filePath: ' /w/report.pdf ' });
  assert.deepEqual(calls.upload[0].slice(0, 3), ['file', '/w/report.pdf', undefined]);
  assert.equal(calls.post[0].msgType, 'file');
  assert.equal(r.recordLabel, '[sent file]');
});

test('a refused topic reply falls back to the root and then the chat, with one uuid', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'failed', reason: 'code 230011, recalled' }, { status: 'failed', reason: 'code 230011, recalled' }],
  });
  const r = await send(deps, { endpoint: { chatId: 'oc_g', type: 'group', root: 'om_root', parent: 'om_parent', thread: 'omt_1' }, type: 'video', filePath: '/w/c.mp4' });
  assert.deepEqual(calls.post.map(p => p.replyTo), ['om_parent', 'om_root', null]);
  assert.equal(new Set(calls.post.map(p => p.uuid)).size, 1);
  assert.deepEqual(calls.post.map(p => p.replyInThread), [true, true, false]);
  assert.equal(r.status, 'sent');
});

test('a message Feishu refuses everywhere is reported as not sent with its code', async () => {
  const { deps } = fakeFeishu({ posts: [{ status: 'failed', reason: 'code 230002, Bot is not in the chat' }] });
  const r = await send(deps);
  assert.equal(r.text, 'not sent: Feishu refused the image message (code 230002, Bot is not in the chat). Nothing reached the chat.');
});

// --- Unknown outcome: check, do not resend

test('no duplicate: an unanswered send that is found in the chat is never sent again', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'timeout of 15000ms exceeded' }],
    finds: ['om_landed'],
  });
  const r = await send(deps);
  assert.equal(calls.post.length, 1, 'exactly one send request');
  assert.equal(calls.find.length, 1);
  assert.equal(calls.find[0].key, 'img_k1');
  assert.equal(calls.find[0].chatId, 'oc_dm');
  assert.equal(r.status, 'sent');
  assert.equal(r.messageId, 'om_landed');
  assert.equal(r.text, 'sent: the image is in the chat, confirmed by reading the chat after Feishu did not answer (message om_landed).');
});

test('no duplicate: an unanswered topic reply is not followed by a chat send', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'HTTP 504' }],
    finds: ['om_in_thread'],
  });
  const r = await send(deps, { endpoint: { chatId: 'oc_g', type: 'group', root: 'om_root', parent: 'om_parent', thread: 'omt_1' } });
  assert.deepEqual(calls.post.map(p => p.replyTo), ['om_parent']);
  assert.equal(calls.find[0].thread, 'omt_1');
  assert.equal(r.status, 'sent');
});

test('an unanswered send confirmed absent is sent once more with the same uuid', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'socket hang up' }, { status: 'sent', messageId: 'om_second' }],
    finds: [null],
  });
  const r = await send(deps);
  assert.equal(calls.post.length, 2);
  assert.equal(calls.post[0].uuid, calls.post[1].uuid);
  assert.equal(r.status, 'sent');
  assert.equal(r.messageId, 'om_second');
});

test('when the chat cannot be read the result is unknown and nothing is resent', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'socket hang up' }],
    finds: [new Error('code 230027, Lack of necessary permissions')],
  });
  const r = await send(deps);
  assert.equal(calls.post.length, 1);
  assert.equal(r.status, 'unknown');
  assert.equal(r.text, 'unknown: Feishu did not answer the send (socket hang up) and the chat could not be read (code 230027, Lack of necessary permissions). Do not send it again yet: ask the user whether the image arrived.');
});

test('two unanswered sends that are not in the chat end unknown, not a third send', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'HTTP 502' }, { status: 'unknown', reason: 'HTTP 502' }],
    finds: [null, null],
  });
  const r = await send(deps);
  assert.equal(calls.post.length, 2);
  assert.equal(r.status, 'unknown');
});

test('a refusal after an unanswered send is unknown, not "not sent"', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'unknown', reason: 'HTTP 502' }, { status: 'failed', reason: 'code 230001, invalid' }],
    finds: [null],
  });
  const r = await send(deps, { endpoint: { chatId: 'oc_g', type: 'group', msg: 'om_t' } });
  assert.deepEqual(calls.post.map(p => p.replyTo), ['om_t', 'om_t'], 'no fallback to a chat send');
  assert.equal(r.status, 'unknown');
});

// --- Attachment packets

const packet = (deps, messages) =>
  sendBatch(messages, { endpoint: { chatId: 'oc_g', type: 'group', msg: 'om_t' }, deadline: 1_000_000 + 125000 }, deps);
const text = { label: 'text', msgType: 'text', content: { text: 'hi' } };
const pdf = name => ({ label: name, msgType: 'file', content: { file_key: `k-${name}` }, key: `k-${name}` });

test('packet: unanswered text is resent once with the same uuid, without a read-back', async () => {
  const { calls, deps } = fakeFeishu({ posts: [{ status: 'unknown', reason: 'HTTP 502' }] });
  const r = await packet(deps, [text, pdf('a.pdf')]);
  assert.equal(r.text, 'sent: text, a.pdf (message om_sent2, om_sent3).');
  assert.deepEqual(calls.post.map(p => p.replyTo), ['om_t', 'om_t', null], 'only the first message quotes the trigger');
  assert.equal(calls.post[0].uuid, calls.post[1].uuid);
  assert.notEqual(calls.post[1].uuid, calls.post[2].uuid);
  assert.deepEqual(calls.find, []);
});

test('packet: an unknown file stops the batch and names what landed and what was not sent', async () => {
  const { calls, deps } = fakeFeishu({
    posts: [{ status: 'sent', messageId: 'om_1' }, { status: 'unknown', reason: 'HTTP 504' }],
    finds: [new Error('code 230027')],
  });
  const r = await packet(deps, [text, pdf('a.pdf'), pdf('b.pdf')]);
  assert.equal(calls.post.length, 2);
  assert.equal(calls.find[0].key, 'k-a.pdf');
  assert.equal(r.status, 'unknown');
  assert.equal(r.text, 'unknown: Feishu did not answer the send (HTTP 504) and the chat could not be read (code 230027). '
    + 'Do not send it again yet: ask the user whether the a.pdf arrived. '
    + 'Already in the chat, do not send again: text. Not sent: b.pdf.');
});

test('packet: a refused card falls back to text, an unanswered card does not', async () => {
  const card = { label: 'text', msgType: 'interactive', content: {}, fallback: { msgType: 'text', content: { text: 'hi' } } };
  const refused = fakeFeishu({ posts: [{ status: 'failed', reason: 'code 1' }, { status: 'failed', reason: 'code 1' }] });
  assert.equal((await packet(refused.deps, [card])).status, 'sent');
  assert.deepEqual(refused.calls.post.map(p => p.msgType), ['interactive', 'interactive', 'text']);

  const silent = fakeFeishu({ posts: [{ status: 'unknown', reason: 'x' }, { status: 'unknown', reason: 'x' }] });
  assert.equal((await packet(silent.deps, [card])).status, 'unknown');
  assert.deepEqual(silent.calls.post.map(p => p.msgType), ['interactive', 'interactive']);
});

// --- The two Feishu calls

const token = { data: { tenant_access_token: 't', expire: 7200 } };
function fakeHttp(responses) {
  const calls = [];
  const http = async (req) => {
    if (req.url.endsWith('/tenant_access_token/internal')) return token;
    calls.push(req);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { data: next };
  };
  return { http, calls };
}
const httpErr = (status, data) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

test('postMessage carries the uuid and classifies answers, refusals and silence', async () => {
  resetTenantToken();
  const ok = fakeHttp([{ code: 0, data: { message_id: 'om_1' } }]);
  assert.deepEqual(await postMessage({ chatId: 'oc', msgType: 'image', content: '{}', uuid: 'u-1' }, { http: ok.http }),
    { status: 'sent', messageId: 'om_1' });
  assert.match(ok.calls[0].url, /\/im\/v1\/messages\?receive_id_type=chat_id$/);
  assert.deepEqual(ok.calls[0].data, { receive_id: 'oc', msg_type: 'image', content: '{}', uuid: 'u-1' });

  const reply = fakeHttp([{ code: 0, data: { message_id: 'om_2' } }]);
  await postMessage({ replyTo: 'om_p', replyInThread: true, msgType: 'media', content: '{}', uuid: 'u-2' }, { http: reply.http });
  assert.match(reply.calls[0].url, /\/messages\/om_p\/reply$/);
  assert.equal(reply.calls[0].data.uuid, 'u-2');
  assert.equal(reply.calls[0].data.reply_in_thread, true);

  const refused = fakeHttp([httpErr(400, { code: 230055, msg: 'type mismatch' })]);
  assert.equal((await postMessage({ chatId: 'oc', msgType: 'file', content: '{}', uuid: 'u' }, { http: refused.http })).status, 'failed');

  const silent = fakeHttp([Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' })]);
  assert.deepEqual(await postMessage({ chatId: 'oc', msgType: 'file', content: '{}', uuid: 'u' }, { http: silent.http }),
    { status: 'unknown', reason: 'timeout of 15000ms exceeded' });

  const gateway = fakeHttp([httpErr(504, '<html>')]);
  assert.equal((await postMessage({ chatId: 'oc', msgType: 'file', content: '{}', uuid: 'u' }, { http: gateway.http })).status, 'unknown');
});

test('findSentMessage matches only a bot message carrying the uploaded key', async () => {
  resetTenantToken();
  const f = fakeHttp([{
    code: 0,
    data: {
      items: [
        { message_id: 'om_user', sender: { sender_type: 'user' }, body: { content: '{"image_key":"img_k1"}' } },
        { message_id: 'om_other', sender: { sender_type: 'app' }, body: { content: '{"image_key":"img_k0"}' } },
        { message_id: 'om_bot', sender: { sender_type: 'app' }, body: { content: '{"image_key":"img_k1"}' } },
      ],
    },
  }]);
  assert.equal(await findSentMessage({ chatId: 'oc_dm', key: 'img_k1', sinceMs: 1_700_000_000_000 }, { http: f.http }), 'om_bot');
  const q = new URL(f.calls[0].url).searchParams;
  assert.equal(q.get('container_id_type'), 'chat');
  assert.equal(q.get('container_id'), 'oc_dm');
  assert.equal(q.get('start_time'), String(1_700_000_000 - 5));

  const none = fakeHttp([{ code: 0, data: { items: [] } }]);
  assert.equal(await findSentMessage({ chatId: 'oc', thread: 'omt_1', key: 'k', sinceMs: 0 }, { http: none.http }), null);
  assert.equal(new URL(none.calls[0].url).searchParams.get('container_id_type'), 'thread');

  const denied = fakeHttp([{ code: 230027, msg: 'Lack of necessary permissions' }]);
  await assert.rejects(findSentMessage({ chatId: 'oc', key: 'k', sinceMs: 0 }, { http: denied.http }), /230027/);
});
