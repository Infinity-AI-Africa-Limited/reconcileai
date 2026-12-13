import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/** The largest screened evidence file accepted, in bytes. */
export const SCREENED_JSON_MAX_BYTES = 128_000;

/**
 * Read one screened JSON evidence file.
 *
 * - **A regular file only.** A symbolic link is refused at open (O_NOFOLLOW).
 *   A FIFO, socket, device or directory is refused after open. The open never
 *   waits for a writer (O_NONBLOCK), so a FIFO cannot hang the command.
 * - **At most `SCREENED_JSON_MAX_BYTES`, checked twice.** Once by the size the
 *   file reports, and again by what the read actually yields. A file can
 *   report one size and yield more: it may grow after it was measured, and
 *   some files (under /proc, for example) report size 0.
 *
 * Its own refusals carry only a code (`unsafe_input`, `input_grew`). The
 * system's errors name the path and a parse error quotes the input, so a
 * caller must never print an error from here.
 */
export function readScreenedJson(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > SCREENED_JSON_MAX_BYTES) throw new Error("unsafe_input");
    const buffer = Buffer.alloc(SCREENED_JSON_MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, size);
      if (!read) break;
      size += read;
    }
    if (size > SCREENED_JSON_MAX_BYTES) throw new Error("input_grew");
    return JSON.parse(buffer.subarray(0, size).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}
