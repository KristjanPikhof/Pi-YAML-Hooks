import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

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
