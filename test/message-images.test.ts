import test from "node:test";
import assert from "node:assert/strict";
import {
  hydrateProviderImages,
  imageDataUrl,
  imageMediaTypeForPath,
  isStoredImage,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_TOTAL_IMAGE_BYTES,
  parseMessageImages,
  providerImageLimitError,
  sniffImageMediaType,
  stripProviderImages,
} from "../src/message-images.js";
import type { Message, ProviderMessage } from "../src/types.js";

const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

function errorOf(result: ReturnType<typeof parseMessageImages>): string {
  return "error" in result ? result.error : "";
}

test("maps image paths to media types", () => {
  assert.equal(imageMediaTypeForPath("/tmp/shot.PNG"), "image/png");
  assert.equal(imageMediaTypeForPath("/tmp/photo.jpeg"), "image/jpeg");
  assert.equal(imageMediaTypeForPath("/tmp/photo.jpg"), "image/jpeg");
  assert.equal(imageMediaTypeForPath("/tmp/anim.gif"), "image/gif");
  assert.equal(imageMediaTypeForPath("/tmp/pic.webp"), "image/webp");
  assert.equal(imageMediaTypeForPath("/tmp/notes.txt"), undefined);
  assert.equal(imageMediaTypeForPath("/tmp/noext"), undefined);
});

test("sniffs media types from magic bytes", () => {
  assert.equal(sniffImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00])), "image/png");
  assert.equal(sniffImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageMediaType(Buffer.from("GIF89a", "latin1")), "image/gif");
  assert.equal(sniffImageMediaType(Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1")])), "image/webp");
  assert.equal(sniffImageMediaType(Buffer.from("not really an image")), undefined);
  assert.equal(sniffImageMediaType(Buffer.alloc(0)), undefined);
});

test("formats data URLs", () => {
  assert.equal(imageDataUrl({ mediaType: "image/png", data: "aGVsbG8=" }), "data:image/png;base64,aGVsbG8=");
  assert.equal(isStoredImage({ mediaType: "image/png", data: "aGVsbG8=" }), false);
  assert.equal(isStoredImage({ mediaType: "image/png", ref: `${"a".repeat(64)}.png` }), true);
});

test("hydrates only the stored images inside the provider window", async () => {
  const now = new Date().toISOString();
  const ref = (character: string) => `${character.repeat(64)}.png`;
  const stored = (character: string) => ({ mediaType: "image/png" as const, ref: ref(character) });
  const messages: Message[] = [
    { id: "summarized", role: "user", content: "Old", createdAt: now, status: "complete", images: [stored("0")] },
    { id: "in-window", role: "user", content: "New", createdAt: now, status: "complete", images: [stored("a"), stored("b")] },
    { id: "gone", role: "user", content: "Missing file", createdAt: now, status: "complete", images: [stored("c")] },
    { id: "inline", role: "user", content: "Legacy", createdAt: now, status: "complete", images: [{ mediaType: "image/png", data: "aGVsbG8=" }] },
  ];
  const cache = new Map([[ref("0"), "c3RhbGU="], [ref("b"), "Yg=="]]);
  const reads: string[] = [];

  await hydrateProviderImages(messages, 1, cache, async (imageRef) => {
    reads.push(imageRef);
    return imageRef === ref("c") ? null : `${imageRef.slice(0, 1)}29jZQ==`;
  });

  assert.deepEqual(reads, [ref("a"), ref("c")]);
  assert.deepEqual([...cache], [[ref("b"), "Yg=="], [ref("a"), "a29jZQ=="]]);
});

test("parses valid image arrays", () => {
  assert.deepEqual(parseMessageImages(undefined), { images: [] });
  assert.deepEqual(parseMessageImages(null), { images: [] });
  assert.deepEqual(parseMessageImages([]), { images: [] });
  const parsed = parseMessageImages([{ mediaType: "image/png", data: PNG_BASE64 }]);
  assert.deepEqual(parsed, { images: [{ mediaType: "image/png", data: PNG_BASE64 }] });
});

test("rejects malformed image input", () => {
  assert.match(errorOf(parseMessageImages("nope")), /array/);
  assert.match(errorOf(parseMessageImages([42])), /mediaType and data/);
  assert.match(errorOf(parseMessageImages([{ mediaType: "image/bmp", data: "aGVsbG8=" }])), /media type/);
  assert.match(errorOf(parseMessageImages([{ mediaType: "image/png", data: "not base64!" }])), /base64/);
  assert.match(errorOf(parseMessageImages([{ mediaType: "image/png", data: "data:image/png;base64,aGVsbG8=" }])), /base64/);
});

test("enforces per-image, total, and count limits", () => {
  const oversized = "A".repeat(Math.ceil((MAX_IMAGE_BYTES + 1) / 3) * 4);
  assert.match(errorOf(parseMessageImages([{ mediaType: "image/png", data: oversized }])), /at most 7 MiB/);

  const perImage = "A".repeat(Math.ceil((MAX_TOTAL_IMAGE_BYTES + 1) / 3 / 3) * 4);
  const over = parseMessageImages([
    { mediaType: "image/png", data: perImage },
    { mediaType: "image/png", data: perImage },
    { mediaType: "image/png", data: perImage },
  ]);
  assert.match(errorOf(over), /total at most 16 MiB/);

  const tooMany = Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => ({ mediaType: "image/png", data: "aGVsbG8=" }));
  assert.match(errorOf(parseMessageImages(tooMany)), /100 images/);
});

test("enforces image limits across the complete provider history", () => {
  const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "aGVsbG8=" } };
  const tooMany: ProviderMessage[] = [{
    role: "user",
    content: Array.from({ length: MAX_IMAGES_PER_MESSAGE + 1 }, () => structuredClone(image)),
  }];
  assert.match(providerImageLimitError(tooMany) ?? "", /at most 100 images/);

  const sixMiB = "A".repeat(6 * 1024 * 1024 * 4 / 3);
  const tooLarge: ProviderMessage[] = [{
    role: "user",
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: sixMiB } },
      {
        type: "tool_result",
        tool_use_id: "read-1",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: sixMiB } },
          { type: "image", source: { type: "base64", media_type: "image/png", data: sixMiB } },
        ],
      },
    ],
  }];
  assert.match(providerImageLimitError(tooLarge) ?? "", /total at most 16 MiB/);
});

test("strips image blocks from provider history, including tool results", () => {
  const history: ProviderMessage[] = [
    {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        { type: "text", text: "What is this?" },
      ],
    },
    { role: "assistant", content: "Plain turn" },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call-1",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
          { type: "text", text: "Read the file." },
        ],
      }],
    },
  ];

  assert.deepEqual(stripProviderImages(history), [
    {
      role: "user",
      content: [
        { type: "text", text: "[image attached]" },
        { type: "text", text: "What is this?" },
      ],
    },
    { role: "assistant", content: "Plain turn" },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call-1",
        content: [
          { type: "text", text: "[image attached]" },
          { type: "text", text: "Read the file." },
        ],
      }],
    },
  ]);
});
