/**
 * Keeps the recent proxy output in memory so the UI can show it.
 *
 * The add-on log in Home Assistant already has everything, but it is a
 * different page and it is not filterable. The UI polls with the last sequence
 * number it saw, so a poll returns only new lines and never repeats one.
 */

export type LogSource = "proxy" | "ui" | "authorize";

export interface LogLine {

  seq: number;
  at: string;
  source: LogSource;
  text: string;
}

export class LogBuffer {

  readonly #capacity: number;
  #lines: LogLine[] = [];
  #seq = 0;

  constructor(capacity = 2000) {

    this.#capacity = capacity;
  }

  push(source: LogSource, text: string): void {

    this.#seq += 1;
    this.#lines.push({ seq: this.#seq, at: new Date().toISOString(), source, text });
    if(this.#lines.length > this.#capacity) {
      this.#lines.splice(0, this.#lines.length - this.#capacity);
    }
    // Everything also goes to stdout, which is what the Home Assistant add-on log shows.
    process.stdout.write(`[${source}] ${text}\n`);
  }

  since(seq: number): LogLine[] {

    return this.#lines.filter((line) => line.seq > seq);
  }

  get lastSeq(): number {

    return this.#seq;
  }
}

/**
 * Splits a byte stream into lines. A chunk boundary can fall in the middle of
 * a line, so the tail is held until its newline arrives (or the stream ends).
 */
export function lineSplitter(onLine: (line: string) => void): { write(chunk: Buffer | string): void; end(): void } {

  let pending = "";
  return {
    write(chunk) {

      pending += chunk.toString();
      let index = pending.indexOf("\n");
      while(index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, "");
        pending = pending.slice(index + 1);
        if(line !== "") {
          onLine(line);
        }
        index = pending.indexOf("\n");
      }
    },
    end() {

      if(pending !== "") {
        onLine(pending);
        pending = "";
      }
    }
  };
}
