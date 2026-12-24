// Reads a response body up to a limit. The limit counts the bytes `fetch`
// hands out, which are the decoded ones: `content-length` and ord's
// `content_length` describe the stored, possibly compressed body, and for an
// inscription with a delegate not even the body that is served.

export class BodyTooLargeError extends Error {}

/** The body as text; past `maxBytes` the transfer is cancelled and `BodyTooLargeError` thrown. */
export async function readCappedText(res, maxBytes) {
  if (!res.body) return '';
  const chunks = [];
  let total = 0;
  // Leaving the loop by an error cancels the stream.
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new BodyTooLargeError(`body larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
