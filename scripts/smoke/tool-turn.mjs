// Run only from the native smokes, after package discovery in their temporary HOME.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

const [host, root, agentDir, mode] = process.argv.slice(2)
assert.ok(host === "pi" || host === "omp")
assert.equal(path.resolve(process.env.HOME), path.resolve(root, "home"))
assert.ok(path.resolve(agentDir).startsWith(`${path.resolve(root)}/`))
const isPi = host === "pi"
const lifecycleOnly = mode === "--lifecycle-only"
const installedPackage = mode
const cwd = path.join(root, "tool-turn")
const config = path.join(cwd, `.${host}`, "hook")
const debugLog = path.join(cwd, "hooks.ndjson")
const models = path.join(agentDir, isPi ? "models.json" : "models.yml")
const target = isPi ? "@types/会議　メモ.ts" : "@types/generated.ts"
const edited = lifecycleOnly ? "sample.txt" : "@types/space test.ts"
mkdirSync(config, { recursive: true })
mkdirSync(path.join(cwd, "@types"))
writeFileSync(path.join(cwd, edited), "initial\n")
const astFiles = isPi ? [] : ["src/a.ts", "src/b.ts"]
if (!isPi) {
  mkdirSync(path.join(cwd, "src"))
  for (const file of astFiles) writeFileSync(path.join(cwd, file), "beforeCall(42);\n")
}

const record = { bash: `printf '%s\\n' "$(cat)" >> events.ndjson` }
const lifecycle = [
  ...["session.created", "session.deleted", "tool.before.*", "tool.after.*"].map(event => ({ event, actions: [record] })),
  // Force overlap with OMP print-mode shutdown. Deletion must follow idle.
  { event: "session.idle", actions: [{ bash: "sleep 0.1" }, record] },
  ...["main", "child"].map(scope => ({
    event: "session.idle", scope,
    actions: [{ bash: `printf '%s\\t%s\\t%s\\t%s\\n' ${scope} "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" >> sessions.tsv` }],
  })),
  { event: "user.prompt.submit", actions: [{ bash: "echo same-turn-context" }] },
]
const hooks = lifecycleOnly ? lifecycle : [
  ...lifecycle,
  { event: "tool.before.*", action: "modify", actions: [{ bash: `if grep -q 'redirect.ts'; then echo '{"tool_args":{"path":"protected.ts"}}'; fi` }] },
  { event: "tool.before.write", actions: [{ bash: "if grep -q 'protected.ts'; then echo protected-by-hook >&2; exit 2; fi" }] },
  { event: "tool.before.write", action: "modify", actions: [{ bash: `if grep -q 'requested.ts'; then echo '{"tool_args":{"path":"${target}"}}'; fi` }] },
  { event: "tool.before.bash", action: "stop", actions: [{ bash: "if grep -q 'touch blocked'; then echo blocked-by-hook >&2; exit 2; fi" }] },
  { event: "tool.before.grep", actions: [{ confirm: { message: "Allow search?" } }] },
  { event: "tool.after.read", actions: [{ tool: { name: "read", args: { path: "follow-up-marker", auth: "synthetic-credential" } } }] },
  { event: "tool.after.write", async: true, actions: [{ bash: "touch async-ran" }] },
  { event: "file.changed", scope: "main", conditions: ["matchesCodeFiles", { matchesAnyPath: ["@types/**", "src/**"] }, { matchesAllPaths: "**/*.ts" }], actions: [record] },
  { event: "file.changed", scope: "child", actions: [{ bash: "touch wrong-scope" }] },
]
writeFileSync(path.join(config, "hooks.yaml"), JSON.stringify({ hooks }))

// Let each tool finish before requesting the next one. Only the model is simulated.
const edit = path => isPi
  ? { path, edits: [{ oldText: "initial", newText: "edited" }] }
  : { input: `@@:open ${path}\n@@:find\ninitial\n@@:rep\nedited` }
const calls = lifecycleOnly ? [["read", { path: edited }]] : [
  ["write", { path: "requested.ts", content: "written\n" }],
  ["bash", { command: "touch blocked" }],
  ["grep", { pattern: "written", path: target }],
  ["read", { path: target }],
  ["bash", { command: "touch @types/shell.ts" }],
  ["edit", edit(isPi ? "@types/space　test.ts" : edited)],
  ["edit", edit("@types/missing.ts")],
  ["write", { path: "redirect.ts", content: "must be blocked" }],
  ...isPi ? [] : [
    ["ast_edit", { ops: [{ pat: "beforeCall($A)", out: "afterCall($A)" }], paths: ["src/*.ts"] }],
    ["bash", { command: 'resolve "Apply the fixture rewrite."' }],
  ],
]
let activeCalls = calls
const requests = []
let testingTask = false
function taskCall({ messages, tools }) {
  // OMP can make extra model requests for task titles. Only answer the
  // specific user messages on turns that have tools.
  const last = messages.at(-1)
  if (!tools || last.role !== "user") return
  const content = JSON.stringify(last.content)
  if (content.includes("Check hook behavior")) {
    return ["task", { context: "Smoke test", tasks: [{ task: "Read the fixture", solutionSpace: target }] }]
  }
  if (content.includes("Read the fixture")) return ["read", { path: target }]
}
const server = createServer(async (req, res) => {
  if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end()
  let body = ""
  req.setEncoding("utf8")
  for await (const chunk of req) body += chunk
  if (activeCalls !== calls && requests.length >= 12) return res.writeHead(400).end()
  const call = testingTask ? taskCall(JSON.parse(body)) : activeCalls[requests.length]
  requests.push(body)
  const id = `smoke-${requests.length}`
  const delta = call ? {
    role: "assistant",
    tool_calls: [{ index: 0, id, type: "function", function: { name: call[0], arguments: JSON.stringify(call[1]) } }],
  } : { role: "assistant", content: "Done." }
  res.writeHead(200, { "content-type": "text/event-stream" })
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: call ? "tool_calls" : "stop" }]) {
    const chunk = { id, model: "smoke-model", object: "chat.completion.chunk", created: 1, choices: [{ index: 0, ...choice }] }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  res.end("data: [DONE]\n\n")
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
const smoke = {
  baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "smoke-key",
  models: [{ id: "smoke-model", name: "Smoke Model", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 4000 }],
}
const runTurn = (...sessionArgs) => runTurnIn(cwd, sessionArgs)
function launch(project) {
  const options = isPi ? ["--provider", "smoke", "--model", "smoke-model"] : ["--no-title", "--no-lsp", "--model", "smoke/smoke-model"]
  const args = ["--offline", "--session-dir", path.join(root, "tool-sessions"), "--no-context-files",
    "--tools", testingTask ? "read,task" : [...new Set(activeCalls.map(([name]) => name))].join(","), ...options]
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.HOME, TMPDIR: process.env.TMPDIR,
    ...(isPi ? {
      PI_CODING_AGENT_DIR: agentDir, npm_config_prefix: process.env.npm_config_prefix, NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX,
    } : { OMP_PROFILE: process.env.OMP_PROFILE, OMP_SKIP_SETUP: "1" }),
    PI_YAML_HOOKS_TRUST_PROJECT: "1",
    PI_YAML_HOOKS_DEBUG: "1", PI_YAML_HOOKS_LOG_FILE: path.join(project, "hooks.ndjson"),
  }
  return { args, env }
}

async function runTurnIn(project, sessionArgs) {
  const { args, env } = launch(project)
  const run = promisify(execFile)(host, [...args, ...sessionArgs, "-p", "Check hook behavior"], {
    cwd: project, timeout: 60000, env,
  })
  // Both CLIs read piped input until EOF before starting a turn.
  run.child.stdin.end()
  return run
}

function scenario(name, configData, tools, seed = {}) {
  const project = path.join(root, name)
  const dir = path.join(project, `.${host}`, "hook")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "hooks.yaml"), JSON.stringify(configData))
  for (const [file, text] of Object.entries(seed)) writeFileSync(path.join(project, file), text)
  requests.length = 0
  testingTask = false
  activeCalls = tools
  return project
}

async function checkGuard() {
  const pack = "examples/pre-tool-developer-guards"
  const batch = isPi ? [] : [["edit", { input: edit("batch.ts").input + "\n" + edit(".env").input }]]
  const project = scenario("guard", {
    imports: [`../../${pack}/hooks.yaml`],
    hooks: [{ event: "tool.before.*", actions: [
      { bash: `if [ ! -f continued ]; then echo '{"tool_name":"edit","tool_args":{"unknown":"private-probe"}}' | node ${pack}/pre-tool-policy.mjs; fi` },
      { bash: "touch continued" },
    ] }],
  }, [
    ["edit", edit(".env")], ["write", { path: "credentials.json", content: "blocked" }],
    ["edit", edit("safe.ts")], ...batch,
  ], { ".env": "initial\n", "safe.ts": "initial\n", "batch.ts": "initial\n" })
  cpSync(path.join(installedPackage, pack), path.join(project, pack), { recursive: true })
  const { stderr } = await runTurnIn(project, [])
  assert.equal((stderr.match(/Allowed edit without complete inspection/g) ?? []).length, 1)
  assert.ok(!stderr.includes("private-probe") && existsSync(path.join(project, "continued")))
  assert.equal(requests.length, activeCalls.length + 1)
  for (const i of isPi ? [1, 2] : [1, 2, 4]) {
    const reply = JSON.parse(requests[i]).messages.at(-1)
    assert.match(JSON.stringify(reply.content), /Blocked (edit|write) to protected path/)
  }
  for (const file of [".env", "batch.ts"]) assert.equal(readFileSync(path.join(project, file), "utf8"), "initial\n")
  assert.ok(!existsSync(path.join(project, "credentials.json")))
  assert.equal(readFileSync(path.join(project, "safe.ts"), "utf8"), "edited\n")
  console.log(`${host} packaged guard: protected files unchanged, safe edit applied, one nonblocking warning`)
}

async function checkPartialEdit() {
  const events = ["file.changed", "tool.after.*", "tool.after.edit", "session.idle"]
  const hooks = events.flatMap(event => [
    { event, actions: [record] },
    ...["a.ts", "b.ts"].map(file => ({
      event, conditions: [{ matchesAnyPath: file }], actions: [{ bash: `echo '${event}' >> ${file}.hits` }],
    })),
  ])
  const input = edit("a.ts").input + "\n" + edit("b.ts").input.replace("initial", "no match here")
  const project = scenario("partial", { hooks }, [["edit", { input }]], { "a.ts": "initial\n", "b.ts": "initial\n" })
  await runTurnIn(project, [])
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(JSON.parse(requests[1]).messages.at(-1).content), /rejected/i)
  const read = file => readFileSync(path.join(project, file), "utf8")
  assert.equal(read("a.ts"), "edited\n")
  assert.equal(read("b.ts"), "initial\n")
  const rows = read("events.ndjson").trim().split("\n").map(JSON.parse)
  assert.deepEqual(rows.map(row => row.event), events)
  for (const row of rows) {
    assert.deepEqual(row.files, [path.join(row.cwd, "a.ts")])
    assert.deepEqual(row.changes, [{ operation: "modify", path: row.files[0] }])
  }
  assert.equal(read("a.ts.hits").trim().split("\n").length, 4)
  assert.ok(!existsSync(path.join(project, "b.ts.hits")))
  console.log("omp mixed rejection: A edited, B unchanged, A only on " + events.join(", ") + ", B matches 0")
}

const files = row => (row.files ?? []).map(file => path.isAbsolute(file) ? path.relative(row.cwd, file) : file)
const follow = path => ({ tool: { name: "read", args: { path } } })
async function checkStartup(mode) {
  const project = scenario("startup-" + mode, { hooks: [
    { event: "session.created", actions: [follow("startup-marker")] },
    { event: "tool.after.write", actions: [follow("active-marker")] },
  ] }, [["write", { path: "marker.ts", content: "written" }]])
  const { stdout, stderr } = await runTurnIn(project, mode === "json" ? ["--mode", "json"] : [])
  if (mode === "json") {
    const frames = stdout.trim().split("\n").map(JSON.parse)
    assert.ok(frames.every(frame => frame.type) && frames.some(frame => frame.type === "agent_end"))
  }
  assert.equal((stderr.match(/Skipped tool: on session.created/g) ?? []).length, 1)
  assert.doesNotMatch(stdout + stderr, /already processing|startup-marker/)
  assert.equal(requests.length, isPi ? 3 : 2)
  for (const body of requests) assert.equal((body.match(/Check hook behavior/g) ?? []).length, 1)
  assert.ok(requests.every(body => !body.includes("startup-marker")))
  assert.equal(requests.findIndex(body => body.includes("active-marker")), requests.length - 1)
  assert.ok(!readFileSync(path.join(project, "hooks.ndjson"), "utf8").includes("startup-marker"))
  console.log(`${host} ${mode}: ${requests.length} requests, user first, active marker last, startup skipped once`)
}

async function checkIdle(mode) {
  const project = scenario("idle-" + mode, { hooks: [
    { event: "session.idle", actions: [record] },
    { event: "session.idle", conditions: [{ matchesAnyPath: "marker.ts" }], actions: [follow("idle-marker")] },
    { event: "session.deleted", actions: [follow("shutdown-marker"), record] },
  ] }, [["write", { path: "marker.ts", content: "written" }]])
  const { stdout, stderr } = await runTurnIn(project, mode === "json" ? ["--mode", "json"] : [])
  if (mode === "json") stdout.trim().split("\n").forEach(line => JSON.parse(line))
  assert.equal(requests.length, isPi ? 3 : 2)
  assert.equal(requests.findIndex(body => body.includes("idle-marker")), isPi ? 2 : -1)
  assert.ok(!requests.some(body => body.includes("shutdown-marker")))
  assert.equal((stderr.match(/Skipped tool: on session.idle/g) ?? []).length, isPi ? 0 : 1)
  const rows = readFileSync(path.join(project, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
  assert.deepEqual(rows.map(row => [row.event, files(row)]), [
    ["session.idle", ["marker.ts"]], ...isPi ? [["session.idle", []]] : [], ["session.deleted", []],
  ])
  const log = readFileSync(path.join(project, "hooks.ndjson"), "utf8")
  assert.equal((log.match(/Tool action queued a follow-up prompt/g) ?? []).length, isPi ? 1 : 0)
  console.log(`${host} ${mode}: idle ${isPi ? "delivered on request 3" : "skipped once"}, no shutdown send`)
}

async function rpc(project, answers, interact, extra = []) {
  const { args, env } = launch(project)
  const child = spawn(host, [...args, ...extra, "--mode", "rpc"], { cwd: project, env })
  const closed = once(child, "close")
  const frames = []
  const dialogs = []
  const invalid = []
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n")
  child.stderr.resume()
  createInterface({ input: child.stdout }).on("line", line => {
    let frame
    try { frame = JSON.parse(line) } catch { invalid.push(line); return }
    frames.push(frame)
    if (frame.type === "extension_ui_request" && frame.method === "confirm") {
      dialogs.push(frame.message)
      const confirmed = answers.shift()
      if (confirmed === "disconnect") child.stdin.end()
      else send({ type: "extension_ui_response", id: frame.id, confirmed: confirmed === true })
    }
  })
  const wait = async (label, check) => {
    const until = Date.now() + 15000
    while (Date.now() < until) {
      const match = check()
      if (match) return match
      if (child.exitCode !== null) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error(`${host} RPC missing ${label}: ${frames.map(f => f.type).slice(-12)}`)
  }
  let serial = 0
  async function command(type, fields) {
    const id = String(++serial)
    send({ id, type, ...fields })
    const reply = await wait(type, () => frames.find(f => f.type === "response" && f.id === id))
    assert.ok(reply.success, `${type}: ${reply.error}`)
    return reply.data
  }
  try {
    const initial = await command("get_state")
    await interact({ initial, command, wait, frames, dialogs })
    if (!child.stdin.writableEnded) child.stdin.end()
    await wait("clean EOF", () => child.exitCode !== null)
    assert.deepEqual(await closed, [0, null])
    assert.deepEqual(invalid, [])
    return { dialogs, id: initial.sessionId }
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL")
    await closed
  }
}

async function checkApproval() {
  const confirm = message => ({ confirm: { message } })
  const touch = file => ({ bash: `echo done >> ${file}` })
  const project = scenario("approval", { hooks: [
    { event: "session.created", actions: [confirm("startup"), touch("startup")] },
    { event: "tool.before.write", actions: [confirm("before")] },
    { event: "tool.after.write", actions: [confirm("after"), { bash: record.bash.replace("events.ndjson", "approved") }] },
    { event: "tool.after.write", actions: [touch("independent")] },
    { event: "session.deleted", actions: [confirm("shutdown"), touch("shutdown")] },
    { event: "session.deleted", actions: [record] },
  ] }, ["blocked", "kept", "allowed"].map(path => ["write", { path, content: "written" }]))
  const { dialogs, id } = await rpc(project, [...(isPi ? [] : [true]), false, true, false, true, true], async ({ command, wait, frames }) => {
    await command("prompt", { message: "/hooks-validate" })
    await wait("validation", () => frames.some(frame => JSON.stringify(frame).includes("Active hooks are valid")))
    await command("prompt", { message: "Approval control" })
    await wait("agent_end", () => frames.some(frame => frame.type === "agent_end"))
    await command("get_state")
  })
  assert.deepEqual(dialogs, [...(isPi ? [] : ["startup"]), "before", "before", "after", "before", "after"])
  const read = file => readFileSync(path.join(project, file), "utf8")
  for (const file of ["blocked", "shutdown"]) assert.ok(!existsSync(path.join(project, file)))
  assert.equal(existsSync(path.join(project, "startup")), !isPi)
  assert.equal(read("kept"), "written")
  assert.equal(read("allowed"), "written")
  assert.deepEqual(files(JSON.parse(read("approved"))), ["allowed"])
  assert.equal(read("independent"), "done\ndone\n")
  const cleanup = JSON.parse(read("events.ndjson"))
  assert.deepEqual([cleanup.event, cleanup.session_id], ["session.deleted", id])
  console.log(`${host} RPC ${id} dialogs ${dialogs}, approved 1, independent 2, clean EOF`)
}

async function checkDisconnect() {
  const confirm = message => [{ confirm: { message } }, { bash: "touch missed" }]
  const project = scenario("disconnect", { hooks: [
    { event: "session.created", actions: confirm("startup") },
    { event: "tool.before.write", actions: confirm("before") },
    { event: "session.idle", actions: confirm("idle") },
    { event: "session.deleted", actions: [record] },
  ] }, [["write", { path: "file", content: "test" }]])
  const answers = isPi ? ["disconnect"] : [false, "disconnect"]
  const { dialogs, id } = await rpc(project, answers, async ({ command, wait, dialogs }) => {
    await command("prompt", { message: "write" })
    await wait("pending confirmation", () => dialogs.includes("before"))
  })
  assert.deepEqual(dialogs, isPi ? ["before"] : ["startup", "before"])
  for (const file of ["file", "missed"]) assert.ok(!existsSync(path.join(project, file)))
  const cleanup = JSON.parse(readFileSync(path.join(project, "events.ndjson"), "utf8"))
  assert.deepEqual([cleanup.event, cleanup.session_id], ["session.deleted", id])
  console.log(`${host} RPC ${id} pending confirmation: EOF without approval, no file, one cleanup`)
}

async function checkFork() {
  const events = ["session.created", "session.deleted", "session.idle"]
  const hooks = events.map(event => ({ event, actions: [
    { bash: `echo "${event}|$PI_SESSION_ID|$PI_SESSION_FILE|$PI_MODEL" >> visits` },
  ] }))
  const project = scenario("departures", { hooks }, [["read", { path: "seed" }]], { seed: "sample" })
  const cancel = path.join(project, "cancel-first.ts")
  writeFileSync(cancel, `export default pi => {
    let first = true
    pi.on("session_before_branch", () => { if (first) { first = false; return { cancel: true } } })
  }`)
  const visits = () => readFileSync(path.join(project, "visits"), "utf8").trim().split("\n")
  let expected
  await rpc(project, [], async ({ command, wait, frames }) => {
    async function prompt(message) {
      const start = frames.length
      await command("prompt", { message })
      await wait(message, () => frames.slice(start).some(frame => frame.type === "agent_end"))
      return command("get_state")
    }
    await prompt("first")
    const parent = await prompt("second")
    const { messages } = await command("get_branch_messages")
    const entryId = messages.at(-1).entryId
    assert.ok(entryId && parent.sessionId && parent.sessionFile)
    assert.equal((await command("fork", { entryId })).cancelled, true)
    assert.equal((await command("get_state")).sessionId, parent.sessionId)
    assert.ok(!visits().some(line => line.startsWith("session.deleted")))
    assert.equal((await command("branch", { entryId })).cancelled, false)
    const branch = await prompt("branch turn")
    assert.ok(branch.sessionId && branch.sessionFile)
    await command("switch_session", { sessionPath: parent.sessionFile })
    assert.equal((await command("get_state")).sessionId, parent.sessionId)
    assert.equal((await command("fork", { entryId })).cancelled, false)
    const fork = await prompt("fork turn")
    assert.ok(fork.sessionId && fork.sessionFile)
    assert.equal(new Set([parent.sessionId, branch.sessionId, fork.sessionId]).size, 3)
    const row = (event, state) => [event, state.sessionId, state.sessionFile, "smoke-model"].join("|")
    expected = [row("session.created", parent), row("session.idle", parent), row("session.idle", parent),
      row("session.deleted", parent), row("session.idle", branch), row("session.deleted", branch),
      row("session.deleted", parent), row("session.idle", fork), row("session.deleted", fork)]
  }, ["-e", cancel])
  assert.deepEqual(visits(), expected)
  console.log("omp RPC visits", visits().map(line => line.split("|").slice(0, 2).join(":")).join(" "))
}

async function checkAbort() {
  const project = scenario("cancellation", { hooks: [
    { event: "session.idle", actions: [record] },
    { event: "session.idle", conditions: [{ matchesAnyPath: "a.ts" }], actions: [{ bash: "echo A >> hits" }] },
    { event: "session.idle", conditions: [{ matchesAnyPath: "control.ts" }], actions: [follow("rpc-idle-marker")] },
    { event: "session.deleted", actions: [record] },
  ] }, [["write", { path: "a.ts", content: "written" }], ["bash", { command: `node -e 'require("node:fs").writeFileSync("tool.pid", String(process.pid)); setTimeout(() => {}, 60000)'` }]])
  const file = path.join(project, "events.ndjson")
  // Only count complete records while Bash is still appending to the file.
  const rows = () => existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).map(JSON.parse) : []
  const pidFile = path.join(project, "tool.pid")
  let pid
  const running = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if (error.code !== "ESRCH") throw error
      return false
    }
  }
  let id
  await rpc(project, [], async ({ initial, command, frames, wait }) => {
    id = initial.sessionId
    assert.ok(id)
    await command("prompt", { message: "interrupt" })
    await wait("bash start", () => frames.some(f => f.type === "tool_execution_start" && f.toolName === "bash"))
    const started = Date.now()
    pid = await wait("tool PID", () => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")))
    assert.ok(pid > 1 && running())
    assert.deepEqual(rows(), [])
    await command("abort")
    await wait("tool process exit", () => !running())
    assert.ok(Date.now() - started < 60000, "tool expired naturally")
    await wait("cancelled idle", () => rows().length === 1 && existsSync(path.join(project, "hits")))
    await command("prompt", { message: "unrelated" })
    await wait("unrelated idle", () => rows().length === 2)
    activeCalls[requests.length] = ["write", { path: "control.ts", content: "ok" }]
    await command("prompt", { message: "control" })
    await wait("interactive idle follow-up", () => requests.some(body => body.includes("rpc-idle-marker")) && rows().length >= 4)
  })
  assert.ok(!running())
  assert.equal(readFileSync(path.join(project, "control.ts"), "utf8"), "ok")
  assert.equal(requests.filter(body => body.includes("rpc-idle-marker")).length, 1)
  assert.equal(readFileSync(path.join(project, "hits"), "utf8"), "A\n")
  assert.equal(readFileSync(path.join(project, "a.ts"), "utf8"), "written")
  const actual = rows().map(row => [row.session_id, row.event, files(row)])
  assert.deepEqual(actual, [
    [id, "session.idle", ["a.ts"]], [id, "session.idle", []],
    [id, "session.idle", ["control.ts"]], [id, "session.idle", []], [id, "session.deleted", []],
  ])
  console.log(`${host} RPC ${id}: cancelled A, PID ${pid} gone, unrelated [], one control follow-up, cleanup`)
}

const sessions = () => readFileSync(path.join(cwd, "sessions.tsv"), "utf8").trim().split("\n").map(line => line.split("\t"))
writeFileSync(models, JSON.stringify({ providers: { smoke } }), { flag: "wx" })
let rows
try {
  await runTurn()
  assert.ok(requests.length > calls.length, `Only ${requests.length} model requests`)
  assert.ok(requests[0].includes("same-turn-context"), "prompt context missing")
  rows = readFileSync(path.join(cwd, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
  if (lifecycleOnly) {
    assert.ok(requests[1].includes("initial"), "read did not return the fixture")
    assert.deepEqual(rows.map(row => row.event), ["session.created", "tool.before.*", "tool.after.*", "session.idle", "session.deleted"])
  } else {
    assert.ok(requests[2].includes("blocked-by-hook"), "bash guard did not block")
    assert.ok(requests[3].includes("Blocked by user via confirm action"), "headless confirmation did not deny")
    assert.ok(requests[8].includes("protected-by-hook"), "guard missed a rewritten destination")
    const last = requests.at(-1)
    assert.ok(last.includes("follow-up-marker") && last.includes("synthetic-credential"), "tool follow-up missing or altered")
    const log = readFileSync(debugLog, "utf8")
    assert.ok(log.includes("follow-up-marker") && !log.includes("synthetic-credential"), "unsafe follow-up diagnostics")
  }

  // The model returns only text on subsequent turns. Reopen the fork in a
  // fresh process so the child check cannot rely on cached parent state.
  const parent = sessions()[0][1]
  await runTurn("--fork", parent)
  const fork = sessions()[1][1]
  assert.notEqual(fork, parent)
  await runTurn("--session", fork)
  assert.deepEqual(sessions(), [
    ["main", parent, "smoke", "smoke-model"],
    ["child", fork, "smoke", "smoke-model"],
    ["child", fork, "smoke", "smoke-model"],
  ])

  if (!isPi) {
    // Without a session file only OMP's per-event agent identity distinguishes
    // a task from its parent. The task also has no session_stop event.
    testingTask = true
    const events = ["session.created", "user.prompt.submit", "tool.before.read", "tool.after.read", "session.idle", "session.deleted"]
    const scoped = ["main", "child"].flatMap(scope => events.map(event => ({
      event, scope, actions: [{ bash: `echo ${event} >> ${scope}.log` }],
    })))
    writeFileSync(path.join(config, "hooks.yaml"), JSON.stringify({ hooks: scoped }))
    await runTurn("--no-session")
    const trace = scope => readFileSync(path.join(cwd, `${scope}.log`), "utf8").trim().split("\n")
    assert.deepEqual(trace("child"), events)
    assert.deepEqual(trace("main"), events.filter(event => !event.startsWith("tool.")))
    console.log("omp task: parent and subagent scopes verified without session files")
  }
  if (!lifecycleOnly) await checkGuard()
  if (!lifecycleOnly && !isPi) await checkPartialEdit()
  if (!lifecycleOnly) {
    for (const mode of ["print", "json"]) {
      await checkStartup(mode)
      await checkIdle(mode)
    }
    await checkApproval()
    await checkDisconnect()
    if (!isPi) await checkFork()
    await checkAbort()
  }
} finally {
  server.closeAllConnections()
  server.close()
  unlinkSync(models)
}

if (lifecycleOnly) {
  console.log(`${host} lifecycle: ${rows.map(row => row.event).join(" -> ")}; prompt, fork and resume verified`)
  process.exit(0)
}
for (const name of ["requested.ts", "redirect.ts", "protected.ts", "blocked", "wrong-scope", "@types/missing.ts"]) assert.ok(!existsSync(path.join(cwd, name)), name)
assert.ok(existsSync(path.join(cwd, "async-ran")), "async hook did not run")
assert.ok(existsSync(path.join(cwd, "@types/shell.ts")), "allowed bash did not run")
assert.equal(readFileSync(path.join(cwd, target), "utf8"), "written\n")
assert.equal(readFileSync(path.join(cwd, edited), "utf8"), "edited\n")
const events = name => rows.filter(row => row.event === name)
assert.equal(new Set(rows.map(row => row.session_id)).size, 1)
assert.equal(rows[0].event, "session.created")
assert.equal(rows.at(-1).event, "session.deleted")
assert.deepEqual(events("tool.before.*").map(row => row.tool_name), calls.map(([name]) => name))
assert.deepEqual(events("tool.after.*").map(row => row.tool_name), ["write", "read", "bash", "edit", "edit", ...isPi ? [] : ["ast_edit", "bash"]])
const changed = [target, "@types/shell.ts", edited, ...astFiles]
if (!isPi) {
  for (const file of astFiles) assert.equal(readFileSync(path.join(cwd, file), "utf8"), "afterCall(42);\n")
  const applied = events("file.changed").at(-1)
  assert.equal(applied.tool_name, "bash")
  assert.deepEqual(files(applied), astFiles)
}
assert.deepEqual(events("file.changed").flatMap(files), changed)
assert.deepEqual(events("session.idle").map(files), [changed])
console.log(`${host} tool turn: ${rows.map(row => row.event).join(" -> ")}; prompt, rewrite, block, follow-up, async, paths, fork and resume verified`)
