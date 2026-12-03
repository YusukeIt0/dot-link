import { writeSync } from 'node:fs';

globalThis.fetch = async (url, options) => {
  writeSync(3, JSON.stringify({
    url, method: options.method, redirect: options.redirect,
    signed: options.headers.Authorization === 'test-token' && !!options.headers.sign,
  }) + '\n');
  const mode = process.env.DOTLINK_TEST_SWITCHBOT;
  if (mode === 'offline') throw new Error('private network detail');
  if (mode === 'denied') return new Response('private provider detail', {status: 403});
  const deviceList = mode === 'empty' ? [] : [{deviceType: 'Meter', deviceName: 'Private room', deviceId: 'private-id'}];
  return Response.json({statusCode: 100, body: {deviceList, infraredRemoteList: []}});
};
