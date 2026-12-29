import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebFrontendApp } from "./web-frontend.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("React Web frontend hosting", () => {
  it("serves the built application and its assets under /workbench", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-web-"));
    directories.push(directory);
    fs.mkdirSync(path.join(directory, "assets"));
    fs.writeFileSync(path.join(directory, "index.html"), '<div id="root"></div><script src="./assets/app.js"></script>');
    fs.writeFileSync(path.join(directory, "assets", "app.js"), "window.__codebridge = true;");

    const app = createWebFrontendApp({ staticDirectory: directory, token: "web-token" });
    const index = await app.request("/");
    const asset = await app.request("/assets/app.js");
    const config = await app.request("/config.json");

    expect(index.status).toBe(200);
    expect(await index.text()).toContain('<div id="root"></div>');
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("window.__codebridge = true");
    expect(await config.json()).toEqual({ token: "web-token" });
  });

  it("returns 404 when the optional Web build is unavailable", async () => {
    const app = createWebFrontendApp({ staticDirectory: "/missing/codebridge-web" });
    expect((await app.request("/")).status).toBe(404);
  });

  it("accepts the mount prefix when the app is exercised outside Hono route composition", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-web-prefix-"));
    directories.push(directory);
    fs.mkdirSync(path.join(directory, "assets"));
    fs.writeFileSync(path.join(directory, "index.html"), "<div>shell</div>");
    fs.writeFileSync(path.join(directory, "assets", "app.js"), "asset");

    const app = createWebFrontendApp({ staticDirectory: directory });
    const response = await app.request("/workbench/assets/app.js");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("asset");
  });
});

it("does not expose the local bootstrap token to an untrusted Host or cross-site origin", async () => {
  const app = createWebFrontendApp({ staticDirectory: "/fixture/web", token: "fixture-private-bootstrap" });
  for (const [url, headers] of [
    ["http://attacker.example/config.json", {}],
    ["http://localhost/config.json", { host: "attacker.example" }],
    ["http://localhost/config.json", { origin: "https://attacker.example" }],
    ["http://localhost/config.json", { "sec-fetch-site": "cross-site" }],
  ] as Array<[string, Record<string, string>]>) {
    const response = await app.request(url, { headers });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("fixture-private-bootstrap");
  }
  expect((await app.request("http://127.0.0.1:19790/config.json", { headers: { origin: "http://127.0.0.1:19790" } })).status).toBe(200);
});

it("switches one managed entry without restarting and keeps both generations of lazy chunks", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-switch-")));
  directories.push(root);
  const version = (id: string) => path.join(root, "releases", id, "app/apps/web/dist");
  const web = path.join(root, "web");
  const marker = path.join(web, "runtime.json");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  for (const id of ["runtime", "candidate"]) {
    fs.mkdirSync(version(id), { recursive: true });
    fs.writeFileSync(path.join(version(id), "index.html"), id);
    fs.writeFileSync(path.join(web, "assets", id + "-abcd1234.js"), id);
  }
  const app = createWebFrontendApp({ staticDirectory: version("runtime"), managed: { root, runtimeId: "runtime" } });
  const select = (id: string) => {
    fs.writeFileSync(marker + ".next", JSON.stringify({ id, runtimeId: "runtime" }));
    fs.renameSync(marker + ".next", marker);
  };
  const before = await app.request("/");
  expect(before.headers.get("x-codebridge-web")).toBe("runtime");
  for (const id of ["candidate", "runtime"]) {
    select(id);
    const next = await app.request("/agents");
    expect(await next.text()).toBe(id);
    expect(next.headers.get("x-codebridge-web")).toBe(id);
    expect(next.headers.get("x-codebridge-runtime")).toBe("runtime");
    expect(next.headers.get("cache-control")).toBe("no-cache");
    for (const rev of ["candidate", "runtime"]) {
      const res = await app.request("/assets/" + rev + "-abcd1234.js");
      expect(await res.text()).toBe(rev);
      expect(res.headers.get("cache-control")).toContain("immutable");
    }
  }
  fs.symlinkSync(marker, path.join(version("runtime"), "hidden.js"));
  expect((await app.request("/hidden.js")).status).toBe(404);
  fs.writeFileSync(path.join(web, "assets", "unversioned.js"), "old");
  expect((await app.request("/assets/unversioned.js")).status).toBe(404);
  select("../../other");
  expect((await app.request("/")).status).toBe(503);
  const configured = createWebFrontendApp({ staticDirectory: version("runtime") });
  expect(await (await configured.request("/")).text()).toBe("runtime");
});
