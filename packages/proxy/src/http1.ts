/** A minimal HTTP/1.1 client for one request on one connection, reading from
 * peers that may be hostile. Framing is strict: anything two parsers could read
 * differently is an error, never a guess. Nothing here opens sockets.
 */

/** The peer broke HTTP framing or a limit. Messages never quote peer bytes. */
export class HttpFramingError extends Error {
  constructor(reason: string) {
    super(`Invalid HTTP response: ${reason}`);
    this.name = "HttpFramingError";
  }
}
/** Status line and headers together, and chunked trailers separately. */
export const MAX_HEAD_BYTES = 16 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CHUNK_LINE_BYTES = 1024;
/** Interim 1xx responses tolerated before the real one. */
const MAX_INTERIM = 4;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Visible ASCII, obs-text, space and tab: no NUL, CR, LF or other controls.
const FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
/** Headers that describe this connection rather than the message. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Header text is bytes, not UTF-8: one character, one byte (RFC 9110 5.5). */
const latin1 = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
};
const toBytes = (text: string) =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));

/** Serializes the request with its body already in memory, so it always carries
 * Content-Length. Compression is declined because responses aren't decoded.
 */
export function serializeRequest(
  request: Request,
  url: URL,
  body: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const headers = new Headers(request.headers);
  for (const name of [...HOP_BY_HOP, "host", "content-length", "expect"])
    headers.delete(name);
  headers.set("Accept-Encoding", "identity");
  let head = `${request.method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n`;
  if (body.byteLength || !["GET", "HEAD"].includes(request.method))
    head += `Content-Length: ${body.byteLength}\r\n`;
  // Headers and URL already refuse CR and LF; check again at the wire.
  for (const [name, value] of headers) {
    if (!TOKEN.test(name) || !FIELD_VALUE.test(value))
      throw new HttpFramingError("unsendable request header");
    head += `${name}: ${value}\r\n`;
  }
  const bytes = toBytes(`${head}\r\n`);
  const message = new Uint8Array(bytes.length + body.byteLength);
  message.set(bytes);
  message.set(body, bytes.length);
  return message;
}

/** Pulls from the socket and hands out lines or bounded byte runs. */
class ByteReader {
  private buffer: Uint8Array = new Uint8Array();
  constructor(private readonly read: () => Promise<Uint8Array | undefined>) {}
  private async fill(): Promise<boolean> {
    const chunk = await this.read();
    if (!chunk) return false;
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    return true;
  }
  /** One line without its CRLF. `limit` counts the whole line. */
  async line(limit: number): Promise<string> {
    let scanned = 0;
    for (;;) {
      const newline = this.buffer.indexOf(10, scanned);
      if (newline >= 0 ? newline >= limit : this.buffer.length >= limit)
        throw new HttpFramingError("line or header section too long");
      if (newline >= 0) {
        // A bare LF is a known request-smuggling ambiguity, so CRLF only.
        if (this.buffer[newline - 1] !== 13)
          throw new HttpFramingError("line not ended by CRLF");
        const line = latin1(this.buffer.subarray(0, newline - 1));
        this.buffer = this.buffer.subarray(newline + 1);
        return line;
      }
      scanned = this.buffer.length;
      if (!(await this.fill())) throw new HttpFramingError("truncated");
    }
  }
  /** Between 1 and `limit` bytes, or undefined once the peer has closed. */
  async some(limit: number): Promise<Uint8Array | undefined> {
    while (!this.buffer.length) if (!(await this.fill())) return undefined;
    const part = this.buffer.slice(0, limit);
    this.buffer = this.buffer.subarray(part.length);
    return part;
  }
}

interface Head {
  readonly minor: number;
  readonly status: number;
  readonly headers: Headers;
}
async function readHead(reader: ByteReader): Promise<Head> {
  let budget = MAX_HEAD_BYTES;
  const next = async () => {
    const line = await reader.line(budget);
    budget -= line.length + 2;
    return line;
  };
  const match = /^HTTP\/1\.([01]) ([1-5][0-9]{2})(?: .*)?$/.exec(await next());
  if (!match) throw new HttpFramingError("bad status line");
  const headers = new Headers();
  for (;;) {
    const line = await next();
    if (!line) break;
    const colon = line.indexOf(":");
    const name = line.slice(0, Math.max(0, colon));
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    // Also refuses folded lines and a space before the colon.
    if (!TOKEN.test(name) || !FIELD_VALUE.test(value))
      throw new HttpFramingError("bad header");
    headers.append(name, value);
  }
  return { minor: Number(match[1]), status: Number(match[2]), headers };
}

/** Yields decoded body bytes; returns at the end of a complete body only. */
type BodyReader = () => Promise<Uint8Array | undefined>;
function fixedBody(reader: ByteReader, length: number): BodyReader {
  let left = length;
  return async () => {
    if (!left) return undefined;
    const part = await reader.some(left);
    if (!part) throw new HttpFramingError("body shorter than Content-Length");
    left -= part.length;
    return part;
  };
}
function chunkedBody(reader: ByteReader): BodyReader {
  let left = 0;
  let first = true;
  let done = false;
  return async () => {
    if (done) return undefined;
    if (!left) {
      if (!first && (await reader.line(2)) !== "")
        throw new HttpFramingError("bad chunk ending");
      first = false;
      const size = /^([0-9a-fA-F]{1,8})[ \t]*(?:;.*)?$/.exec(
        await reader.line(MAX_CHUNK_LINE_BYTES),
      )?.[1];
      if (!size) throw new HttpFramingError("bad chunk size");
      left = Number.parseInt(size, 16);
      if (!left) {
        // Trailers are read, so the message is known to be complete, and dropped.
        let budget = MAX_HEAD_BYTES;
        for (;;) {
          const line = await reader.line(budget);
          if (!line) break;
          budget -= line.length + 2;
        }
        done = true;
        return undefined;
      }
    }
    const part = await reader.some(left);
    if (!part) throw new HttpFramingError("truncated chunk");
    left -= part.length;
    return part;
  };
}
/** Picks the one framing the response declares, or refuses (RFC 9112 6.3). */
function bodyReader(reader: ByteReader, head: Head): BodyReader {
  const length = head.headers.get("Content-Length");
  const transfer = head.headers.get("Transfer-Encoding");
  if (length !== null && transfer !== null)
    throw new HttpFramingError("both Content-Length and Transfer-Encoding");
  if (transfer !== null) {
    // HTTP/1.0 has no chunked encoding, so such a peer's framing is unknown.
    if (transfer.toLowerCase() !== "chunked" || head.minor === 0)
      throw new HttpFramingError("unsupported Transfer-Encoding");
    return chunkedBody(reader);
  }
  if (length !== null) {
    // Repeated headers arrive joined as "2, 2" and are refused too.
    if (!/^[0-9]{1,15}$/.test(length))
      throw new HttpFramingError("bad Content-Length");
    if (Number(length) > MAX_BODY_BYTES)
      throw new HttpFramingError("body too large");
    return fixedBody(reader, Number(length));
  }
  // No declared length: the body ends when the peer closes the connection.
  return () => reader.some(MAX_BODY_BYTES);
}

/** Reads one response. `read` resolves to undefined at EOF and rejects on abort or
 * a socket error; `close` runs exactly once, when the response is finished with.
 * The body streams, and any framing error, truncation or size excess errors it.
 */
export async function readResponse(
  method: string,
  read: () => Promise<Uint8Array | undefined>,
  close: () => void,
): Promise<Response> {
  let closed = false;
  const finish = () => {
    if (!closed) close();
    closed = true;
  };
  try {
    const reader = new ByteReader(read);
    let head = await readHead(reader);
    for (let interim = 0; head.status < 200; interim++) {
      if (head.status === 101 || interim === MAX_INTERIM)
        throw new HttpFramingError("unexpected interim response");
      head = await readHead(reader);
    }
    const coding = head.headers.get("Content-Encoding");
    if (coding !== null && coding.toLowerCase() !== "identity")
      throw new HttpFramingError("unrequested Content-Encoding");
    const empty = method === "HEAD" || [204, 205, 304].includes(head.status);
    const next = empty ? undefined : bodyReader(reader, head);
    for (const name of HOP_BY_HOP) head.headers.delete(name);
    const init = { status: head.status, headers: head.headers };
    if (!next) {
      finish();
      return new Response(null, init);
    }
    let received = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const part = await next();
            if (!part) {
              finish();
              controller.close();
              return;
            }
            received += part.length;
            if (received > MAX_BODY_BYTES)
              throw new HttpFramingError("body too large");
            controller.enqueue(part);
          } catch (error) {
            finish();
            controller.error(error);
          }
        },
        cancel: finish,
      }),
      init,
    );
  } catch (error) {
    finish();
    throw error;
  }
}
