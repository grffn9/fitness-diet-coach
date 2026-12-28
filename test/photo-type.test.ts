import assert from "node:assert/strict";
import { test } from "node:test";
import { isInvalidImageError, isTextOnlyRejection } from "../src/app.ts";
import { parseDiningRequest } from "../src/dining.ts";
import { parseMealEstimateRequest } from "../src/meal-log.ts";
import { ValidationError } from "../src/profile.ts";

const TODAY = "2026-12-20";
const base64 = (bytes: string) => Buffer.from(bytes, "latin1").toString("base64");

const PHOTOS: [string, string][] = [
  ["image/jpeg", "\xff\xd8\xff\xe0\x00\x10JFIF\x00"],
  ["image/jpeg", "\xff\xd8\xff\xe1\x00\x10Exif\x00"],
  ["image/png", "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"],
  ["image/gif", "GIF87a\x01\x00\x01\x00"],
  ["image/gif", "GIF89a\x01\x00\x01\x00"],
  ["image/webp", "RIFF\x24\x00\x00\x00WEBPVP8 "],
];

const NOT_PHOTOS: [string, string][] = [
  ["HTML", "<!doctype html><p>Menu</p>"],
  ["SVG", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
  ["PDF", "%PDF-1.7\n"],
  ["HEIC", "\x00\x00\x00\x18ftypheic\x00\x00\x00\x00"],
  ["AVIF", "\x00\x00\x00\x1cftypavif\x00\x00\x00\x00"],
  ["BMP", "BM\x46\x00\x00\x00"],
  ["WAV, which is RIFF like WebP", "RIFF\x24\x00\x00\x00WAVEfmt "],
  ["a PNG signature after other bytes", " \x89PNG\r\n\x1a\n"],
  ["a cut-off signature", "\x89PNG"],
  ["one byte", "\xff"],
];

function problemOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ValidationError);
    return error.message;
  }
  assert.fail("the photo was accepted");
}

test("a photo is sent with the type its first bytes show, whatever type it claims", () => {
  for (const [real, bytes] of PHOTOS) {
    const data = base64(bytes);
    for (const claimed of ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", ""]) {
      const photo = { mime: claimed, data };
      const menu = parseDiningRequest({ menuImage: photo }, TODAY).menuImage;
      assert.equal(menu?.mime, real, `${real} claimed as ${claimed}`);
      assert.equal(menu.data, data);
      assert.equal(parseMealEstimateRequest({ photo }, TODAY).photo?.mime, real);
    }
    const url = `data:image/png;base64,${data}`;
    assert.equal(parseDiningRequest({ menuImage: url }, TODAY).menuImage?.mime, real);
  }
});

test("a file that isn't a photo is refused with advice to try another, whatever type it claims", () => {
  for (const [what, bytes] of NOT_PHOTOS) {
    for (const mime of ["image/png", "image/jpeg", "image/webp", "text/html"]) {
      const photo = { mime, data: base64(bytes) };
      assert.equal(
        problemOf(() => parseDiningRequest({ menuImage: photo }, TODAY)),
        "Menu image must be JPEG, PNG, GIF, or WebP. Try another photo, or paste the menu text.",
        what,
      );
      assert.equal(
        problemOf(() => parseMealEstimateRequest({ photo }, TODAY)),
        "Meal photo must be JPEG, PNG, GIF, or WebP. Try another photo, or describe the meal.",
        what,
      );
    }
  }
});

test("providers' reported wordings for a photo they can't use are about the photo", () => {
  for (const message of [
    // Anthropic
    "messages.0.content.0.image.source.base64.data: Image does not match the provided media type image/png",
    "The image was specified using the image/jpeg media type, but the image appears to be a image/png image",
    "messages.0.content.0.image.source.base64.data: image exceeds 5 MB maximum",
    "At least one of the image dimensions exceed max allowed size: 8000 pixels",
    // OpenAI
    "You uploaded an unsupported image. Please make sure your image is valid.",
    "The image data you provided does not represent a valid image. Please check your input",
    "Invalid image.",
    "HTTP 400: invalid_image_format",
    // Gemini
    "Provided image is not valid.",
    "Unsupported MIME type: image/gif",
  ]) {
    assert.equal(isInvalidImageError(message), true, message);
    assert.equal(isTextOnlyRejection(message), false, message);
  }
});

test("a model that takes no photos at all isn't mistaken for a bad photo", () => {
  for (const message of [
    "Unsupported image input: this model only accepts text",
    "Image inputs are not supported by this model",
    "This model does not support images",
    "unknown variant `image_url`, expected `text`",
  ]) {
    assert.equal(isInvalidImageError(message), false, message);
    assert.equal(isTextOnlyRejection(message), true, message);
  }
  for (const message of ["Request contains an invalid argument.", "Unsupported parameter: top_k"]) {
    assert.equal(isInvalidImageError(message), false, message);
  }
});
