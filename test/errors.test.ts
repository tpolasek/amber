import assert from "node:assert/strict";
import { test } from "node:test";
import { errorMessage } from "../src/errors.js";

test("returns the message of a plain error", async () => {
  assert.equal(errorMessage(new Error("plain failure")), "plain failure");
  assert.equal(errorMessage("not an error"), "Unknown provider error");
});

test("folds the cause chain into fetch failures", async () => {
  const error = Object.assign(new TypeError("fetch failed"), {
    cause: new Error("getaddrinfo ENOTFOUND api.z.ai"),
  });
  assert.equal(errorMessage(error), "fetch failed (getaddrinfo ENOTFOUND api.z.ai)");
});

test("joins nested causes and caps the chain depth", async () => {
  const error = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Socket error"), {
      cause: Object.assign(new Error("other side closed"), {
        cause: new Error("ECONNRESET"),
      }),
    }),
  });
  assert.equal(errorMessage(error), "fetch failed (Socket error: other side closed: ECONNRESET)");
});
