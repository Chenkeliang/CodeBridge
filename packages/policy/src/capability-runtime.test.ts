import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  CapabilityRuntime,
  CliCapabilityAdapter,
  FunctionCapabilityAdapter,
  GroupMcpCapabilityAdapter,
  McpCapabilityAdapter,
  SkillCapabilityAdapter,
  discoverSkillDocuments,
} from "./capability-runtime.js";

describe("capability runtime", () => {
  it("dispatches an explicitly registered function adapter", async () => {
    const runtime = new CapabilityRuntime([
      new FunctionCapabilityAdapter("test.function", ({ input }) => ({ output: input.value })),
    ]);
    await expect(runtime.execute("test.function", { input: { value: 42 }, context: {} })).resolves.toMatchObject({ output: 42 });
  });

  it("passes a capability call to an MCP transport", async () => {
    const calls: unknown[] = [];
    const runtime = new CapabilityRuntime([
      new McpCapabilityAdapter("mcp.lookup", "lookup", async (tool, input) => {
        calls.push([tool, input]);
        return { found: true };
      }),
    ]);
    await expect(runtime.execute("mcp.lookup", { input: { id: "x" }, context: {} })).resolves.toMatchObject({ output: { found: true } });
    expect(calls).toEqual([["lookup", { id: "x" }]]);
  });

  it.each(["valid", "error", "unexpected id", "text only", "server request", "too large", "timeout"])(
    "checks a reviewed MCP response without retrying or disclosing failed output (%s)", async reason => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "group-mcp-")));
      const command = path.join(dir, "server");
      // Use a tiny stdio peer for malformed replies. The catalog suite covers the Node server.
      const script = `#!/bin/sh
set -eu
IFS= read -r init
printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"test","version":"1"}}}'
IFS= read -r initialized
IFS= read -r request
id=\${request#*\\"id\\":\\"}
id=\${id%%\\"*}
printf 1 >>seen
case "${reason}" in
  "timeout") sleep 8 & echo $! >helper; wait; exit ;;
  "unexpected id") id=wrong ;;
  "server request") printf '{"jsonrpc":"2.0","id":"%s","method":"roots/list"}\\n' "$id"; exit ;;
  "too large") printf '%066000d' 0; exit ;;
esac
case "${reason}" in
  "error") result='{"isError":true,"structuredContent":{"value":"private"}}' ;;
  "text only") result='{"content":[{"type":"text","text":"private"}]}' ;;
  *) result='{"structuredContent":{"value":"private"}}' ;;
esac
printf '{"jsonrpc":"2.0","id":"%s","result":%s}\\n' "$id" "$result"
`;
      try {
        fs.writeFileSync(command, script, { mode: 0o700 });
        const adapter = new GroupMcpCapabilityAdapter("lookup", {
          command, tool: "lookup", groupSha256: createHash("sha256").update(script).digest("hex"),
          timeoutMs: reason === "timeout" ? 1000 : 3000,
        });
        const call = () => adapter.execute({ input: { envelope: { phase: "inspect" }, input: {} }, context: {} });
        // Advance the deadline only after the real child has accepted its one call.
        // In a busy parallel suite, process startup alone can exceed the fake response delay.
        if (reason === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const checked = reason === "valid"
          ? expect(call()).resolves.toEqual({ output: { value: "private" } })
          : expect(call()).rejects.toThrow(/^Group MCP call failed$/);
        if (reason === "timeout") {
          const deadline = Date.now() + 3500;
          const started = path.join(dir, process.platform === "win32" ? "seen" : "helper");
          while (!fs.existsSync(started) && Date.now() < deadline) await wait(10);
          vi.advanceTimersByTime(1000);
        }
        await checked;
        if (reason === "timeout" && process.platform !== "win32") {
          const pid = Number(fs.readFileSync(path.join(dir, "helper"), "utf8"));
          const exited = () => {
            try { process.kill(pid, 0); return false; }
            catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
          };
          for (let n = 0; n < 100 && !exited(); n++) await wait(10);
          expect(exited()).toBe(true);
        }
        fs.appendFileSync(command, "\n// modified");
        await expect(call()).rejects.toThrow("not approved");
        expect(fs.readFileSync(path.join(dir, "seen"), "utf8")).toBe("1");
      } finally {
        if (reason === "timeout") vi.useRealTimers();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("discovers standard SKILL.md and exposes it as agent context", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-skills-"));
    const skillDir = path.join(root, "investigate");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Investigate\nRead only.");
    const documents = discoverSkillDocuments([root]);
    expect(documents).toHaveLength(1);
    const runtime = new CapabilityRuntime([new SkillCapabilityAdapter("skill.investigate", documents[0]!) ]);
    await expect(runtime.execute("skill.investigate", { input: {}, context: {} })).resolves.toMatchObject({
      forwardToAgent: true,
      output: { instructions: "# Investigate\nRead only." },
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("executes a CLI with JSON on stdin without a shell", async () => {
    const runtime = new CapabilityRuntime([
      new CliCapabilityAdapter("cli.node", {
        command: process.execPath,
        args: ["-e", "process.stdin.on('data', d => process.stdout.write(d))"],
      }),
    ]);
    await expect(runtime.execute("cli.node", { input: { ok: true }, context: {} })).resolves.toMatchObject({ output: { ok: true } });
  });

  it("passes dry_run to adapters and surfaces dry_run_report", async () => {
    let sawDryRun: boolean | undefined;
    const adapter = new FunctionCapabilityAdapter("a", async (inv) => {
      sawDryRun = inv.context.dry_run;
      if (inv.context.dry_run) {
        return {
          dry_run_report: { would_do: "write X", checks: [{ name: "idempotency", passed: true }] },
        };
      }
      return { output: { done: true } };
    });
    const runtime = new CapabilityRuntime([adapter]);
    const result = await runtime.execute("a", { input: {}, context: { dry_run: true } });
    expect(sawDryRun).toBe(true);
    expect(result.dry_run_report?.would_do).toBe("write X");
  });
});
