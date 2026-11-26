import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearReadCache, executeFileTool, FILE_TOOLS } from "../src/file-tools.js";
import { bashSpillDirectory } from "../src/bash-tool.js";
import type { Session } from "../src/types.js";

function session(): Session {
  const now = new Date().toISOString();
  return { id: "test.session.name", title: "test", createdAt: now, updatedAt: now, messages: [] };
}

test("exposes text-only Read, Write, and Edit definitions", () => {
  assert.deepEqual(FILE_TOOLS.map((tool) => tool.name), ["Read", "Write", "Edit"]);
  const readProperties = FILE_TOOLS[0]?.input_schema.properties ?? {};
  assert.deepEqual(Object.keys(readProperties), ["file_path", "offset", "limit", "force"]);
  assert.equal("pages" in readProperties, false);
  assert.match(FILE_TOOLS[0]?.description ?? "", /force to true/);
  assert.match(FILE_TOOLS[1]?.description ?? "", /must not have changed/);
  assert.match(FILE_TOOLS[2]?.description ?? "", /must not have changed/);
});

test("Read returns numbered lines and records full-read state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "first\nsecond\nthird\n", "utf8");
  const canonicalFilePath = await realpath(filePath);
  const current = session();
  const result = await executeFileTool("Read", { file_path: filePath }, current, directory);

  assert.equal(result.filePath, canonicalFilePath);
  assert.equal(result.output, "     1→first\n     2→second\n     3→third");
  assert.equal(result.resultText, "     1→first\n     2→second\n     3→third");
  assert.deepEqual(result.readRange, { startLine: 1, endLine: 3, totalLines: 3 });
  assert.equal(current.fileReadState?.[canonicalFilePath]?.full, true);

  const partial = await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 1 }, session(), directory);
  assert.equal(partial.output, "     2→second");
  assert.deepEqual(partial.readRange, { startLine: 2, endLine: 2, totalLines: 3 });
});

test("Read deduplicates ranges already present in conversation context", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "one\ntwo\nthree\nfour\n", "utf8");
  const current = session();

  await executeFileTool("Read", { file_path: filePath, offset: 1, limit: 3 }, current, directory);
  const cached = await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 2 }, current, directory);

  assert.equal(cached.output, "Cached Read · content unchanged");
  assert.deepEqual(cached.readRange, { startLine: 2, endLine: 3, totalLines: 4 });
  assert.match(cached.resultText, /Read cache hit/);
  assert.doesNotMatch(cached.resultText, /system-reminder|Reuse|Do not/);
  assert.doesNotMatch(cached.resultText, /two\n.*three/s);
});

test("Read force returns an unchanged cached range again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "one\ntwo\n", "utf8");
  const current = session();

  await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 1 }, current, directory);
  const forced = await executeFileTool(
    "Read",
    { file_path: filePath, offset: 2, limit: 1, force: true },    current,
    directory,
  );

  assert.equal(forced.output, "     2→two");
  await assert.rejects(
    executeFileTool("Read", { file_path: filePath, force: "true" }, current, directory),
    /Read force must be a boolean/,
  );
});

test("Read validates content hashes before returning a cache hit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "one\ntwo\n", "utf8");
  const canonicalFilePath = await realpath(filePath);
  const current = session();
  await executeFileTool("Read", { file_path: filePath }, current, directory);

  await writeFile(filePath, "six\ntwo\n", "utf8");
  const changedMetadata = await stat(filePath);
  const cachedState = current.fileReadState?.[canonicalFilePath];
  assert.ok(cachedState);
  cachedState.mtimeMs = changedMetadata.mtimeMs;
  cachedState.size = changedMetadata.size;

  const refreshed = await executeFileTool("Read", { file_path: filePath }, current, directory);
  assert.equal(refreshed.output, "     1→six\n     2→two");
  assert.doesNotMatch(refreshed.resultText, /Read cache hit/);
});

test("adjacent Read ranges combine to deduplicate a later overlapping range", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "one\ntwo\nthree\nfour\n", "utf8");
  const current = session();

  await executeFileTool("Read", { file_path: filePath, offset: 1, limit: 2 }, current, directory);
  await executeFileTool("Read", { file_path: filePath, offset: 3, limit: 2 }, current, directory);
  const cached = await executeFileTool("Read", { file_path: filePath, offset: 1, limit: 4 }, current, directory);

  assert.equal(cached.output, "Cached Read · content unchanged");
  await executeFileTool("Write", { file_path: filePath, content: "all covered\n" }, current, directory);
});

test("Read deduplicates repeated empty and beyond-EOF results", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "empty.txt");
  await writeFile(filePath, "", "utf8");
  const current = session();

  await executeFileTool("Read", { file_path: filePath }, current, directory);
  const emptyCached = await executeFileTool("Read", { file_path: filePath }, current, directory);
  const beyondCached = await executeFileTool("Read", { file_path: filePath, offset: 100, limit: 2 }, current, directory);

  assert.equal(emptyCached.output, "Cached Read · content unchanged");
  assert.equal(beyondCached.output, "Cached Read · content unchanged");
});

test("partial Read does not authorize an existing-file write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "first\nsecond\nthird\n", "utf8");
  const canonicalFilePath = await realpath(filePath);
  const current = session();
  await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 1 }, current, directory);
  assert.equal(current.fileReadState?.[canonicalFilePath]?.full, false);
  await assert.rejects(
    executeFileTool("Write", { file_path: filePath, content: "replacement\n" }, current, directory),
    /not been fully read/,
  );
});

test("partial Read authorizes Edit of covered lines but not unread lines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "first\nsecond\nthird\nfourth\n", "utf8");
  const current = session();
  await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 2 }, current, directory);

  await assert.rejects(
    executeFileTool("Edit", { file_path: filePath, old_string: "first", new_string: "1st" }, current, directory),
    /Lines 1-1 of .* have not been read yet/,
  );
  await assert.rejects(
    executeFileTool("Edit", { file_path: filePath, old_string: "third\nfourth", new_string: "3rd\n4th" }, current, directory),
    /Lines 3-4 of .* have not been read yet/,
  );
  const edited = await executeFileTool(
    "Edit",
    { file_path: filePath, old_string: "second\nthird", new_string: "2nd\n3rd" },    current,
    directory,
  );
  assert.match(edited.resultText, /updated successfully/);
  assert.equal(await readFile(filePath, "utf8"), "first\n2nd\n3rd\nfourth\n");
});

test("Edit with replace_all requires every occurrence to sit in read lines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "dup\nother\ndup\n", "utf8");
  const current = session();
  await executeFileTool("Read", { file_path: filePath, offset: 2, limit: 1 }, current, directory);

  await assert.rejects(
    executeFileTool(
      "Edit",
      { file_path: filePath, old_string: "dup", new_string: "twin", replace_all: true },      current,
      directory,
    ),
    /Lines 1-1 of .* have not been read yet/,
  );
});

test("Edit rejects a file that was never read or changed since its last Read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "sample.txt");
  await writeFile(filePath, "first\nsecond\n", "utf8");
  const unread = session();
  await assert.rejects(
    executeFileTool("Edit", { file_path: filePath, old_string: "first", new_string: "1st" }, unread, directory),
    /not been fully read/,
  );

  const stale = session();
  await executeFileTool("Read", { file_path: filePath }, stale, directory);
  await writeFile(filePath, "third\nsecond\n", "utf8");
  await assert.rejects(
    executeFileTool("Edit", { file_path: filePath, old_string: "second", new_string: "2nd" }, stale, directory),
    /changed since it was last read/,
  );
});

test("Write creates nested files, requires one full read, and resets Read coverage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "nested", "sample.txt");
  const current = session();
  const created = await executeFileTool("Write", { file_path: filePath, content: "created\n" }, current, directory);
  assert.match(created.output, /^--- \/dev\/null\n\+\+\+ b\/.*\/nested\/sample\.txt\n@@ -0,0 \+1,1 @@\n\+created$/);
  assert.equal(await readFile(filePath, "utf8"), "created\n");

  await executeFileTool("Write", { file_path: filePath, content: "updated\n" }, current, directory);
  assert.equal(await readFile(filePath, "utf8"), "updated\n");

  const afterWrite = await executeFileTool("Read", { file_path: filePath }, current, directory);
  assert.equal(afterWrite.resultText, "     1→updated");
  const cachedAfterWrite = await executeFileTool("Read", { file_path: filePath }, current, directory);
  assert.equal(cachedAfterWrite.output, "Cached Read · content unchanged");

  await writeFile(filePath, "changed\n", "utf8");
  await assert.rejects(
    executeFileTool("Write", { file_path: filePath, content: "must not overwrite\n" }, current, directory),
    /changed since it was last read/,
  );
  assert.equal(await readFile(filePath, "utf8"), "changed\n");
  await executeFileTool("Read", { file_path: filePath }, current, directory);
  await executeFileTool("Write", { file_path: filePath, content: "freshly authorized\n" }, current, directory);
  assert.equal(await readFile(filePath, "utf8"), "freshly authorized\n");
});

test("Edit requires exact uniqueness and preserves CRLF and file mode", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "script.sh");
  await writeFile(filePath, "one\r\ntwo\r\ntwo\r\n", { encoding: "utf8", mode: 0o755 });
  const current = session();
  await executeFileTool("Read", { file_path: filePath }, current, directory);

  await assert.rejects(
    executeFileTool("Edit", { file_path: filePath, old_string: "two", new_string: "three" }, current, directory),
    /Found 2 matches/,
  );
  const edited = await executeFileTool(
    "Edit",
    { file_path: filePath, old_string: "two", new_string: "three", replace_all: true },    current,
    directory,
  );
  assert.match(edited.output, /^--- a\/.*\/script\.sh\n\+\+\+ b\/.*\/script\.sh\n@@/);
  assert.match(edited.output, /-two\n-two\n\+three\n\+three/);
  assert.equal(await readFile(filePath, "utf8"), "one\r\nthree\r\nthree\r\n");
  assert.equal((await stat(filePath)).mode & 0o777, 0o755);

  const afterEdit = await executeFileTool("Read", { file_path: filePath }, current, directory);
  assert.match(afterEdit.resultText, /1→one\n\s+2→three/);
  const cachedAfterEdit = await executeFileTool("Read", { file_path: filePath }, current, directory);
  assert.equal(cachedAfterEdit.output, "Cached Read · content unchanged");
});

test("Edit treats replacement dollar sequences as literal text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "route.ts");
  await writeFile(filePath, "const tasks = 1;\nconst after = 2;\n", "utf8");
  const current = session();
  await executeFileTool("Read", { file_path: filePath }, current, directory);

  await executeFileTool(
    "Edit",
    {
      file_path: filePath,
      old_string: "const tasks = 1;",
      new_string: "const tasks = 1;\nconst git = `/git$`;",
    },    current,
    directory,
  );
  assert.equal(await readFile(filePath, "utf8"), "const tasks = 1;\nconst git = `/git$`;\nconst after = 2;\n");

  await executeFileTool("Read", { file_path: filePath }, current, directory);
  await executeFileTool(
    "Edit",
    {
      file_path: filePath,
      old_string: "const git = `/git$`;",
      new_string: "const git = `/git$'`;\nconst extra = '$&$1';",
      replace_all: true,
    },    current,
    directory,
  );
  assert.equal(
    await readFile(filePath, "utf8"),
    "const tasks = 1;\nconst git = `/git$'`;\nconst extra = '$&$1';\nconst after = 2;\n",
  );
});

test("Edit with an empty old_string creates a missing file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "nested", "created.txt");
  const current = session();
  const result = await executeFileTool(
    "Edit",
    { file_path: filePath, old_string: "", new_string: "created by edit\n" },    current,
    directory,
  );
  assert.match(result.output, /^--- \/dev\/null\n\+\+\+ b\/.*\/nested\/created\.txt\n@@/);
  assert.equal(await readFile(filePath, "utf8"), "created by edit\n");
});

test("an aborted session prevents non-shell file tools from executing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const filePath = join(directory, "should-not-exist.txt");
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    executeFileTool(
      "Write",
      { file_path: filePath, content: "not written\n" },      session(),
      directory,
      controller.signal,
    ),
    { name: "AbortError" },
  );
  await assert.rejects(stat(filePath), { code: "ENOENT" });
});

test("Write and Edit finish safely when abort arrives after they start", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const writePath = join(directory, "write.txt");
  const editPath = join(directory, "edit.txt");

  const writeController = new AbortController();
  const write = executeFileTool(
    "Write",
    { file_path: writePath, content: "complete write\n" },    session(),
    directory,
    writeController.signal,
  );
  writeController.abort();
  await write;
  assert.equal(await readFile(writePath, "utf8"), "complete write\n");

  const editController = new AbortController();
  const edit = executeFileTool(
    "Edit",
    { file_path: editPath, old_string: "", new_string: "complete edit\n" },    session(),
    directory,
    editController.signal,
  );
  editController.abort();
  await edit;
  assert.equal(await readFile(editPath, "utf8"), "complete edit\n");
});

test("file tools resolve relative paths from CWD and read paths outside the working directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const outside = await mkdtemp(join(tmpdir(), "amber-outside-"));
  const binaryPath = join(directory, "binary.dat");
  const imagePath = join(directory, "image.png");
  const outsidePath = join(outside, "outside.txt");
  await writeFile(binaryPath, Buffer.from([1, 0, 2]));
  await writeFile(imagePath, "not really an image", "utf8");
  await writeFile(outsidePath, "outside", "utf8");
  const current = session();

  await writeFile(join(directory, "relative.txt"), "relative", "utf8");
  const canonicalRelativePath = await realpath(join(directory, "relative.txt"));
  const relative = await executeFileTool("Read", { file_path: "relative.txt" }, current, directory);
  assert.equal(relative.filePath, canonicalRelativePath);
  assert.equal(relative.resultText, "     1→relative");
  await assert.rejects(executeFileTool("Read", { file_path: binaryPath }, current, directory), /only supports text/);
  await assert.rejects(executeFileTool("Read", { file_path: imagePath }, current, directory), /unsupported or corrupt image/);
  await assert.rejects(executeFileTool("Write", { file_path: imagePath, content: "text" }, current, directory), /Images can be read but not written/);
  await assert.rejects(
    executeFileTool("Edit", { file_path: imagePath, old_string: "not", new_string: "still not" }, current, directory),
    /Images can be read but not written/,
  );
  const outsideRead = await executeFileTool("Read", { file_path: outsidePath }, current, directory);
  assert.equal(outsideRead.filePath, await realpath(outsidePath));
  assert.equal(outsideRead.resultText, "     1→outside");
  const outsideWrite = await executeFileTool("Write", { file_path: join(outside, "written.txt"), content: "outside write\n" }, current, directory);
  assert.equal(await readFile(join(outside, "written.txt"), "utf8"), "outside write\n");
  assert.match(outsideWrite.resultText, /updated successfully|created successfully/);
});

test("Read opens spilled Bash output in the system temp spill directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-files-"));
  const spilledPath = join(bashSpillDirectory(), "file-tools-test.log");
  await mkdir(bashSpillDirectory(), { recursive: true });
  await writeFile(spilledPath, "spilled\noutput\n", "utf8");
  const current = session();
  const result = await executeFileTool("Read", { file_path: spilledPath }, current, directory);
  assert.equal(result.filePath, await realpath(spilledPath));
  assert.equal(result.resultText, "     1→spilled\n     2→output");
  await rm(spilledPath, { force: true });
});

test("Read returns image bytes as an image on the tool result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-images-"));
  const pngPath = join(directory, "shot.png");
  const jpegPath = join(directory, "photo.jpg");
  const pdfPath = join(directory, "doc.pdf");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(6)]);
  await writeFile(pngPath, pngBytes);
  await writeFile(jpegPath, jpegBytes);
  await writeFile(pdfPath, "%PDF-1.4", "utf8");
  const current = session();

  const canonicalPngPath = await realpath(pngPath);
  const png = await executeFileTool("Read", { file_path: pngPath }, current, directory);
  assert.equal(png.filePath, canonicalPngPath);
  assert.deepEqual(png.image, { mediaType: "image/png", data: pngBytes.toString("base64") });
  assert.match(png.resultText, /Read .*shot\.png: image\/png image \(.* KiB\) attached to this tool result\./);
  assert.equal(png.output, png.resultText);
  assert.equal(png.readRange, undefined);
  assert.equal(current.fileReadState?.[canonicalPngPath]?.full, true);

  const cached = await executeFileTool("Read", { file_path: pngPath }, current, directory);
  assert.equal(cached.output, "Cached Read · content unchanged");
  assert.equal(cached.image, undefined);
  assert.match(cached.resultText, /Read cache hit/);
  assert.doesNotMatch(cached.resultText, /system-reminder|Reuse|Do not/);

  const forced = await executeFileTool("Read", { file_path: pngPath, force: true }, current, directory);
  assert.deepEqual(forced.image, { mediaType: "image/png", data: pngBytes.toString("base64") });

  const changedBytes = Buffer.concat([pngBytes, Buffer.from([0x01])]);
  await writeFile(pngPath, changedBytes);
  const changed = await executeFileTool("Read", { file_path: pngPath }, current, directory);
  assert.deepEqual(changed.image, { mediaType: "image/png", data: changedBytes.toString("base64") });

  const jpeg = await executeFileTool("Read", { file_path: jpegPath }, current, directory);
  assert.deepEqual(jpeg.image, { mediaType: "image/jpeg", data: jpegBytes.toString("base64") });

  await assert.rejects(executeFileTool("Read", { file_path: pdfPath }, current, directory), /Read does not support PDFs/);
});

test("compaction invalidates all Read coverage removed from active context", () => {
  const current = session();
  current.fileReadState = {
    "/tmp/pic.png": { mtimeMs: 1, size: 10, hash: "image", full: true, hasRead: true },
    "/tmp/code.ts": {
      mtimeMs: 1, size: 10, hash: "text", full: true, hasRead: true, totalLines: 1,
      ranges: [{ startLine: 1, endLine: 1 }],
    },
  };

  clearReadCache(current);

  assert.equal(current.fileReadState, undefined);
});

test("plan mode permits only its plan file through Write and Edit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "amber-plan-files-"));
  const planPath = join(directory, "plans", "quiet.river.stone.md");
  const sourcePath = join(directory, "source.ts");
  const current = session();
  const policy = { onlyMutationPath: planPath };

  await executeFileTool(
    "Write",
    { file_path: planPath, content: "# Plan\n" },    current,
    directory,
    undefined,
    policy,
  );
  assert.equal(await readFile(planPath, "utf8"), "# Plan\n");
  await executeFileTool(
    "Edit",
    { file_path: planPath, old_string: "# Plan", new_string: "# Revised plan" },    current,
    directory,
    undefined,
    policy,
  );
  assert.equal(await readFile(planPath, "utf8"), "# Revised plan\n");
  await assert.rejects(
    executeFileTool(
      "Write",
      { file_path: sourcePath, content: "changed\n" },      current,
      directory,
      undefined,
      policy,
    ),
    /only permits Write or Edit for the active plan file/,
  );
  await assert.rejects(
    executeFileTool(
      "Edit",
      { file_path: sourcePath, old_string: "", new_string: "changed\n" },      current,
      directory,
      undefined,
      policy,
    ),
    /only permits Write or Edit for the active plan file/,
  );

  await executeFileTool("Write", { file_path: sourcePath, content: "normal mode\n" }, current, directory);
  assert.equal(await readFile(sourcePath, "utf8"), "normal mode\n");
});
