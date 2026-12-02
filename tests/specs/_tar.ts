// A minimal tar WRITER for fixtures that the system `tar` will not make on
// request: entries named `../x` or `/abs`, devices, FIFOs, hardlinks to
// anywhere, pax and GNU long-name headers. Every byte is the test's choice, so
// a hostile archive is exactly as hostile as the test says.

import { gzipSync } from "node:zlib";

export interface TarEntry {
  name: string;
  type?: "file" | "dir" | "symlink" | "hardlink" | "char" | "block" | "fifo";
  body?: string | Buffer;
  linkname?: string;
  mode?: number;
  /** A pax extended header before this entry (e.g. `{ path: "../x" }`). */
  pax?: Record<string, string>;
  /** Write the name through a GNU `L` long-name header instead. */
  gnuLongName?: boolean;
}

const TYPEFLAG: Record<NonNullable<TarEntry["type"]>, string> = {
  file: "0",
  hardlink: "1",
  symlink: "2",
  char: "3",
  block: "4",
  dir: "5",
  fifo: "6",
};

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, typeflag: string, size: number, mode: number, linkname = ""): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write(octal(mode, 8), 100, "ascii");
  h.write(octal(0, 8), 108, "ascii");
  h.write(octal(0, 8), 116, "ascii");
  h.write(octal(size, 12), 124, "ascii");
  h.write(octal(0, 12), 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(typeflag, 156, "ascii");
  h.write(linkname.slice(0, 100), 157, "utf8");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

function padded(body: Buffer): Buffer {
  const rest = body.length % 512;
  return rest ? Buffer.concat([body, Buffer.alloc(512 - rest)]) : body;
}

function paxRecords(kv: Record<string, string>): Buffer {
  const parts = Object.entries(kv).map(([k, v]) => {
    const rest = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(rest) + 1;
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
    return `${len}${rest}`;
  });
  return Buffer.from(parts.join(""), "utf8");
}

/** The entries as an uncompressed tar. */
export function tar(entries: TarEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const type = e.type ?? "file";
    const body = type === "file" ? Buffer.from(e.body ?? "") : Buffer.alloc(0);
    if (e.pax) {
      const recs = paxRecords(e.pax);
      out.push(header("PaxHeader", "x", recs.length, 0o644), padded(recs));
    }
    if (e.gnuLongName) {
      const nm = Buffer.from(e.name + "\0", "utf8");
      out.push(header("././@LongLink", "L", nm.length, 0o644), padded(nm));
    }
    const name = e.gnuLongName ? e.name.slice(0, 100) : e.name;
    out.push(header(name, TYPEFLAG[type], body.length, e.mode ?? (type === "dir" ? 0o755 : 0o644), e.linkname), padded(body));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

/** The entries as a .tgz. */
export function tgz(entries: TarEntry[]): Buffer {
  return gzipSync(tar(entries));
}
