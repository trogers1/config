import { ProtocolError } from "./errors";
import { type WireMessage } from "./messages";

/**
 * Frames are a u32 big-endian body length, then that many bytes of UTF-8
 * JSON (D25).
 */
export const frameHeaderBytes = 4;

/** The largest body a frame may declare: 1 MiB. */
export const maxFrameBytes = 1024 * 1024;

/** Encode one message as a frame. A body over the cap is refused. */
export function encodeFrame({
  message,
}: {
  readonly message: WireMessage;
}): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > maxFrameBytes)
    throw new ProtocolError({
      code: "frame_too_large",
      message: `Frame body of ${body.length} bytes exceeds ${maxFrameBytes}`,
    });
  const header = Buffer.alloc(frameHeaderBytes);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/**
 * Splits a byte stream into frames and parses each body as JSON. A length
 * over the cap is refused as soon as its header arrives, before any of the
 * body is buffered. After any error the decoder stays failed: the
 * connection must close, and nothing after a malformed frame is trusted.
 */
export class FrameDecoder {
  readonly #header = Buffer.alloc(frameHeaderBytes);
  #headerFilled = 0;
  #body: Buffer | undefined;
  #bodyFilled = 0;
  #failure: ProtocolError | undefined;
  // Fatal: invalid UTF-8 throws. ignoreBOM keeps a leading BOM in the text,
  // so JSON.parse rejects it instead of the decoder silently dropping it.
  readonly #utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  /** Accept the next chunk; return the JSON value of every frame it completes. */
  push({ chunk }: { readonly chunk: Uint8Array }): unknown[] {
    if (this.#failure) throw this.#failure;
    try {
      return this.#consume({ chunk });
    } catch (error) {
      if (error instanceof ProtocolError) this.#failure = error;
      throw error;
    }
  }

  /** The stream ended; refuse a partial frame. */
  end(): void {
    if (this.#failure) throw this.#failure;
    if (this.#headerFilled > 0 || this.#body !== undefined) {
      this.#failure = new ProtocolError({
        code: "malformed_frame",
        message: "The stream ended in the middle of a frame",
      });
      throw this.#failure;
    }
  }

  #consume({ chunk }: { readonly chunk: Uint8Array }): unknown[] {
    const values: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#body === undefined) {
        const headerBytes = Math.min(
          frameHeaderBytes - this.#headerFilled,
          chunk.length - offset,
        );
        this.#header.set(
          chunk.subarray(offset, offset + headerBytes),
          this.#headerFilled,
        );
        this.#headerFilled += headerBytes;
        offset += headerBytes;
        if (this.#headerFilled < frameHeaderBytes) break;
        const length = this.#header.readUInt32BE(0);
        if (length > maxFrameBytes)
          throw new ProtocolError({
            code: "frame_too_large",
            message: `Frame declares ${length} bytes; the cap is ${maxFrameBytes}`,
          });
        this.#headerFilled = 0;
        this.#body = Buffer.alloc(length);
        this.#bodyFilled = 0;
      }
      const bodyBytes = Math.min(
        this.#body.length - this.#bodyFilled,
        chunk.length - offset,
      );
      this.#body.set(
        chunk.subarray(offset, offset + bodyBytes),
        this.#bodyFilled,
      );
      this.#bodyFilled += bodyBytes;
      offset += bodyBytes;
      if (this.#bodyFilled === this.#body.length) {
        values.push(this.#parseBody({ body: this.#body }));
        this.#body = undefined;
      }
    }
    return values;
  }

  #parseBody({ body }: { readonly body: Buffer }): unknown {
    let text: string;
    try {
      text = this.#utf8.decode(body);
    } catch (error) {
      throw new ProtocolError({
        code: "malformed_frame",
        message: "Frame body is not valid UTF-8",
        cause: error,
      });
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new ProtocolError({
        code: "malformed_frame",
        message: "Frame body is not valid JSON",
        cause: error,
      });
    }
  }
}
