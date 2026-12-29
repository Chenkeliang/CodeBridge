import { isLocalManagementRequest } from "./local-management.js";
import fs from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";

export interface WebFrontendOptions {
  staticDirectory: string;
  managed?: { root: string; runtimeId: string };
  token?: string;
}

const hashedAsset = /^assets\/[\w.-]+-[\w-]{8,}\.[a-zA-Z0-9]+$/;
const releaseId = /^[A-Za-z0-9_-]{1,100}$/;

// One atomic pointer per Bridge release. Rolling back the Bridge also selects its former UI.
async function activeWeb(options: WebFrontendOptions) {
  const { managed } = options;
  if (!managed) return { directory: options.staticDirectory };
  if (!releaseId.test(managed.runtimeId)) throw new Error("Invalid runtime");
  const web = path.join(managed.root, "web");
  const marker = path.join(web, managed.runtimeId + ".json");
  let id = managed.runtimeId;
  try {
    const stat = await fs.lstat(marker);
    if (!stat.isFile() || await fs.realpath(marker) !== marker) throw new Error("Invalid Web selection");
    const data = JSON.parse(await fs.readFile(marker, "utf8"));
    if (data.runtimeId !== managed.runtimeId || typeof data.id !== "string" || !releaseId.test(data.id))
      throw new Error("Invalid Web release");
    id = data.id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const directory = id === managed.runtimeId ? options.staticDirectory :
    path.join(managed.root, "releases", id, "app/apps/web/dist");
  return { directory, web, id };
}

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=UTF-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=UTF-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=UTF-8",
  ".json": "application/json; charset=UTF-8",
  ".map": "application/json; charset=UTF-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Serves the optional Vite build without adding a second backend contract. */
export function createWebFrontendApp(options: WebFrontendOptions): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (!isLocalManagementRequest(c.req.raw)) return c.json({ error: "local_management_only", message: "管理入口只接受本机同源访问" }, 403);
    await next();
  });

  app.get("/config.json", (c) => {
    return c.json({ token: options.token ?? "" }, 200, {
      "cache-control": "no-store",
    });
  });

  app.get("*", async (c) => {
    const requestedPath = decodeURIComponent(new URL(c.req.url).pathname);
    const pathname = requestedPath === "/workbench"
      ? "/"
      : requestedPath.startsWith("/workbench/")
        ? requestedPath.slice("/workbench".length)
        : requestedPath;
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (relative === "config.json" || relative.includes("..")) {
      return c.notFound();
    }

    let active;
    try { active = await activeWeb(options); }
    catch { return c.text("Web release unavailable", 503); }
    const direct = await readFile(active.directory, relative, !!options.managed);
    if (direct) return directResponse(direct, relative, active.id, options.managed?.runtimeId);
    if (active.web && hashedAsset.test(relative)) {
      const retained = await readFile(active.web, relative, true);
      if (retained) return directResponse(retained, relative, active.id, options.managed?.runtimeId);
    }

    // Client-side routes are rendered by the same React entry point.
    if (!path.extname(relative)) {
      const fallback = await readFile(active.directory, "index.html", !!options.managed);
      if (fallback) return directResponse(fallback, "index.html", active.id, options.managed?.runtimeId);
    }
    return c.notFound();
  });

  return app;
}

async function readFile(root: string, relative: string, managed: boolean): Promise<Buffer | undefined> {
  const target = path.resolve(root, relative);
  const rootPath = path.resolve(root);
  if (target !== rootPath && !target.startsWith(`${rootPath}${path.sep}`)) return undefined;
  try {
    if (managed && await fs.realpath(target) !== target) return undefined;
    const stat = await fs.stat(target);
    if (!stat.isFile()) return undefined;
    return await fs.readFile(target);
  } catch {
    return undefined;
  }
}

function directResponse(content: Buffer, relative: string, id?: string, runtimeId?: string): Response {
  const extension = path.extname(relative).toLowerCase();
  return new Response(content, {
    headers: {
      "cache-control": hashedAsset.test(relative) ? "public, max-age=31536000, immutable" : "no-cache",
      ...(id && runtimeId ? { "x-codebridge-web": id, "x-codebridge-runtime": runtimeId } : {}),
      "content-type": MIME_TYPES[extension] ?? "application/octet-stream",
    },
  });
}
