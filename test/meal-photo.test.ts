import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";

// shrinkPhoto() in public/app.js scales a meal photo to a JPEG before upload. Node has no canvas,
// so these tests stand in for createImageBitmap() and the canvas and check what app.js does with
// them: the size it asks for, the type it encodes to, and what it falls back to when decoding fails.

const MB = 1024 * 1024;

type Photo = { mime: string; data: string } | null;
type FakeFile = { name: string; type: string; size: number };
type FakeBlob = { type: string; size: number; encodedFrom?: string };
type Bitmap = { width: number; height: number; closed: boolean };
type Canvas = {
  width: number;
  height: number;
  drawn: { bitmap: Bitmap; width: number; height: number }[];
  encodedAs: { type: string; quality: number }[];
};

/**
 * Runs app.js with a fake createImageBitmap and canvas. `decode` turns the chosen file into a
 * bitmap (or throws, as a browser does for a file it can't decode), and `encode` is what
 * canvas.toBlob() hands back (null when the browser can't encode).
 */
function photoHarness(
  options: {
    decode?: (file: FakeFile) => { width: number; height: number };
    encode?: (canvas: Canvas, type: string) => FakeBlob | null;
  } = {},
) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const canvases: Canvas[] = [];
  const bitmaps: Bitmap[] = [];
  // Reads a file or blob as a data URL whose base64 names what was read, so a test can tell the
  // original file from the JPEG the canvas made.
  class FileReader {
    result = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: FakeFile | FakeBlob) {
      const label = "name" in blob ? `file:${blob.name}` : `jpeg:${blob.encodedFrom}`;
      this.result = `data:${blob.type};base64,${Buffer.from(label).toString("base64")}`;
      this.onload?.();
    }
  }
  const encode =
    options.encode ??
    ((canvas: Canvas, type: string) => ({
      type,
      size: 200_000,
      encodedFrom: `${canvas.width}x${canvas.height}`,
    }));
  const context = vm.createContext({
    URL,
    FileReader,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement(tag: string) {
        assert.equal(tag, "canvas", "shrinkPhoto only creates a canvas");
        const canvas: Canvas & Record<string, unknown> = {
          width: 300,
          height: 150,
          drawn: [],
          encodedAs: [],
          getContext(kind: string) {
            assert.equal(kind, "2d");
            return {
              drawImage(bitmap: Bitmap, x: number, y: number, width: number, height: number) {
                assert.equal(bitmap.closed, false, "the bitmap is drawn before it is closed");
                assert.deepEqual([x, y], [0, 0]);
                canvas.drawn.push({ bitmap, width, height });
              },
            };
          },
          toBlob(done: (blob: FakeBlob | null) => void, type: string, quality: number) {
            canvas.encodedAs.push({ type, quality });
            queueMicrotask(() => done(encode(canvas, type)));
          },
        };
        canvases.push(canvas);
        return canvas;
      },
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 1,
    clearInterval() {},
    createImageBitmap: async (file: FakeFile) => {
      if (!options.decode) throw new Error("The source image could not be decoded.");
      const size = options.decode(file);
      const bitmap: Bitmap = {
        ...size,
        closed: false,
        close() {
          bitmap.closed = true;
        },
      } as Bitmap;
      bitmaps.push(bitmap);
      return bitmap;
    },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  // The meals card isn't under test here: readMealPhoto() only has to leave the photo, or the
  // reason it was refused, on the meal being logged.
  vm.runInContext(
    'state = { plans: {} }; selectedDay = "today"; renderMeals = () => {}; openMealLog();',
    context,
  );
  const app = context as unknown as {
    shrinkPhoto: (file: FakeFile) => Promise<Photo>;
    readMealPhoto: (event: unknown) => Promise<void>;
  };
  return {
    canvases,
    bitmaps,
    shrink: (file: FakeFile) => app.shrinkPhoto(file),
    /** Chooses `file` in the meal log and returns what would be sent and what the person sees. */
    async choose(file: FakeFile) {
      await app.readMealPhoto({ target: { files: [file] } });
      const log = vm.runInContext("mealLog", context) as {
        photo: (Photo & { name: string }) | null;
        photoName: string;
        reading: boolean;
        message: string[];
        isError: boolean;
      };
      return { ...log, message: log.message.join(" ") };
    },
  };
}

const decoded = (data: string) => Buffer.from(data, "base64").toString();

test("a large photo is scaled to a JPEG at most 1600 px on its long side", async () => {
  for (const [width, height, expected] of [
    [4032, 3024, "1600x1200"], // a landscape phone photo
    [3024, 4032, "1200x1600"], // the same photo held upright
    [8000, 1000, "1600x200"], // a panorama
    [2000, 2000, "1600x1600"],
  ] as const) {
    const ui = photoHarness({ decode: () => ({ width, height }) });
    const photo = await ui.shrink({ name: "IMG_0042.jpg", type: "image/jpeg", size: 5 * MB });
    assert.ok(photo, `${width}x${height} was not shrunk`);
    assert.equal(photo.mime, "image/jpeg");
    assert.equal(
      decoded(photo.data),
      `jpeg:${expected}`,
      "the canvas's JPEG is sent, not the file",
    );

    const [canvas] = ui.canvases;
    assert.ok(canvas);
    assert.equal(`${canvas.width}x${canvas.height}`, expected);
    assert.ok(Math.max(canvas.width, canvas.height) <= 1600);
    assert.deepEqual(
      canvas.drawn.map((d) => `${d.width}x${d.height}`),
      [expected],
      "the whole photo is drawn scaled into the canvas",
    );
    assert.equal(canvas.encodedAs[0]?.type, "image/jpeg");
    assert.equal(ui.bitmaps[0]?.closed, true, "the decoded bitmap is released");
  }
});

test("a photo already within 1600 px keeps its size and is not upscaled", async () => {
  for (const [width, height] of [
    [800, 600],
    [1600, 900],
    [1, 1],
  ] as const) {
    const ui = photoHarness({ decode: () => ({ width, height }) });
    const photo = await ui.shrink({ name: "small.png", type: "image/png", size: 90_000 });
    assert.ok(photo);
    assert.equal(photo.mime, "image/jpeg", "a small PNG is still sent as a JPEG");
    assert.equal(decoded(photo.data), `jpeg:${width}x${height}`);
    assert.deepEqual(
      ui.canvases[0]?.drawn.map((d) => [d.width, d.height]),
      [[width, height]],
    );
  }
});

test("an iPhone HEIC photo over 4 MB that the browser decodes is sent as a JPEG", async () => {
  const ui = photoHarness({ decode: () => ({ width: 4032, height: 3024 }) });
  const chosen = await ui.choose({ name: "IMG_0042.HEIC", type: "image/heic", size: 6 * MB });
  assert.equal(chosen.isError, false, chosen.message);
  assert.equal(chosen.photo?.mime, "image/jpeg");
  assert.equal(chosen.photo?.name, "IMG_0042.HEIC");
  assert.equal(decoded(chosen.photo?.data ?? ""), "jpeg:1600x1200");
  assert.equal(chosen.photoName, "IMG_0042.HEIC");
  assert.equal(chosen.reading, false);
});

test("a photo the browser can't decode is sent as it is when it's an allowed type under 4 MB", async () => {
  const ui = photoHarness(); // createImageBitmap() rejects every file
  for (const [type, mime] of [
    ["image/jpeg", "image/jpeg"],
    ["image/jpg", "image/jpeg"],
    ["image/png", "image/png"],
    ["image/gif", "image/gif"],
    ["image/webp", "image/webp"],
  ] as const) {
    for (const size of [300_000, 4 * MB]) {
      const chosen = await ui.choose({ name: "meal", type, size });
      assert.equal(chosen.isError, false, `${type} of ${size} bytes: ${chosen.message}`);
      assert.equal(chosen.photo?.mime, mime);
      assert.equal(decoded(chosen.photo?.data ?? ""), "file:meal", "the original file is sent");
    }
  }
  assert.equal(ui.canvases.length, 0, "nothing was drawn for a photo that didn't decode");
});

test("a photo the browser can't decode is refused with a message when it's too big or not allowed", async () => {
  const ui = photoHarness();
  for (const [file, message] of [
    [{ name: "IMG_0042.HEIC", type: "image/heic", size: 2 * MB }, /JPEG, PNG, GIF or WebP/],
    [{ name: "menu.pdf", type: "application/pdf", size: 100_000 }, /JPEG, PNG, GIF or WebP/],
    [{ name: "no-type", type: "", size: 100_000 }, /JPEG, PNG, GIF or WebP/],
    [{ name: "big.jpg", type: "image/jpeg", size: 4 * MB + 1 }, /over 4 MB/],
    [{ name: "big.png", type: "image/png", size: 12 * MB }, /over 4 MB/],
  ] as const) {
    const chosen = await ui.choose(file);
    assert.equal(chosen.photo, null, `${file.name} should not be sent`);
    assert.equal(chosen.photoName, "", `${file.name} is not shown as chosen`);
    assert.equal(chosen.isError, true, `${file.name} is refused as an error`);
    assert.match(chosen.message, message);
    assert.equal(chosen.reading, false);
  }
});

test("a photo the browser decodes but can't encode as JPEG falls back to the original file", async () => {
  const ui = photoHarness({ decode: () => ({ width: 4032, height: 3024 }), encode: () => null });
  const small = await ui.choose({ name: "IMG_0042.jpg", type: "image/jpeg", size: 3 * MB });
  assert.equal(small.photo?.mime, "image/jpeg");
  assert.equal(decoded(small.photo?.data ?? ""), "file:IMG_0042.jpg");

  const big = await ui.choose({ name: "IMG_0043.jpg", type: "image/jpeg", size: 6 * MB });
  assert.equal(big.photo, null);
  assert.match(big.message, /over 4 MB/);
});
