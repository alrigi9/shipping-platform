'use strict';
// Unit tests for the Telegram client (telegram.js) with a mocked fetch.
// No network, no credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramClient } = require('../telegram');

function okResponse(result) {
  return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
}

test('getUpdates calls the right URL with offset and timeout', async () => {
  const seen = [];
  const fetchMock = async (url, options) => {
    seen.push({ url, body: JSON.parse(options.body) });
    return okResponse([]);
  };
  const client = new TelegramClient('TOKEN123', fetchMock);
  const res = await client.getUpdates(42, 30);
  assert.deepEqual(res, []);
  assert.equal(seen[0].url, 'https://api.telegram.org/botTOKEN123/getUpdates');
  assert.equal(seen[0].body.offset, 42);
  assert.equal(seen[0].body.timeout, 30);
});

test('sendMessage posts chat_id and text', async () => {
  const seen = [];
  const fetchMock = async (url, options) => {
    seen.push(JSON.parse(options.body));
    return okResponse({ message_id: 7 });
  };
  const client = new TelegramClient('TOKEN123', fetchMock);
  const res = await client.sendMessage(999, 'هلا');
  assert.equal(res.message_id, 7);
  assert.equal(seen[0].chat_id, 999);
  assert.equal(seen[0].text, 'هلا');
});

test('a Telegram error becomes a readable Error with the description', async () => {
  const fetchMock = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' }),
  });
  const client = new TelegramClient('TOKEN123', fetchMock);
  await assert.rejects(
    client.sendMessage(999, 'hi'),
    (e) => e.message.includes('bot was blocked') && e.status === 403,
  );
});

test('a 429 retries once after the requested wait', async () => {
  let calls = 0;
  const fetchMock = async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 429, json: async () => ({ ok: false, parameters: { retry_after: 0 } }) };
    }
    return okResponse({ message_id: 8 });
  };
  const client = new TelegramClient('TOKEN123', fetchMock);
  const res = await client.sendMessage(999, 'hi');
  assert.equal(res.message_id, 8);
  assert.equal(calls, 2);
});
