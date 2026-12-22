import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { executeBashHook } from "../core/bash-executor.js"

const cwd = mkdtempSync(join(tmpdir(), "hook-guard-"))
after(() => rmSync(cwd, { force: true, recursive: true }))
const script = fileURLToPath(new URL("../../examples/pre-tool-developer-guards/pre-tool-policy.mjs", import.meta.url))

function guard(tool_args: unknown, tool_name = "edit") {
  return spawnSync(process.execPath, [script], {
    cwd, encoding: "utf8", input: JSON.stringify({ tool_name, tool_args }),
  })
}

test("guard checks every direct path and OMP open header", () => {
  for (const alias of ["path", "file", "filePath", "file_path"]) {
    assert.equal(guard({ [alias]: ".env" }).status, 2)
  }
  assert.equal(guard({ path: "secrets/db" }, "write").status, 2)
  for (const input of ["@@:open .env", '@@:open "a b/.env.local"', "@@:open src/a\n@@:open x y/secrets/file"]) {
    assert.equal(guard({ input }).status, 2)
  }
  const safe = guard({ input: "@@:open src/a b\n@@:find\ntext\n@@:rep\nmention .env\n\\@@:open .env" })
  assert.equal(safe.status, 0)
  assert.equal(safe.stderr, "")
})

test("guard checks both sides of moves and all members of mixed calls", () => {
  for (const args of [
    { path: "ok", edits: [{ rename: ".env" }] },
    { edits: [{ path: "ok" }, { path: ".env", move: "ok" }] },
    { path: "ok", input: "@@:open .env" },
    { input: "*** Begin Patch\n*** Update File: ok\n*** Move to: secrets/a\n*** End Patch" },
    { input: "*** Update File: .env\n*** Move to: ok" },
    { input: "[ok#A0B1]\nMV .env" },
    { input: '[ok#1234]\nMV "a b/.env"' },
    { input: "['.env'#1234]\nMV ok" },
    { input: "[ok#1234]\nMV '.env'" },
    { input: "[.env#1234]  \nMV ok" },
    { input: "[ok#1234]\n  MV .env" },
    { input: '[".env"#1234]\nMV ok' },
    { input: "*** Begin Patch\n*** Add File: ok\n+x\n  *** Delete File: .env\n*** End Patch" },
    { input: "[.env#A0B1]\nMV ok" },
  ]) assert.equal(guard(args).status, 2)
  assert.equal(guard({ input: "*** Update File: ok\n*** Move to: '.env'" }).status, 0)
  assert.equal(guard({ input: "*** Update File: ok\n@@\n *** Delete File: .env" }).status, 0)
  assert.equal(guard({ path: "old", edits: [{ rename: "new" }] }).status, 0)
  assert.equal(guard({ input: "@@:open ok\n@@:find\nx\n@@:rep\nMV .env\n*** Move to: .env" }).status, 0)
})

test("unknown targets warn once without exposing the payload or bypassing known blocks", async () => {
  for (const args of [
    { input: "[ok#1234]\nMV" }, { input: "*** Update File: ok\n*** Move to:" },
    { input: "private-body" }, { input: "@@:open src/a\n@@:open" },
    { edits: [{ path: "ok" }, {}] }, { _pi_hooks_tool_args_truncated: true },
  ]) {
    const result = guard(args)
    assert.equal(result.status, 1)
    assert.equal(result.stderr, "Allowed edit without complete inspection. Some target paths are unknown.\n")
  }
  assert.equal(guard({ input: '@@:open "incomplete\n@@:open .env' }).status, 2)
  const messages: string[] = []
  const original = console.error
  try {
    console.error = text => messages.push(text)
    const context = { session_id: "s", cwd, event: "tool.before.edit", _pi_hooks_truncated: true }
    const result = await executeBashHook({ command: `node "${script}"`, context, projectDir: cwd })
    assert.equal(result.blocking, false)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /Allowed edit without complete inspection/)
    assert.doesNotMatch(messages[0], /command=|pre-tool-policy/)
  } finally {
    console.error = original
  }
})
