import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCliDriver } from "../../../src/agents/driver/claude-cli.js";
import type { ExternalAgentEvent } from "../../../src/agents/events.js";
import { CLAUDE_PROVIDER } from "../../../src/agents/provider/schema.js";

for (const finished of [false, true]) {
  for (const ambient of [false, true]) {
    test(`scripted Claude reports background work ${finished ? "finished" : "alive"} at turn end (ambient: ${ambient})`, async () => {
      const root = mkdtempSync(join(tmpdir(), "bridge-claude-background-"));
      const binary = join(root, "claude");
      writeFileSync(
        binary,
        `#!/usr/bin/env node
if (process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS !== "1") throw Error("background tasks not disabled by default");
const messages = [
  {type:"system",subtype:"init",model:"claude-test"},
  ...(${ambient} ? [{type:"system",subtype:"background_tasks_changed",tasks:[{task_id:"work",task_type:"local_monitor",ambient:true}]}] : [{type:"system",subtype:"task_started",task_id:"work",task_type:"local_bash",description:"background command"}]),
  ...(${finished} ? [${ambient} ? {type:"system",subtype:"background_tasks_changed",tasks:[]} : {type:"system",subtype:"task_notification",task_id:"work",status:"completed"}] : []),
  {type:"result",subtype:"success",result:"done"}
];
for (const message of messages) console.log(JSON.stringify(message));
`,
      );
      chmodSync(binary, 0o700);
      try {
        const events: ExternalAgentEvent[] = [];
        const driver = new ClaudeCliDriver({
          command: binary,
          includeAmbientBackgroundTasks: ambient,
          env: { HOME: root, PATH: process.env.PATH },
        });
        for await (const event of driver.run({
          provider: CLAUDE_PROVIDER,
          context: {} as never,
          instruction: "test",
          workingDirectory: root,
        }))
          events.push(event);
        expect(events.at(-1)).toMatchObject({
          type: "completed",
          exitCode: finished ? 0 : 1,
        });
        expect(
          events.some(
            (event) =>
              event.type === "error" &&
              event.code === "EXTERNAL_AGENT_BACKGROUND_TASK_PENDING",
          ),
        ).toBe(!finished);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
