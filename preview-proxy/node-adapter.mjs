// Bridges Node's (req, res) to the Fetch-API handler — shared by
// serve-local.mjs and the optional Firebase Functions entry point.
import { constants } from 'node:http2';
import { Readable } from 'node:stream';
import { handleRequest } from './ia-range-proxy.js';

const H2_INTERNAL_ERROR = constants.NGHTTP2_INTERNAL_ERROR;

export async function nodeAdapter(req, res, baseUrl) {
  // A client that leaves stops the upstream read. Listened for from the
  // start: it may leave while upstream is still answering, and an HTTP/2
  // response has no `destroyed` to look at afterwards.
  let body = null, gone = false;
  res.on('close', () => { gone = true; if (body) body.destroy(); });
  const headers = new Headers();
  for (const name of ['range', 'if-range', 'origin']) {
    const v = req.headers[name];
    if (typeof v === 'string') headers.set(name, v);
  }
  const request = new Request(baseUrl + req.url, { method: req.method, headers });
  let response;
  try {
    response = await handleRequest(request, { extraItems: process.env.EXTRA_ITEMS });
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('proxy error: ' + (err && err.stack || err) + '\n');
    return;
  }
  if (gone) {
    if (response.body) response.body.cancel().catch(() => {});
    return;
  }
  const out = {};
  response.headers.forEach((value, name) => { out[name] = value; });
  res.writeHead(response.status, out);
  if (!response.body || req.method === 'HEAD') {
    res.end();
    return;
  }
  // Upstream can die mid-body: without a listener that is an unhandled
  // 'error' event, which ends the process and every other download with
  // it. The status is out, so all that is left is to cut this one short,
  // on HTTP/2 by a reset: destroy() alone would end the stream as if it
  // were whole.
  body = Readable.fromWeb(response.body);
  body.on('error', () => {
    if (res.stream && typeof res.stream.close === 'function') res.stream.close(H2_INTERNAL_ERROR);
    else res.destroy();
  });
  body.pipe(res);
}
