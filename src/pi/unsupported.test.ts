// Side-effect import: registers the PI HookPolicy with the core loader.
// P2 #22 separated core/load-hooks from src/pi/*; standalone tests that
// exercise PI diagnostics through `parseHooksFile` must opt the policy in.
import type { HookPolicy } from "../core/types.js"
import { parseHooksFile } from "../core/load-hooks.js"
import { ompHookPolicy, piHookPolicy } from "./unsupported.js"

interface Case {
  readonly name: string
  readonly yaml: string
  readonly check: (result: ReturnType<typeof parseHooksFile>) => { ok: boolean; detail?: string }
  readonly policy?: HookPolicy
}

const cases: Case[] = [
  ...[piHookPolicy, ompHookPolicy].map((policy): Case => ({
    name: "confirm migration advice is per hook, excludes prompt contents and preserves hard errors",
    policy,
    yaml: `hooks:
  - event: session.idle
    actions: [{ confirm: { message: private } }, { confirm: { message: another } }]
  - { event: tool.after.write, actions: [{ confirm: { message: private } }] }
  - { event: tool.before.write, actions: [{ confirm: { message: private } }] }
  - { event: user.prompt.submit, actions: [{ confirm: { message: private } }] }`,
    check: ({ hooks, errors, advisories = [] }) => ({
      ok: hooks.size === 3 && errors.length === 1 && !hooks.has("user.prompt.submit") &&
        advisories.length === 2 && ["session.idle", "tool.after.write"].every((event, index) =>
          advisories[index].includes(`/virtual/hooks.yaml#hooks[${index}]] ${event}`) &&
          advisories[index].includes("tool.before.*") && advisories[index].includes("remaining actions") &&
          !advisories[index].includes("private")),
      detail: JSON.stringify({ errors, advisories }),
    }),
  })),
  ...[
    { host: "Pi", policy: piHookPolicy, names: ["codemode", "tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"], foreign: "gitlab" },
    { host: "OMP", policy: ompHookPolicy, names: [
      "wait", "gitlab", "video_read", "hub", "resolve", "reject", "propose", "report_issue", "generate_image", "tts",
      "init_experiment", "run_experiment", "log_experiment", "update_notes",
    ], foreign: "codemode" },
  ].map(({ host, policy, names, foreign }): Case => ({
    name: `${host} recognizes its own tools and still flags tools specific to the other host`,
    policy,
    yaml: JSON.stringify({ hooks: [...names, foreign].map(name => ({ event: `tool.after.${name}`, actions: [{ notify: "done" }] })) }),
    check: ({ errors, advisories = [] }) => ({
      ok: !errors.length && advisories.length === 1 && advisories[0].includes(`#hooks[${names.length}]`),
      detail: JSON.stringify({ errors, advisories }),
    }),
  })),
  ...Object.entries({ Pi: piHookPolicy, OMP: ompHookPolicy }).map(([host, policy]): Case => ({
    name: `${host} rejects unsupported replacements without discarding valid disables`,
    policy,
    yaml: `hooks:
  - { override: deploy, event: session.idle, actions: [{ command: /deploy }] }
  - { override: feedback, event: session.idle, runIn: main, actions: [{ notify: done }] }
  - { override: obsolete, disable: true }
`,
    check: ({ errors, overrides }) => {
      const rejected = errors.filter((error) => error.code === "unsupported_on_pi")
      return rejected.length === 2 && rejected.some((error) => error.message.includes("command:")) &&
        rejected.some((error) => error.message.includes("runIn: main")) &&
        overrides.length === 1 && overrides[0]?.targetId === "obsolete" && overrides[0].disable
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ errors, overrides }) }
    },
  })),
  {
    name: "command: action → error",
    yaml: `hooks:
  - event: session.idle
    actions:
      - command: "/deploy"
`,
    check: (result) => {
      const hasErr = result.errors.some((e) => e.code === "unsupported_on_pi" && e.message.includes("command: actions are not supported on PI"))
      return hasErr
        ? { ok: true }
        : { ok: false, detail: `errors=${JSON.stringify(result.errors)}` }
    },
  },
  {
    name: "tool: action → advisory (no error)",
    yaml: `hooks:
  - event: session.idle
    actions:
      - tool:
          name: echo
`,
    check: (result) => {
      const relevantErrors = result.errors.filter((e) => e.code === "unsupported_on_pi")
      const hasAdvisory = (result.advisories ?? []).some((a) => a.includes("tool: actions run as current-session prompts"))
      if (relevantErrors.length > 0) return { ok: false, detail: `unexpected pi errors=${JSON.stringify(relevantErrors)}` }
      if (!hasAdvisory) return { ok: false, detail: `advisories=${JSON.stringify(result.advisories)}` }
      return { ok: true }
    },
  },
  {
    name: "runIn: main on non-bash action → error",
    yaml: `hooks:
  - event: session.idle
    runIn: main
    actions:
      - tool:
          name: echo
`,
    check: (result) => {
      const hasErr = result.errors.some((e) => e.code === "unsupported_on_pi" && e.message.includes("runIn: main is only supported for bash actions on PI"))
      return hasErr ? { ok: true } : { ok: false, detail: `errors=${JSON.stringify(result.errors)}` }
    },
  },
  {
    name: "scope: child → advisory",
    yaml: `hooks:
  - event: session.idle
    scope: child
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const hasAdvisory = (result.advisories ?? []).some((a) => a.includes("scope: child filters via session ancestry"))
      return hasAdvisory ? { ok: true } : { ok: false, detail: `advisories=${JSON.stringify(result.advisories)}, errors=${JSON.stringify(result.errors)}` }
    },
  },
  {
    name: "tool.before.multiedit → advisory (tool name never matches)",
    yaml: `hooks:
  - event: tool.before.multiedit
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const hasAdvisory = (result.advisories ?? []).some((a) =>
        a.includes("PI built-ins are bash, powershell, read, edit, write, grep, find, ls"),
      )
      return hasAdvisory ? { ok: true } : { ok: false, detail: `advisories=${JSON.stringify(result.advisories)}, errors=${JSON.stringify(result.errors)}` }
    },
  },
  {
    // P3-4: allow-list now flags ANY unknown tool name, not just the three
    // OpenCode-only legacy names. Typos like `write_file` are caught.
    name: "tool.after.write_file → advisory (unknown tool, allow-list reject)",
    yaml: `hooks:
  - event: tool.after.write_file
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const hasAdvisory = (result.advisories ?? []).some((a) =>
        a.includes("PI built-ins are bash, powershell, read, edit, write, grep, find, ls"),
      )
      return hasAdvisory ? { ok: true } : { ok: false, detail: `advisories=${JSON.stringify(result.advisories)}, errors=${JSON.stringify(result.errors)}` }
    },
  },
  {
    // P3-4: built-in tool names must NOT trigger the advisory. `write`
    // is in PI_BUILTIN_TOOLS, so a hook on tool.after.write should load
    // cleanly with no PI-specific advisories.
    name: "tool.after.write → no advisory (PI built-in)",
    yaml: `hooks:
  - event: tool.after.write
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasUnexpected = advisories.some((a) => a.includes("PI built-ins are bash"))
      return hasUnexpected
        ? { ok: false, detail: `unexpected advisory for built-in: ${JSON.stringify(advisories)}` }
        : { ok: true }
    },
  },
  {
    // P3-4: wildcard event must be silent (no advisory).
    name: "tool.before.* wildcard → no advisory",
    yaml: `hooks:
  - event: tool.before.*
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasUnexpected = advisories.some((a) => a.includes("PI built-ins are bash"))
      return hasUnexpected
        ? { ok: false, detail: `unexpected advisory for wildcard: ${JSON.stringify(advisories)}` }
        : { ok: true }
    },
  },
  {
    name: "tool.before.glob → no advisory under OMP policy",
    yaml: `hooks:
  - event: tool.before.glob
    actions:
      - bash: "echo hi"
`,
    policy: ompHookPolicy,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasUnexpected = advisories.some((advisory) => advisory.includes("This tool name will never match"))
      return hasUnexpected
        ? { ok: false, detail: `unexpected advisory for OMP built-in: ${JSON.stringify(advisories)}` }
        : { ok: true }
    },
  },
  {
    name: "unknown tool name → host-aware advisory under OMP policy",
    yaml: `hooks:
  - event: tool.after.write_file
    actions:
      - bash: "echo hi"
`,
    policy: ompHookPolicy,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasOmpAdvisory = advisories.some(
        (advisory) => advisory.includes("OMP built-ins include") && advisory.includes("This tool name will never match"),
      )
      return hasOmpAdvisory
        ? { ok: true }
        : { ok: false, detail: `missing OMP advisory: ${JSON.stringify(advisories)}` }
    },
  },
  {
    name: "command, runIn, and tool-action diagnostics remain under OMP policy",
    yaml: `hooks:
  - event: session.idle
    actions:
      - command: "/deploy"
  - event: session.idle
    runIn: main
    actions:
      - tool:
          name: echo
`,
    policy: ompHookPolicy,
    check: (result) => {
      const messages = result.errors
        .filter((error) => error.code === "unsupported_on_pi")
        .map((error) => error.message)
      const advisories = result.advisories ?? []
      const commandError = messages.some((message) => message.includes("command: actions are not supported on PI"))
      const runInError = messages.some((message) => message.includes("runIn: main is only supported for bash actions on PI"))
      const toolAdvisory = advisories.some((advisory) =>
        advisory.includes("tool: actions run as current-session prompts"),
      )
      return commandError && runInError && toolAdvisory
        ? { ok: true }
        : { ok: false, detail: JSON.stringify({ messages, advisories }) }
    },
  },
  {
    // Pi 0.86 added the powershell built-in; a hook on it must not warn.
    name: "tool.before.powershell → no advisory (Pi built-in)",
    yaml: `hooks:
  - event: tool.before.powershell
    actions:
      - bash: "echo hi"
`,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasUnexpected = advisories.some((advisory) => advisory.includes("This tool name will never match"))
      return hasUnexpected
        ? { ok: false, detail: `unexpected advisory for Pi built-in: ${JSON.stringify(advisories)}` }
        : { ok: true }
    },
  },
  {
    // OMP 18.2.6 additions: context_notes, new_context, security_scan, and the
    // hidden think tool must all be recognised so hooks on them stay silent.
    name: "OMP 18 added built-ins including find produce no advisory",
    yaml: `hooks:
  - event: tool.before.find
    actions:
      - bash: "echo hi"
  - event: tool.before.context_notes
    actions:
      - bash: "echo hi"
  - event: tool.before.new_context
    actions:
      - bash: "echo hi"
  - event: tool.before.security_scan
    actions:
      - bash: "echo hi"
  - event: tool.before.think
    actions:
      - bash: "echo hi"
`,
    policy: ompHookPolicy,
    check: (result) => {
      const advisories = result.advisories ?? []
      const hasUnexpected = advisories.some((advisory) => advisory.includes("This tool name will never match"))
      return hasUnexpected
        ? { ok: false, detail: `unexpected advisory for OMP built-in: ${JSON.stringify(advisories)}` }
        : { ok: true }
    },
  },
  {
    // OMP 18 dropped inspect_image and browser from the canonical list, and
    // computer was never canonical. Hooks on them must keep the honest
    // never-match advisory.
    name: "OMP 18 removed built-ins still warn as never-match",
    yaml: `hooks:
  - event: tool.before.inspect_image
    actions:
      - bash: "echo hi"
  - event: tool.before.browser
    actions:
      - bash: "echo hi"
  - event: tool.before.computer
    actions:
      - bash: "echo hi"
`,
    policy: ompHookPolicy,
    check: (result) => {
      const advisories = result.advisories ?? []
      const neverMatch = advisories.filter((advisory) => advisory.includes("This tool name will never match"))
      return neverMatch.length === 3
        ? { ok: true }
        : { ok: false, detail: `expected 3 never-match advisories, got ${JSON.stringify(advisories)}` }
    },
  },
]

export function main(): number {
  let failures = 0
  // Silence the [pi-yaml-hooks] console.info noise so the test output is a clean
  // per-case pass/fail log.
  const originalInfo = console.info
  console.info = () => {}
  try {
    for (const c of cases) {
      const result = parseHooksFile("/virtual/hooks.yaml", c.yaml, c.policy ? { policy: c.policy } : {})
      const outcome = c.check(result)
      if (outcome.ok) {
        originalInfo(`PASS  ${c.name}`)
      } else {
        failures += 1
        originalInfo(`FAIL  ${c.name} -- ${outcome.detail ?? "no detail"}`)
      }
    }
  } finally {
    console.info = originalInfo
  }
  console.info(`\n${cases.length - failures}/${cases.length} passed`)
  return failures === 0 ? 0 : 1
}

const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /unsupported\.test\.(ts|js)$/.test(process.argv[1])

if (invokedDirectly) {
  const code = main()
  process.exit(code)
}
