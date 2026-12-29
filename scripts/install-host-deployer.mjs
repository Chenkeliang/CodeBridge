#!/usr/bin/env node
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import os from "node:os";
import { randomBytes, createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DeployerPortSchema, ConfigStore, isSecretRef, resolveSecretRef, keychainServiceFor, storeKeychainSecret } from "../packages/core/dist/index.js";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing ${name}`);
  return args[index + 1];
};
const sourceRepo = fs.realpathSync(option("--source", path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")));
const dataDir = fs.realpathSync(option("--data-dir", path.join(os.homedir(), ".codebridge")));
const rootDir = path.join(dataDir, "deployer");
const configPath = path.join(rootDir, "config.json");
const previous = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
// The per-host verification program stays on the host across upgrades. It
// must be checked before even reading credentials or stopping the old daemon.
const hasCodexUpgrade = previous.codexUpgradeProbeHash !== undefined;
function verifyCodexInstallation() {
  if (!hasCodexUpgrade) return;
  const probe = path.join(rootDir, "probe-codex-upgrade.mjs");
  const meta = fs.lstatSync(probe, { throwIfNoEntry: false });
  if (!meta?.isFile() || meta.uid !== process.getuid() || meta.nlink !== 1 || (meta.mode & 0o022) ||
      createHash("sha256").update(fs.readFileSync(probe)).digest("hex") !== previous.codexUpgradeProbeHash) {
    throw new Error("Check the existing pinned Codex upgrade probe before replacing the controller");
  }
  if (typeof previous.misePath !== "string" || !path.isAbsolute(previous.misePath) ||
      !fs.statSync(previous.misePath, {throwIfNoEntry:false})?.isFile()) {
    throw new Error("The configured Codex upgrade manager is unavailable");
  }
  fs.accessSync(previous.misePath, fs.constants.X_OK);
}
verifyCodexInstallation();
const previousPort = DeployerPortSchema.parse(previous.port);
const port = DeployerPortSchema.parse(Number(option("--port", previousPort)));
const ownerOpenId = option("--owner", previous.ownerOpenId ?? undefined);
if (ownerOpenId !== undefined && !/^ou_[a-zA-Z0-9]+$/.test(ownerOpenId)) throw new Error("Supply a verified Feishu owner open_id with --owner");
if (process.platform !== "darwin") throw new Error("The deployer must be installed on the macOS host");
const localSocket = path.join(rootDir, "local.sock");
if (Buffer.byteLength(localSocket) >= 104) throw new Error("Data directory path is too long for the macOS release socket");
const existingSocket = fs.lstatSync(localSocket, { throwIfNoEntry: false });
if (existingSocket && (!existingSocket.isSocket() || existingSocket.uid !== process.getuid())) {
  throw new Error("An unexpected file occupies the local release socket path");
}
const nodePath = fs.realpathSync(option("--node", process.execPath));
const pythonPath = option("--python", execFileSync("/usr/bin/which", ["python3"], {encoding: "utf8"}).trim());
const gitPath = option("--git", execFileSync("/usr/bin/which", ["git"], {encoding: "utf8"}).trim());
execFileSync(gitPath, ["--version"], {stdio: "pipe"});
const pnpmPath = option("--pnpm", execFileSync("/usr/bin/which", ["pnpm"], {encoding: "utf8"}).trim());
for (const executable of [nodePath, pythonPath, pnpmPath, gitPath]) fs.accessSync(executable, fs.constants.X_OK);
execFileSync(pythonPath, ["-c", "import sys; assert sys.version_info >= (3, 9)"]);
const bridgePlist = path.join(os.homedir(), "Library/LaunchAgents/com.codebridge.bridge.plist");
const runnerPlist = path.join(os.homedir(), "Library/LaunchAgents/com.codebridge.runner.plist");
for (const file of [bridgePlist, runnerPlist]) fs.accessSync(file, fs.constants.R_OK);
const store = new ConfigStore({dataDir});
const config = store.get();
// Preview never writes credentials. Install verifies every planned value before stopping the controller.
const pendingSecrets = new Map();
const secretRef = (field, value, previousRef) => {
  if (typeof previousRef === "string" && previousRef.startsWith("keychain:")) return previousRef;
  const service = keychainServiceFor(field.split("."), dataDir);
  pendingSecrets.set(service, value);
  return `keychain:${service}`;
};
const controllerToken = previous.token ? (isSecretRef(previous.token) ? resolveSecretRef(previous.token) : previous.token) : randomBytes(32).toString("hex");
const deployerSecret = (name, resolved) => secretRef(`deployer.${name}`, resolved, store.diskSecret(name));
const installedScript = path.join(rootDir, "host-deployer.py");
const controllerSource = path.join(sourceRepo, "scripts/host-deployer.py");
fs.accessSync(controllerSource, fs.constants.R_OK);
const settings = {
  ...previous, rootDir, dataDir, sourceRepo, ownerOpenId, port, nodePath, pythonPath, pnpmPath, gitPath,
  localEnabled: true,
  token: secretRef("deployer.token", controllerToken, previous.token),
  installedControllerHash: createHash("sha256").update(fs.readFileSync(controllerSource)).digest("hex"),
  installerHash: createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex"),
  bridgePlist, runnerPlist, bridgeLabel: "com.codebridge.bridge", runnerLabel: "com.codebridge.runner",
  apiPort: config.bridge?.apiPort ?? 19790,
  runnerToken: deployerSecret("runner.token", config.runner.token), runnerUrl: config.runner.url,
  feishu: ownerOpenId ? {appId: config.feishu.appId, appSecret: deployerSecret("feishu.appSecret", config.feishu.appSecret), domain: config.feishu.domain} : undefined,
  // Keep the reviewed host startup budget when upgrading the independent controller.
  readinessTimeoutSec: Number.isSafeInteger(previous.readinessTimeoutSec) && previous.readinessTimeoutSec >= 90
    ? previous.readinessTimeoutSec : 90,
  drainTimeoutSec: 300, stabilitySec: 10, ackGraceSec: 3,
};
if (!args.includes("--install")) {
  console.log(JSON.stringify({mode: "preview", port, sourceRepo, dataDir, rootDir, ownerOpenId, localSocket, nodePath, pythonPath, pnpmPath, gitPath,
    preservesCodexUpgrade: hasCodexUpgrade, readinessTimeoutSec: settings.readinessTimeoutSec,
    message: "Use --install to install the independent host service; no files changed."}, null, 2));
  process.exit(0);
}
const label = "com.codebridge.deployer";
const domain = `gui/${process.getuid()}`;
const exists = () => spawnSync("/bin/launchctl", ["print", `${domain}/${label}`], {stdio: "ignore"}).status === 0;
const wasRunning = exists();
const plistPath = path.join(os.homedir(), `Library/LaunchAgents/${label}.plist`);
if (wasRunning) {
  // Updating the rescue controller is deliberately separate from ordinary releases.
  const response = await fetch(`http://127.0.0.1:${previousPort}/health`, {
    headers: {authorization: `Bearer ${controllerToken}`}, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("Existing deployer is unhealthy; inspect it before replacing the rescue controller");
  const health = await response.json();
  if (health.active) throw new Error("A deployment is active; do not replace its controller");
}
if (!wasRunning || port !== previousPort) {
  // Check the new listener before stopping a healthy controller.
  await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close(error => error ? reject(error) : resolve()));
  });
}
for (const [service, value] of pendingSecrets) {
  storeKeychainSecret(service, value);
  if (resolveSecretRef(`keychain:${service}`) !== value) throw new Error("Deployer keychain verification failed; installed config unchanged");
}
async function stopController() {
  execFileSync("/bin/launchctl", ["bootout", `${domain}/${label}`]);
  const deadline = Date.now() + 15000;
  while (exists()) {
    if (Date.now() >= deadline) throw new Error("Deployer bootout did not complete");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
async function waitForController(port, requireLocalSocket, requireCodexUpgrade = false) {
  for (let i = 0; i < 30; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: {authorization: `Bearer ${controllerToken}`}, redirect: "error", signal: AbortSignal.timeout(1000),
      });
      const health = response.ok && await response.json();
      if (health.ok && (!requireCodexUpgrade || health.codexUpgrade === true)
          && (!requireLocalSocket || fs.lstatSync(localSocket, { throwIfNoEntry: false })?.isSocket())) return;
    } catch { /* The listener may still be starting. */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Deployer did not become healthy; inspect ${rootDir}/service.err.log`);
}
const restore = [installedScript, `${installedScript}.previous`, configPath, plistPath].map(file =>
  fs.existsSync(file) ? {file, data: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777} : {file});
verifyCodexInstallation();
if (wasRunning) await stopController();
try {
  fs.mkdirSync(rootDir, {recursive: true, mode: 0o700});
  fs.chmodSync(rootDir, 0o700);
  if (fs.existsSync(installedScript)) fs.copyFileSync(installedScript, `${installedScript}.previous`);
  fs.copyFileSync(controllerSource, installedScript);
  fs.chmodSync(installedScript, 0o700);
  fs.writeFileSync(`${configPath}.tmp`, JSON.stringify(settings, null, 2), {mode: 0o600});
  fs.renameSync(`${configPath}.tmp`, configPath);
  fs.chmodSync(configPath, 0o600);
  const escape = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const hostPath = [...new Set([path.dirname(nodePath), path.dirname(pnpmPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(pythonPath)}</string><string>${escape(installedScript)}</string><string>--config</string><string>${escape(configPath)}</string></array>
<key>WorkingDirectory</key><string>${escape(rootDir)}</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>${escape(os.homedir())}</string><key>PATH</key><string>${escape(hostPath)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${escape(path.join(rootDir, "service.log"))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(rootDir, "service.err.log"))}</string>
</dict></plist>`;
  fs.writeFileSync(plistPath, plist, {mode: 0o600});
  execFileSync("/usr/bin/plutil", ["-lint", plistPath], {stdio: "pipe"});
  execFileSync("/bin/launchctl", ["bootstrap", domain, plistPath]);
  await waitForController(settings.port, settings.localEnabled, hasCodexUpgrade);
} catch (failure) {
  if (exists()) await stopController();
  for (const {file, data, mode} of restore) {
    if (data === undefined) {
      fs.rmSync(file, {force: true});
      continue;
    }
    fs.writeFileSync(`${file}.tmp`, data, {mode});
    fs.chmodSync(`${file}.tmp`, mode);
    fs.renameSync(`${file}.tmp`, file);
  }
  if (wasRunning) {
    execFileSync("/bin/launchctl", ["bootstrap", domain, plistPath]);
    await waitForController(previousPort, previous.localEnabled);
  }
  throw failure;
}
console.log(JSON.stringify({installed: true, healthy: true, sourceRepo, rootDir, label, message: "Host deployer ready; Bridge/Runner not restarted."}));
