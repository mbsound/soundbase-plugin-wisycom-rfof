// Byte framing used on every Wisycom link: 0xC0 <message> 0xC1, with 0xC0, 0xC1
// and 0x7D inside the message sent as 0x7D followed by the byte XOR 0x20.

export const BOF = 0xc0;
export const EOF = 0xc1;
export const ESC = 0x7d;
const XOR = 0x20;

/** Wraps one message for the wire. */
export function encode(message) {
  const out = [BOF];
  for (const b of message) {
    if (b === BOF || b === EOF || b === ESC) out.push(ESC, b ^ XOR);
    else out.push(b);
  }
  out.push(EOF);
  return Buffer.from(out);
}

/**
 * Turns a byte stream back into messages. Bytes outside a frame are dropped;
 * a start byte inside a frame restarts it (the unit resynchronises the same way).
 */
export class Decoder {
  constructor(onMessage, { maxSize = 20000 } = {}) {
    this.onMessage = onMessage;
    this.maxSize = maxSize;
    this.buf = null;
    this.escaped = false;
  }

  push(chunk) {
    for (const b of chunk) {
      if (b === BOF) {
        this.buf = [];
        this.escaped = false;
      } else if (this.buf === null) {
        continue;
      } else if (b === EOF) {
        const msg = Buffer.from(this.buf);
        this.buf = null;
        if (msg.length) this.onMessage(msg);
      } else if (this.escaped) {
        this.buf.push(b ^ XOR);
        this.escaped = false;
      } else if (b === ESC) {
        this.escaped = true;
      } else {
        this.buf.push(b);
        if (this.buf.length > this.maxSize) this.buf = null;
      }
    }
  }
}
