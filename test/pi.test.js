// Optional installed-Pi integration tests. Never invoke real Granted or an LLM.
// PI_CODING_AGENT_ENTRY=/path/to/pi-coding-agent/dist/index.js node --test test/pi.test.js
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const entry = process.env.PI_CODING_AGENT_ENTRY;
const extension = resolve(dirname(fileURLToPath(import.meta.url)), "../extensions/aws-assume/index.ts");

async function setup(t, { mode = "tui", dependency = true, trusted = true,
  profiles = ["test-a", "test-b"], configuredProfiles = ["test-a", "test-b"], writePolicy = true,
  globalPolicy, projectGlobal, projectPolicy, extensionPath = extension } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-assume-integration-"));
  const oldEnv = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, ".pi"));
  mkdirSync(join(cwd, "bin"));
  if (writePolicy) writeFileSync(join(cwd, ".pi/aws-assume.json"), JSON.stringify({ global: projectGlobal,
    profiles: profiles.map((pattern, n) => ({ id: `rule-${n}`, pattern })), ...projectPolicy }));
  mkdirSync(join(cwd, "agent"));
  if (globalPolicy) writeFileSync(join(cwd, "agent/aws-assume.json"), JSON.stringify(globalPolicy));
  // Discovery tests must never read the developer's real AWS configuration or credentials.
  const configPath = join(cwd, "fake-aws-config");
  const credentialsPath = join(cwd, "fake-aws-credentials");
  // test-a has a configured region so region resolution can be checked end to end.
  writeFileSync(configPath, configuredProfiles.map((name) => `[profile ${name}]\nsso_session=fake\n${name === "test-a" ? "region = us-west-2\n" : ""}`).join(""));
  writeFileSync(credentialsPath, "[metadata-only]\naws_secret_access_key=FAKE_SECRET_METADATA\n");
  const log = join(cwd, "calls");
  // A guard regression must fail the test, never fall through to the user's real AWS CLI.
  writeFileSync(join(cwd, "bin/aws"), "#!/bin/sh\necho 'fake aws must not be called' >&2\nexit 87\n", { mode: 0o755 });
  if (dependency) writeFileSync(join(cwd, "bin/granted"), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join('|')+'\\n');\nconsole.error('FAKE_SECRET_NEVER_FORWARD');\nconsole.log(JSON.stringify({Version:1,AccessKeyId:'FAKE_ACCESS',SecretAccessKey:'FAKE_SECRET',SessionToken:'FAKE_TOKEN',Expiration:new Date(Date.now()+3600000).toISOString()}));\n`, { mode: 0o755 });
  // Exclude real Granted/AWS entirely, even if executable discovery regresses.
  process.env.PATH = join(cwd, "bin");
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.AWS_CONFIG_FILE = configPath;
  process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
  process.env.AWS_PROFILE = "unapproved-inherited-profile";
  process.env.AWS_SECRET_ACCESS_KEY = "FAKE_INHERITED_SECRET";
  delete process.env.AWS_REGION;
  delete process.env.AWS_DEFAULT_REGION;
  delete process.env.BASH_ENV;
  for (const key of Object.keys(process.env)) if (key.startsWith("BASH_FUNC_")) delete process.env[key];
  const { loadExtensions, createExtensionRuntime } = await import(new URL("./core/extensions/loader.js", pathToFileURL(resolve(entry))));
  const { initTheme } = await import(new URL("./modes/interactive/theme/theme.js", pathToFileURL(resolve(entry))));
  initTheme("dark");
  const runtime = createExtensionRuntime();
  runtime.getSettings = () => ({ shellPath: "/bin/bash", shellCommandPrefix: "export PI_ASSUME_PREFIX_CHECK=ok" });
  const loaded = await loadExtensions([extensionPath], cwd, undefined, runtime);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const ext = loaded.extensions[0];
  const notices = [];
  const widgets = new Map();
  let prompts = 0;
  let allow = true;
  const ctx = {
    cwd, mode, hasUI: mode === "tui", isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => "fake-session", getSessionFile: () => undefined,
      getBranch: () => { throw new Error("Must not restore role state from history"); } },
    ui: { custom: (factory) => new Promise((resolve) => {
      let component;
      component = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, (value) => {
        component?.dispose();
        resolve(value);
      });
    }), notify: (message) => notices.push(message), setStatus: () => {},
      setWidget: (key, factory) => { if (factory) widgets.set(key, factory); else widgets.delete(key); },
      confirm: async () => { prompts++; return allow; }, select: async () => "test-a" },
    waitForIdle: async () => {},
  };
  const emit = async (event, extra = {}) => {
    const results = [];
    for (const handler of ext.handlers.get(event) ?? []) results.push(await handler({ type: event, ...extra }, ctx));
    return results;
  };
  const tool = (name) => ext.tools.get(name)?.definition;
  const call = (action, profile, offset) => tool("assume_profile").execute("test-call", { action, profile, offset }, undefined, undefined, ctx);
  const metadata = async () => JSON.parse((await call("status")).content[0].text);
  const count = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
  const shell = (command) => tool("aws_bash").execute("test-shell", { command }, undefined, undefined, ctx);
  await emit("session_start", { reason: "startup" });
  assert.ok(!notices.some((text) => /Pi version|Requires Pi|major version/.test(text)), "supported Pi versions must not notify");
  t.after(async () => { await emit("session_shutdown"); });
  return { cwd, configPath, log, emit, tool, call, metadata, count, shell, notices, widgets, ctx, ext,
    prompts: () => prompts, deny: () => { allow = false; } };
}

// Check emitted guidance, not model decisions. Active profiles supply the default AWS context.
// Explicit ambient requests and requests without an active profile must retain their separate rules.
function assertExecutionGuidance(text) {
  assert.match(text, /If the user requests ambient credentials or existing environment credentials, use plain bash\./);
  assert.match(text, /Otherwise, use aws_bash for AWS requests when a \/assume profile is active, unless the user requests another profile\./);
  assert.match(text, /The active profile is already selected and approved for this session\./);
  assert.match(text, /Do not ask for approval to use the active profile\./);
  assert.match(text, /Do not call assume_profile action=assume again for the active profile\./);
  assert.match(text, /If the active profile is unclear, use assume_profile action=status\./);
  assert.match(text, /Without an active profile, use plain bash unless the user or task requires an allowed \/assume profile\./);
  assert.match(text, /An ordinary AWS request does not by itself require an assumed profile/);
  assert.match(text, /To select a required profile or switch profiles, use assume_profile action=assume\./);
  assert.match(text, /Plain bash keeps the ambient AWS environment\. It does not receive the active profile's credentials\./);
  assert.match(text, /Ambient AWS commands require neither an AWS Assume policy nor an active \/assume profile\./);
  assert.doesNotMatch(text, /Select the profile with assume_profile before using aws_bash|when unclear, do not use them/);
  assert.match(text, /Missing AWS Assume setup disables only extension-managed profile access\. It does not prohibit ordinary AWS commands through plain bash/);
  assert.match(text, /Do not substitute identities for a required assumed profile\. If you cannot select or authenticate that profile, apply these rules:\n- Stop the task\.\n- Report the blocker\.\n- Do not silently substitute ambient credentials\.\n- Do not search credential stores\.\n- Do not invoke AWS\/Granted directly to obtain substitute credentials\./);
  assert.match(text, /Using ambient credentials is not a bypass when no assumed profile is required/);
  assert.match(text, /normal credential resolution\. Do not print credentials\. Do not search credential stores/);
  assert.match(text, /Do not modify the project's AWS Assume policy\. Do not modify the global AWS Assume policy\. Do not modify AWS profile files/);
}

// Reproduce an in-process source upgrade, not just a new session with already-current imports.
// TypeScript helpers must refresh after clearExtensionCache() in the same process.
for (const helper of ["policy", "session", "session-region", "profiles", "credentials"]) {
  test(`same-process reload refreshes an outdated ${helper} helper without a restart`, {
    skip: !entry,
  }, async (t) => {
    const copy = mkdtempSync(join(tmpdir(), "pi-assume-reload-"));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    const root = resolve(dirname(extension), "../..");
    cpSync(join(root, "src"), join(copy, "src"), { recursive: true });
    cpSync(join(root, "extensions"), join(copy, "extensions"), { recursive: true });
    writeFileSync(join(copy, "package.json"), '{"type":"module"}');
    const path = join(copy, "src", `${helper === "session-region" ? "session" : helper}.ts`);
    const current = readFileSync(path, "utf8");
    // A missing export in a cached helper reaches the extension as undefined, not as a load error.
    const previous = helper === "profiles"
      ? current.replace("export function discoverProfileRegionDetails(", "function discoverProfileRegionDetails(")
      : helper === "credentials"
      ? current.replace("export function resolveRegionDetails(", "function resolveRegionDetails(")
      : helper === "policy"
      ? current.replace("export function loadPolicy(", "function loadCurrentPolicy(") + "\nexport function loadPolicy() { return []; }\n"
      : helper === "session-region"
        ? current.replace(", regionSource: effective?.source ?? null", "")
        : current.replace("autoApproveRules: this.#autoApproveRules.map((rule) => ({ ...rule })), ", "");
    assert.notEqual(previous, current);
    writeFileSync(path, previous);
    const warm = join(copy, "warm.ts");
    writeFileSync(warm, helper === "profiles" || helper === "credentials"
      ? `import * as helper from "./src/${helper}.ts"; export default function(pi) { pi.registerCommand("warm", { handler() { return Object.keys(helper); } }); }`
      : helper === "policy"
      ? `import { loadPolicy } from "./src/policy.ts"; export default function(pi) { pi.registerCommand("warm", { handler() { return loadPolicy({}); } }); }`
      : `import { RoleSession } from "./src/session.ts"; export default function(pi) { pi.registerCommand("warm", { handler() { return new RoleSession({ profiles: [] }).status(); } }); }`);
    const loader = await import(new URL("./core/extensions/loader.js", pathToFileURL(resolve(entry))));
    loader.clearExtensionCache();
    const warmed = await loader.loadExtensions([warm], copy, undefined, loader.createExtensionRuntime());
    assert.deepEqual(warmed.errors, []);
    const oldValue = await warmed.extensions[0].commands.get("warm").handler();
    if (helper === "profiles") assert.ok(!oldValue.includes("discoverProfileRegionDetails"));
    else if (helper === "credentials") assert.ok(!oldValue.includes("resolveRegionDetails"));
    else if (helper === "policy") assert.deepEqual(oldValue, []);
    else if (helper === "session-region") assert.equal(oldValue.regionSource, undefined);
    else assert.equal(oldValue.autoApproveRules, undefined);
    // Update the helper on disk and perform the same factory-cache reset as /reload.
    writeFileSync(path, current);
    loader.clearExtensionCache();
    const env = await setup(t, { extensionPath: join(copy, "extensions/aws-assume/index.ts") });
    const status = await env.metadata();
    assert.notEqual(status.available, false);
    assert.deepEqual(status.profiles, ["test-a", "test-b"]);
    assert.equal(status.activeProfile, null);
    assert.deepEqual(status.approvedProfiles, []);
    assert.doesNotMatch(status.reason ?? "", /restart Pi|project is not trusted|reading 'map'/);
    assert.equal(env.tool("aws_bash").exposure, "model-only");
    assert.equal(env.count(), 0, "Reload must not authenticate or assume a role");
    assert.ok(!env.notices.some((text) => /restart Pi/.test(text)));
    assertExecutionGuidance((await env.emit("before_agent_start"))[0].message.content);
  });
}

test("Pi loads the extension without session-side effects", { skip: !entry }, async (t) => {
  const env = await setup(t, { mode: "print" });
  assert.equal(env.tool("assume_profile").exposure, "model-only");
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.equal(env.tool("bash"), undefined);
  assert.equal(env.count(), 0);
  assert.equal((await env.metadata()).available, false);
  assert.match((await env.metadata()).reason, /Only interactive terminal mode/);
  const reminder = (await env.emit("before_agent_start"))[0].message.content;
  assert.match(reminder, /extension-managed profile access is unavailable/);
  assertExecutionGuidance(reminder);
  await assert.rejects(env.call("assume", "test-a"), /Only interactive terminal mode/);
});

test("missing Granted notifies and leaves shell/guards untouched", { skip: !entry }, async (t) => {
  const env = await setup(t, { dependency: false });
  assert.equal(env.tool("assume_profile").exposure, "model-only");
  const status = await env.metadata();
  assert.match(status.reason, /not installed/);
  assertExecutionGuidance(status.guidance);
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.equal(env.tool("bash"), undefined);
  assert.equal(env.count(), 0);
  assert.ok(env.notices.some((text) => /not installed/.test(text)));
  assert.deepEqual(await env.emit("tool_call", { toolName: "read", input: { path: "~/.aws/credentials" } }), [undefined]);
});

test("untrusted project remains inert", { skip: !entry }, async (t) => {
  const env = await setup(t, { trusted: false });
  assert.equal(env.tool("assume_profile").exposure, "model-only");
  assert.match((await env.metadata()).reason, /project is not trusted/);
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.equal(env.tool("bash"), undefined);
  assert.equal(env.count(), 0);
});

for (const [label, options] of [["missing", { writePolicy: false }], ["empty", { profiles: [] }]]) {
  test(`${label} policy exposes diagnostics without enabling role access`, { skip: !entry }, async (t) => {
    const env = await setup(t, options);
    assert.equal(env.tool("assume_profile").exposure, "model-only");
    const status = await env.metadata();
    assert.equal(status.available, false);
    assert.match(status.reason, /no effective AWS Assume rules/);
    assert.match(status.reason, /Ordinary AWS commands may still use plain bash/);
    assert.match(status.reason, /If you need extension-managed profiles, configure/);
    assertExecutionGuidance(status.guidance);
    assert.match(status.guidance, /Pi extension tool\. It is not a shell command, function, or alias/);
    assert.match(status.guidance, /Do not probe for assume_profile with bash\/type\/which/);
    assert.match(env.tool("assume_profile").description, /Pi tool, not a shell command or alias/);
    assert.match(env.tool("assume_profile").description, /An ordinary AWS request does not by itself require an assumed profile/);
    assert.ok(!JSON.stringify(status).includes("FAKE_SECRET"));
    assert.equal(env.tool("aws_bash").exposure, "hidden");
    assert.equal(env.tool("bash"), undefined);
    assert.deepEqual(env.notices, []);
    assert.equal(env.widgets.has("assume"), false);
    assert.deepEqual(await env.emit("tool_call", { toolName: "read", input: { path: "~/.aws/credentials" } }), [undefined]);
    // Policy files are always guarded from built-in writes/edits; credential stores only with active role access.
    for (const toolName of ["write", "edit"]) {
      for (const path of [".pi/aws-assume.json", join(env.cwd, "agent/aws-assume.json")]) {
        const [blocked] = await env.emit("tool_call", { toolName, input: { path } });
        assert.equal(blocked?.block, true, `${toolName} ${path}`);
        assert.match(blocked.reason, /protected from assistant edits/);
      }
    }
    assert.deepEqual(await env.emit("tool_call", { toolName: "read", input: { path: ".pi/aws-assume.json" } }), [undefined]);
    assert.deepEqual(await env.emit("tool_call", { toolName: "write", input: { path: "~/.aws/config" } }), [undefined]);
    assert.deepEqual(await env.emit("tool_call", { toolName: "bash", input: { command: "echo {} > .pi/aws-assume.json" } }), [undefined]);
    const reminder = (await env.emit("before_agent_start"))[0].message.content;
    assert.match(reminder, /extension-managed profile access is unavailable/);
    assertExecutionGuidance(reminder);
    assert.match(reminder, /If the tool declaration is unavailable, apply these steps:\n- Report a tool-loading problem\.\n- Ask the user to check extension loading\.\n- Ask the user to run \/reload\./);
    assert.match(reminder, /aws_bash is not provided/);
    assert.deepEqual(await env.emit("tool_call", { toolName: "bash", input: { command: "aws s3 ls" } }), [undefined]);
    assert.doesNotMatch(reminder, /assume: /);
    const repeatedStart = await env.emit("before_agent_start");
    assert.equal(repeatedStart[0], undefined);
    assert.match(repeatedStart[1].systemPrompt, /read its installed README/);
    for (const action of ["list", "clear", "cancel"]) await assert.rejects(env.call(action), /no effective AWS Assume rules/);
    await assert.rejects(env.shell("echo must-not-run"), /no effective AWS Assume rules/);
    for (const input of ["", "   "]) {
      await env.ext.commands.get("assume").handler(input, env.ctx);
      assert.equal(env.notices.at(-1), "No AWS profiles are enabled for this project. Configure .pi/aws-assume.json, then run /reload.");
    }
    for (const action of ["status", "list", "clear", "some-profile"]) {
      await env.ext.commands.get("assume").handler(action, env.ctx);
      assert.match(env.notices.at(-1), /^assume: extension-managed profile access is unavailable\. This project has no effective AWS Assume rules/);
      assert.doesNotMatch(env.notices.at(-1), /Never probe|shell alias|ambient credentials|"guidance"/);
    }
    await assert.rejects(env.call("list"), /Do not probe for assume_profile/);
    await assert.rejects(env.call("assume", "test-a"), /no effective AWS Assume rules/);
    assert.equal(env.count(), 0);
  });
}

test("global rules apply only by project-selected ID", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t, { writePolicy: false, globalPolicy: { profiles: [
    { id: "readonly", pattern: "test-a" }, { id: "other", pattern: "test-b" }] } });
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.deepEqual(env.notices, []);
  writeFileSync(join(env.cwd, ".pi/aws-assume.json"), JSON.stringify({ global: ["readonly"] }));
  await env.emit("session_start", { reason: "reload" });
  assert.deepEqual((await env.metadata()).profiles, ["test-a"]);
  await assert.rejects(env.call("assume", "test-b"), /allowlist/);
  await env.call("assume", "test-a");
  assert.equal(env.prompts(), 1);
  const globalPath = join(env.cwd, "agent/aws-assume.json");
  assert.equal((await env.emit("tool_call", { toolName: "edit", input: { path: globalPath } }))[0].block, true);
  writeFileSync(join(env.cwd, ".pi/aws-assume.json"), JSON.stringify({ global: ["other"],
    profiles: [{ id: "mine", pattern: "test-c" }] }));
  await env.emit("session_start", { reason: "reload" });
  assert.deepEqual((await env.metadata()).profiles, ["test-b", "test-c"]);
  assert.deepEqual((await env.metadata()).approvedProfiles, []);
  assert.equal((await env.metadata()).activeProfile, null);
  await assert.rejects(env.call("assume", "test-a"), /allowlist/);
  await env.call("assume", "test-c");
  assert.equal(env.prompts(), 2);
  writeFileSync(globalPath, "FAKE_SECRET");
  await env.emit("session_start", { reason: "reload" });
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.ok(env.notices.some((text) => /^assume: extension-managed profile access is unavailable\. Global aws-assume\.json/.test(text)));
  assert.ok(!env.notices.join("\n").includes("FAKE_SECRET"));
});

test("project rules without global selections ignore global rules", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t, { profiles: ["test-a"], globalPolicy: { profiles: [{ id: "other", pattern: "test-b" }] } });
  assert.deepEqual((await env.metadata()).profiles, ["test-a"]);
  await assert.rejects(env.call("assume", "test-b"), /allowlist/);
  assert.equal(env.count(), 0);
});

test("rule-level auto-approval: selected global and project matches only; project rules that set it win, false vetoes", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t, {
    globalPolicy: { profiles: [
      { id: "readonly", pattern: "example/*/readonly", autoApprove: true },
      { id: "unselected", pattern: "**", autoApprove: true },
    ] },
    projectPolicy: { global: ["readonly"], profiles: [
      // Omitted autoApprove has no opinion, so this broad allow rule does not cancel the global auto-approval.
      { id: "manual", pattern: "example/**" },
      // An explicit project false overrides the selected global true for its matches.
      { id: "locked", pattern: "example/locked/readonly", autoApprove: false },
      { id: "exact", pattern: "test-a", autoApprove: true },
    ] },
    configuredProfiles: ["example/a/readonly", "example/a/admin", "example/locked/readonly", "test-a", "outside"],
  });
  env.deny();
  assert.equal(env.count(), 0);
  assert.equal((await env.metadata()).activeProfile, null);
  const loadNotice = env.notices.find((text) => text.startsWith("AWS auto-approval enabled for:"));
  assert.equal(loadNotice, "AWS auto-approval enabled for:\n• example/*/readonly (global)\n• test-a (project)");
  assert.doesNotMatch(loadNotice, /unselected|manual/);
  await env.call("assume", "example/a/readonly");
  await env.call("assume", "example/new/readonly");
  await env.call("assume", "test-a");
  assert.equal(env.prompts(), 0);
  assert.equal(env.count(), 3);
  assert.deepEqual(env.notices.filter((text) => /by an autoApprove policy rule/.test(text)).map((text) => text.split(" ")[1]),
    ["example/a/readonly", "example/new/readonly", "test-a"]);
  assert.deepEqual((await env.metadata()).autoApproveRules, [
    { pattern: "example/*/readonly", autoApprove: true, source: "global" },
    { pattern: "example/locked/readonly", autoApprove: false, source: "project" },
    { pattern: "test-a", autoApprove: true, source: "project" },
  ]);
  await assert.rejects(env.call("assume", "example/a/admin"), /declined/);
  await assert.rejects(env.call("assume", "example/org/team/readonly"), /declined/);
  await assert.rejects(env.call("assume", "example/locked/readonly"), /declined/);
  await assert.rejects(env.call("assume", "outside"), /allowlist/);
  await assert.rejects(env.call("assume", "example/*/readonly"), /allowlist/);
  assert.equal(env.count(), 3);
  assert.equal(env.prompts(), 3);
  await env.emit("session_start", { reason: "reload" });
  assert.equal((await env.metadata()).activeProfile, null);
  assert.deepEqual((await env.metadata()).approvedProfiles, []);
  assert.equal(env.count(), 3);
  await env.call("assume", "example/new/readonly");
  assert.equal(env.prompts(), 3);
  // Removing autoApprove takes effect at reload, including discarding earlier approvals.
  writeFileSync(join(env.cwd, ".pi/aws-assume.json"), JSON.stringify({ profiles: [{ id: "exact", pattern: "test-a" }] }));
  env.notices.length = 0;
  await env.emit("session_start", { reason: "reload" });
  assert.ok(!env.notices.some((text) => /autoApprove/.test(text)), "no auto-approval notice without autoApprove rules");
  await assert.rejects(env.call("assume", "test-a"), /declined/);
  assert.equal(env.count(), 4);
  assert.equal(env.prompts(), 4);
});

test("configured timeout also bounds lazy refresh and prevents the pending shell from running", {
  skip: !entry, timeout: 10000,
}, async (t) => {
  const env = await setup(t, { projectPolicy: { timeoutSeconds: 2 } });
  // Return credentials already inside the five-minute refresh window, without advancing the real clock.
  writeFileSync(join(env.cwd, "bin/granted"), `#!${process.execPath}\nconsole.log(JSON.stringify({Version:1,AccessKeyId:'FAKE_ACCESS',SecretAccessKey:'FAKE_SECRET',SessionToken:'FAKE_TOKEN',Expiration:new Date(Date.now()+60000).toISOString()}));\n`, { mode: 0o755 });
  await env.call("assume", "test-a");
  writeFileSync(join(env.cwd, "bin/granted"), `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  let ready;
  const installed = new Promise((resolve) => { ready = resolve; });
  env.ctx.ui.custom = (factory) => new Promise((resolve) => {
    const loader = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, (value) => {
      loader.dispose();
      resolve(value);
    });
    assert.match(loader.render(160).join("\n"), /Authentication timeout in 2s/);
    ready();
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const pending = assert.rejects(env.shell(`${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync("marker", "ran")'`), /timed out/);
  await installed;
  t.mock.timers.tick(2000);
  await pending;
  assert.equal(existsSync(join(env.cwd, "marker")), false);
  assert.equal((await env.metadata()).activeProfile, "test-a");
});

test("reminder is injected only when the active profile changes", { skip: !entry }, async (t) => {
  const env = await setup(t);
  const reminder = async () => (await env.emit("before_agent_start"))[0]?.message?.content;
  const initial = await reminder();
  assert.match(initial, /active \/assume profile is none/);
  assertExecutionGuidance(initial);
  assert.equal(await reminder(), undefined);
  await env.call("assume", "test-a");
  assert.match(await reminder(), /active \/assume profile is test-a/);
  assert.equal(await reminder(), undefined);
  await env.emit("session_start", { reason: "reload" });
  assert.match(await reminder(), /profile is none/);
});

test("AWS tools and prompt guidelines share the same execution rules", { skip: !entry }, async (t) => {
  const env = await setup(t);
  const reminder = (await env.emit("before_agent_start"))[0].message.content;
  for (const text of [env.tool("assume_profile").description, env.tool("aws_bash").description,
    env.tool("aws_bash").promptGuidelines.join("\n")]) {
    // These execution rules are also present in unavailable-state diagnostics.
    const executionRules = reminder.split("\n\nMissing AWS Assume setup")[0].replace(/^AWS context: active \/assume profile is none\. /, "");
    for (const rule of executionRules.split("\n\n")) assert.ok(text.includes(rule), rule);
    assert.doesNotMatch(text, /Select the profile with assume_profile before using aws_bash|when unclear, do not use them/);
  }
});

for (const args of ["use test-a", ""]) {
  test(`user selection through ${args || "the picker"} permits direct AWS shell use`, { skip: !entry }, async (t) => {
    const env = await setup(t);
    await env.emit("before_agent_start");
    await env.ext.commands.get("assume").handler(args, env.ctx);
    assert.equal(env.prompts(), 0);
    assert.equal(env.count(), 1);
    const status = await env.metadata();
    assert.equal(status.activeProfile, "test-a");
    assert.deepEqual(status.approvedProfiles, ["test-a"]);
    const reminder = (await env.emit("before_agent_start"))[0].message.content;
    assert.match(reminder, /active \/assume profile is test-a/);
    assertExecutionGuidance(reminder);
    // No assistant assume action is needed between user selection and execution.
    const command = `${JSON.stringify(process.execPath)} -e 'console.log(process.env.AWS_ACCESS_KEY_ID === "FAKE_ACCESS")'`;
    for (let i = 0; i < 2; i++) assert.equal((await env.shell(command)).content[0].text.trim(), "true");
    assert.equal(env.count(), 1, "direct execution must reuse the active credentials");
    assert.equal(env.prompts(), 0, "direct execution must not request profile approval");
    const repeatedStart = await env.emit("before_agent_start");
    assert.equal(repeatedStart[0], undefined);
    assert.match(repeatedStart[1].systemPrompt, /read its installed README/);
    await env.call("clear");
    assert.match((await env.emit("before_agent_start"))[0].message.content, /active \/assume profile is none/);
    await assert.rejects(env.shell(command), /No AWS profile is active/);
    assert.equal(env.count(), 1, "clear must not reactivate the profile");
  });
}

for (const region of ["cn-north-1", "cn-northwest-1"]) {
  test(`inline SSO ${region} reaches Granted, direct AWS shells, and command/tool status`, { skip: !entry }, async (t) => {
    const env = await setup(t, { profiles: ["example/china/readonly"], configuredProfiles: ["example/china/readonly"] });
    writeFileSync(env.configPath, `[profile example/china/readonly]\nsso_start_url=https://example.invalid/start\nsso_region=${region}\nsso_role_name=ReadOnly\n`);
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_DEFAULT_REGION = "us-east-1";
    writeFileSync(join(env.cwd, "bin/granted"), `#!${process.execPath}\nif (process.env.AWS_REGION !== '${region}' || process.env.AWS_DEFAULT_REGION !== '${region}') process.exit(8);\nrequire('node:fs').appendFileSync(${JSON.stringify(env.log)}, 'fetch\\n');\nconsole.log(JSON.stringify({Version:1,AccessKeyId:'FAKE_ACCESS',SecretAccessKey:'FAKE_SECRET',SessionToken:'FAKE_TOKEN',Expiration:new Date(Date.now()+3600000).toISOString()}));\n`, { mode: 0o755 });
    await env.ext.commands.get("assume").handler("use example/china/readonly", env.ctx);
    const status = await env.metadata();
    assert.equal(status.activeProfile, "example/china/readonly");
    assert.equal(status.profileRegion, region);
    assert.equal(status.profileRegionSource, "profile.sso_region");
    assert.equal(status.region, region);
    assert.equal(status.regionSource, "profile.sso_region");
    await env.ext.commands.get("assume").handler("status", env.ctx);
    assert.deepEqual(JSON.parse(env.notices.at(-1)), status);
    const result = await env.shell(`${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({region:process.env.AWS_REGION,defaultRegion:process.env.AWS_DEFAULT_REGION}))'`);
    assert.deepEqual(JSON.parse(result.content[0].text), { region, defaultRegion: region });
    assert.equal(env.count(), 1);
    assert.equal(env.prompts(), 0);
    assert.doesNotMatch(JSON.stringify(status), /FAKE_SECRET|FAKE_TOKEN|example.invalid/);
  });
}

test("interactive Pi integration: approval, private credentials, shell environment, and all session reset reasons", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  assert.equal(env.count(), 0);
  assert.equal((await env.metadata()).activeProfile, null);
  assert.equal(env.tool("assume_profile").exposure, "model-only");
  assert.equal(env.tool("aws_bash").exposure, "model-only");
  assert.equal(env.tool("bash"), undefined, "plain bash is never replaced");
  const command = `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({active:process.env.AWS_ACCESS_KEY_ID === "FAKE_ACCESS",inherited:!!process.env.AWS_PROFILE,secret:!!process.env.AWS_SECRET_ACCESS_KEY,region:process.env.AWS_REGION,prefix:process.env.PI_ASSUME_PREFIX_CHECK,session:process.env.PI_SESSION_ID}))'`;
  // Without an active profile, aws_bash refuses instead of falling back to ambient/default credentials.
  await assert.rejects(env.shell(command), /No AWS profile is active/);
  await assert.rejects(env.call("assume", "admin"), /allowlist/);
  assert.equal(env.prompts(), 0);
  const activation = await env.call("assume", "test-a");
  assert.ok(!JSON.stringify(activation).includes("FAKE_SECRET"));
  assert.equal(env.prompts(), 1);
  assert.equal(env.count(), 1);
  const active = await env.shell(command);
  assert.deepEqual(JSON.parse(active.content[0].text), { active: true, inherited: false, secret: true, region: "us-west-2", prefix: "ok", session: "fake-session" });
  await env.call("assume", "test-a");
  assert.equal(env.prompts(), 1);
  assert.equal(env.count(), 1);
  await env.ext.commands.get("assume").handler("use test-b", env.ctx);
  await env.call("assume", "test-b");
  assert.equal(env.prompts(), 1);
  await env.call("clear");
  assert.equal((await env.metadata()).activeProfile, null);
  await assert.rejects(env.shell(command), /No AWS profile is active/);
  for (const reason of ["reload", "new", "resume", "fork"]) {
    await env.call("assume", "test-a");
    const previousCalls = env.count();
    await env.emit("session_start", { reason });
    assert.equal(env.count(), previousCalls, `${reason} must not authenticate`);
    assert.equal((await env.metadata()).activeProfile, null);
    assert.deepEqual((await env.metadata()).approvedProfiles, []);
  }
  const blocked = await env.emit("tool_call", { toolName: "write", input: { path: ".pi/aws-assume.json" } });
  assert.equal(blocked[0].block, true);
  await env.call("assume", "test-b");
  await assert.rejects(env.shell("aws --profile admin s3 ls"), /omit --profile/);
  const region = await env.shell(`${JSON.stringify(process.execPath)} -e 'console.log(process.env.AWS_REGION)'`);
  assert.equal(region.content[0].text.trim(), "us-east-1", "no inherited or profile region falls back to us-east-1");
  assert.ok(!env.notices.join("\n").includes("FAKE_SECRET"));
});

test("path glob integration lists/picks concrete matches and forwards only approved names", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t, { profiles: ["glg/*/readonly", "glg/**/audit"], configuredProfiles: [
    "glg/a/readonly", "glg/b/readonly", "glg/org/team/readonly", "glg/org/team/audit", "other/a/readonly",
  ] });
  const names = ["glg/a/readonly", "glg/b/readonly", "glg/org/team/audit"];
  assert.deepEqual(JSON.parse((await env.call("list")).content[0].text).profiles, names);
  const completions = await env.ext.commands.get("assume").getArgumentCompletions("use glg/");
  assert.deepEqual(completions.map((item) => item.value), names.map((name) => `use ${name}`));
  let picker;
  env.ctx.ui.select = async (_title, options) => { picker = options; return options[0]; };
  await env.ext.commands.get("assume").handler("", env.ctx);
  assert.deepEqual(picker, names);
  assert.equal(env.prompts(), 0); // User selection counts only for this concrete profile.
  await env.call("assume", "glg/b/readonly");
  assert.equal(env.prompts(), 1);
  await env.call("assume", "glg/a/readonly");
  assert.equal(env.prompts(), 1);
  await assert.rejects(env.call("assume", "glg/*/readonly"), /concrete profile/);
  await assert.rejects(env.call("assume", "glg/org/team/readonly"), /allowlist/);
  assert.equal(env.count(), 3);
  assert.ok(!readFileSync(env.log, "utf8").includes("*"));
  assert.ok(!JSON.stringify(await env.metadata()).includes("FAKE_SECRET"));
  assert.ok(!env.notices.join("\n").includes("FAKE_SECRET"));
  writeFileSync(env.configPath, "[profile glg/new/readonly]\nsso_session=fake\n");
  await env.emit("session_start", { reason: "reload" });
  assert.equal(env.count(), 3); // Discovery/reload never authenticates.
  assert.deepEqual(JSON.parse((await env.call("list")).content[0].text).profiles, ["glg/new/readonly"]);
  assert.equal((await env.metadata()).activeProfile, null);
  assert.deepEqual((await env.metadata()).approvedProfiles, []);
});

test("large wildcard match lists are paginated without exposing nonmatching names", {
  skip: !entry,
}, async (t) => {
  const names = Array.from({ length: 205 }, (_, n) => `glg/team-${String(n).padStart(3, "0")}/readonly`);
  const env = await setup(t, { profiles: ["glg/*/readonly"], configuredProfiles: [...names, "other/private/admin"] });
  const first = JSON.parse((await env.call("list")).content[0].text);
  assert.deepEqual(first.profiles, names.slice(0, 100));
  assert.equal(first.totalProfiles, 205);
  assert.equal(first.nextOffset, 100);
  const last = JSON.parse((await env.call("list", undefined, 200)).content[0].text);
  assert.deepEqual(last.profiles, names.slice(200));
  assert.equal(last.nextOffset, null);
  await env.ext.commands.get("assume").handler("list 200", env.ctx);
  assert.deepEqual(JSON.parse(env.notices.at(-1)).profiles, names.slice(200));
  assert.equal((await env.metadata()).profiles.length, 100);
  assert.equal(env.count(), 0);
});

test("no matching glob profiles gives an empty picker result without auth or wildcard execution", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t, { profiles: ["glg/**"], configuredProfiles: ["other/private/admin"] });
  env.ctx.ui.select = async () => { throw new Error("An empty picker must not open"); };
  await env.ext.commands.get("assume").handler("", env.ctx);
  assert.deepEqual(JSON.parse((await env.call("list")).content[0].text).profiles, []);
  assert.equal(env.count(), 0);
  await assert.rejects(env.call("assume", "glg/**"), /concrete profile/);
  assert.equal(env.count(), 0);
});

test("declining assistant approval never invokes Granted, but user selection counts", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  env.deny();
  await assert.rejects(env.call("assume", "test-a"), /declined/);
  assert.equal(env.count(), 0);
  assert.deepEqual((await env.metadata()).approvedProfiles, []);
  await env.ext.commands.get("assume").handler("use test-a", env.ctx);
  await env.call("assume", "test-a");
  assert.equal(env.count(), 1);
  assert.equal(env.prompts(), 1);
});

test("clear between environment preparation and spawn cannot launch stale credentials", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  await env.call("assume", "test-a");
  const pending = env.shell(`${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync("marker", "ran")'`);
  queueMicrotask(() => { void env.call("clear"); });
  await assert.rejects(pending, /context changed|cancelled/);
  assert.equal(existsSync(join(env.cwd, "marker")), false);
});

test("late user selector result cannot authenticate after session replacement", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  let choose;
  let ready;
  const entered = new Promise((r) => { ready = r; });
  env.ctx.ui.select = () => { ready(); return new Promise((r) => { choose = r; }); };
  const command = env.ext.commands.get("assume").handler("", env.ctx);
  await entered;
  await env.emit("session_start", { reason: "resume" });
  choose("test-a");
  await command;
  assert.equal(env.count(), 0);
  assert.equal((await env.metadata()).activeProfile, null);
});

test("authentication loader cancels command/tool work and preserves the previous role", {
  skip: !entry, timeout: 10000,
}, async (t) => {
  const env = await setup(t);
  await env.call("assume", "test-a");
  writeFileSync(join(env.cwd, "bin/granted"), `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  for (const method of ["escape", "tool-abort", "cancel", "shutdown"]) {
    const controller = new AbortController();
    env.ctx.ui.custom = (factory) => new Promise((resolve) => {
      const loader = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, (value) => {
        loader.dispose();
        resolve(value);
      });
      setTimeout(() => {
        if (method === "escape") loader.handleInput("\u001b");
        else if (method === "tool-abort") controller.abort();
        else if (method === "cancel") void env.ext.commands.get("assume").handler("cancel", env.ctx);
        else void env.emit("session_shutdown");
      }, 50);
    });
    if (method === "escape") {
      await env.ext.commands.get("assume").handler("use test-b", env.ctx);
      assert.ok(env.notices.some((text) => /cancelled/.test(text)));
    } else {
      await assert.rejects(env.tool("assume_profile").execute("pending", { action: "assume", profile: "test-b" },
        controller.signal, undefined, env.ctx), /cancelled/);
    }
    if (method !== "shutdown") assert.equal((await env.metadata()).activeProfile, "test-a");
  }
});

for (const [label, options, timeoutSeconds] of [
  ["default", {}, 60],
  ["global", { globalPolicy: { timeoutSeconds: 120 } }, 120],
  ["project override", { globalPolicy: { timeoutSeconds: 120 }, projectPolicy: { timeoutSeconds: 3 } }, 3],
]) {
 test(`command authentication closes its loader at the ${label} timeout`, {
  skip: !entry, timeout: 10000,
 }, async (t) => {
  const env = await setup(t, options);
  writeFileSync(join(env.cwd, "bin/granted"), `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const { InteractiveMode } = await import(new URL("./modes/interactive/interactive-mode.js", pathToFileURL(resolve(entry))));
  const editor = { getText: () => "", setText() {} };
  let focused;
  let ready;
  const installed = new Promise((resolve) => { ready = resolve; });
  const countdownValues = new Set();
  let renders = 0;
  // Exercise Pi's actual custom-screen installation, restoration, and disposal, not our UI mock.
  // Inherit InteractiveMode's helper methods: Pi 1.4.0 manages custom screens through a dialog stack
  // (pushExtensionDialog/removeExtensionDialog), while older versions call editorContainer directly.
  const host = Object.assign(Object.create(InteractiveMode.prototype), {
    editor, ui: { requestRender() {
      renders++;
      if (focused && focused !== editor) {
        const lines = focused.render(160);
        const text = lines.join("\n");
        const match = /Authentication timeout in (\d+)s/.exec(text);
        if (match) {
          countdownValues.add(Number(match[1]));
          const countdownLine = lines.findIndex((line) => line.includes("Authentication timeout in"));
          assert.ok(lines.slice(0, countdownLine).some((line) => line.includes("─")), "countdown is below the top border");
          assert.ok(lines.slice(countdownLine + 1).some((line) => line.includes("─")), "countdown is above the bottom border");
        }
      }
    }, setFocus(component) { focused = component; if (component !== editor) ready(); } },
    editorContainer: { clear() {}, addChild() {} },
    disposeActiveSelector() {}, keybindings: {},
    // Dialog-stack state used by Pi 1.4.0 and newer; ignored by older versions.
    extensionDialogs: [], programStatus: { setBlocked() {} },
  });
  env.ctx.ui.custom = (factory) => InteractiveMode.prototype.showExtensionCustom.call(host, factory);
  // Advance virtual time rather than waiting for authentication deadlines.
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  const scheduled = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => { scheduled.push(args[1]); return schedule(...args); });
  const started = Date.now();
  const pending = env.ext.commands.get("assume").handler("use test-a", env.ctx);
  await installed;
  t.mock.timers.tick(1000);
  assert.ok(countdownValues.has(timeoutSeconds - 1), "countdown updates after one virtual second");
  t.mock.timers.tick(timeoutSeconds * 1000 - 1001);
  assert.notEqual(focused, editor, "authentication must remain open before the deadline");
  t.mock.timers.tick(1);
  await pending;
  const elapsed = Date.now() - started;
  assert.equal(focused, editor, "timeout must restore focus to the editor");
  assert.ok(countdownValues.has(timeoutSeconds), "countdown starts at the configured timeout");
  assert.ok(countdownValues.has(timeoutSeconds - 1), "countdown updates while waiting");
  assert.equal(scheduled.filter((ms) => ms === timeoutSeconds * 1000).length, 2,
    "screen and credential subprocess share the configured deadline");
  const finalRenders = renders;
  t.mock.timers.tick(350);
  assert.equal(renders, finalRenders, "countdown and spinner stop rendering after timeout");
  assert.equal(elapsed, timeoutSeconds * 1000);
  assert.ok(env.notices.some((text) => /timed out/.test(text)));
  assert.equal((await env.metadata()).activeProfile, null);
 });
}

test("AWS row right-aligns local-time expiry and stays within narrow terminal widths", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  const { visibleWidth } = await import(new URL("../../pi-tui/dist/index.js", pathToFileURL(resolve(entry))));
  const row = () => env.widgets.get("assume")({}, { fg: (_color, text) => text });
  assert.equal(env.widgets.has("assume"), false);
  await env.call("status");
  await env.call("clear");
  assert.equal(env.widgets.has("assume"), false);
  await assert.rejects(env.call("assume", "admin"), /allowlist/);
  env.deny();
  await assert.rejects(env.call("assume", "test-a"), /declined/);
  assert.equal(env.widgets.has("assume"), false);
  // Explicit user selection succeeds even after an assistant approval was declined.
  await env.ext.commands.get("assume").handler("use test-a", env.ctx);
  const metadata = await env.metadata();
  const { formatLocalExpiration } = await import("../src/status.ts");
  const expected = `Expires ${formatLocalExpiration(metadata.expiresAt)}`;
  const line = row().render(120)[0];
  assert.ok(line.startsWith("AWS: test-a"));
  assert.ok(line.endsWith(expected));
  assert.equal(line.length, 120);
  for (const width of [0, 1, 10, 40]) assert.ok(visibleWidth(row().render(width)[0]) <= width);
  await env.call("clear");
  assert.equal(row().render(120)[0].trim(), "AWS: none");
  for (const reason of ["reload", "new", "resume", "fork"]) {
    await env.emit("session_start", { reason });
    await env.call("status");
    assert.equal(env.widgets.has("assume"), false, `${reason} hides the row until assumption`);
    await env.ext.commands.get("assume").handler("use test-a", env.ctx);
    assert.ok(row().render(120)[0].startsWith("AWS: test-a"));
  }
  await env.emit("session_shutdown");
  assert.equal(env.widgets.has("assume"), false);
});

test("invalid policy fails closed, reports the error without content, and stays inactive", {
  skip: !entry,
}, async (t) => {
  const env = await setup(t);
  writeFileSync(join(env.cwd, ".pi/aws-assume.json"), '{"profiles":["*"],"other":"FAKE_SECRET"}');
  await env.emit("session_start", { reason: "reload" });
  await assert.rejects(env.call("assume", "test-a"), /aws-assume\.json/);
  assert.equal(env.tool("aws_bash").exposure, "hidden");
  assert.equal(env.tool("assume_profile").exposure, "model-only");
  const status = await env.metadata();
  assert.equal(status.available, false);
  assert.match(status.reason, /aws-assume\.json/);
  assert.ok(!JSON.stringify(status).includes("FAKE_SECRET"));
  assert.equal(env.count(), 0);
  assert.ok(env.notices.some((text) => /aws-assume\.json/.test(text)));
  assert.ok(!env.notices.join("\n").includes("FAKE_SECRET"));
});
