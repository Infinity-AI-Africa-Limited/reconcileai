import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readScreenedJson, SCREENED_JSON_MAX_BYTES } from "./screenedJsonFile";

// Pass-through by default; one test makes a file report less than it holds.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fstatSync: vi.fn(actual.fstatSync) };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

const directories: string[] = [];
function folder() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rai-screened-json-")); directories.push(dir);
  return dir;
}
function file(text: string) {
  const name = path.join(folder(), "screened.json"); writeFileSync(name, text, { mode: 0o600 });
  return name;
}
/** Valid JSON followed by spaces, to exactly `bytes` bytes. */
function padded(bytes: number) {
  const text = JSON.stringify({ ok: true });
  return text + " ".repeat(bytes - text.length);
}
afterEach(() => {
  vi.mocked(fstatSync).mockReset().mockImplementation(realFs.fstatSync);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("when reading one screened evidence file", () => {
  it("should read a small regular JSON file", () => {
    expect(readScreenedJson(file(JSON.stringify({ ok: true })))).toEqual({ ok: true });
  });
  it("should accept exactly the byte bound and refuse one byte more", () => {
    expect(readScreenedJson(file(padded(SCREENED_JSON_MAX_BYTES)))).toEqual({ ok: true });
    expect(() => readScreenedJson(file(padded(SCREENED_JSON_MAX_BYTES + 1)))).toThrow("unsafe_input");
  });
  it("should refuse a file that yields more than the size it reported", () => {
    // A file can grow after it is measured, and files under /proc report size 0.
    const name = file(padded(SCREENED_JSON_MAX_BYTES + 1));
    vi.mocked(fstatSync).mockImplementationOnce(((fd: number) => {
      const real = realFs.fstatSync(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(real) as object) as Stats, real, { size: 10 });
    }) as typeof fstatSync);
    expect(() => readScreenedJson(name)).toThrow("input_grew");
  });
  it("should refuse a symbolic link even when its target is a regular file", () => {
    const target = file(JSON.stringify({ ok: true }));
    const link = path.join(path.dirname(target), "link.json"); symlinkSync(target, link);
    expect(() => readScreenedJson(link)).toThrow(/ELOOP/);
  });
  it("should refuse a directory", () => {
    expect(() => readScreenedJson(folder())).toThrow("unsafe_input");
  });
  it("should refuse a device", () => {
    expect(() => readScreenedJson("/dev/null")).toThrow("unsafe_input");
  });
  it("should refuse a FIFO even while a writer holds a valid record in it", () => {
    const fifo = path.join(folder(), "synthetic-input.fifo");
    expect(spawnSync("/usr/bin/mkfifo", [fifo], { timeout: 2_000 }).status).toBe(0);
    // Read-write opens a FIFO without waiting, and keeps its data alive while open.
    const writer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      writeSync(writer, JSON.stringify({ ok: true }));
      expect(() => readScreenedJson(fifo)).toThrow("unsafe_input");
    } finally {
      closeSync(writer);
    }
  });
});
