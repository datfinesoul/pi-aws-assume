import assert from "node:assert/strict";
import { test } from "node:test";
import { registerConfigurationGuidance } from "../src/configuration-guidance.ts";

test("configuration guidance preserves other prompt sections and stays stable across turns", () => {
  const handlers = [];
  registerConfigurationGuidance({ on: (name, handler) => {
    assert.equal(name, "before_agent_start");
    handlers.push(handler);
  } }, "file:///tmp/package%20space/extensions/example/index.ts");
  const event = { systemPromptOptions: { sections: { existing: "keep" } } };
  handlers[0](event);
  const first = structuredClone(event);
  handlers[0](event);
  assert.deepEqual(event, first);
  assert.equal(event.systemPromptOptions.sections.existing, "keep");
  const text = Object.values(event.systemPromptOptions.sections).join("\n");
  assert.match(text, /\/tmp\/package space\/README\.md/);
  assert.match(text, /preserve unrelated settings/);
  assert.match(text, /grants no permission/);
  assert.match(text, /instead of inventing settings/);
  assert.equal(Object.keys(event.systemPromptOptions.sections).length, 2);
  const legacy = handlers[0]({ systemPrompt: "existing prompt" });
  assert.ok(legacy.systemPrompt.startsWith("existing prompt\n\n"));
});

test("synthetic entries do not invent an installed documentation path", () => {
  registerConfigurationGuidance({ on() { assert.fail("must not register"); } }, "data:text/javascript,export default 1");
});
