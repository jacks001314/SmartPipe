#!/usr/bin/env node
// 真实环境前端截图：Edge headless + CDP，无需 Playwright。
//
//   node scripts/ui-shot.mjs --base http://192.168.197.109:8092 --token <admin-token> \
//     "#stories=stories.png" "#stories/story_6123ccef=detail.png" "#audit=audit.png"
//
// 参数：
//   --base   控制台地址，默认 http://192.168.197.109:8092
//   --token  管理员令牌，默认读环境变量 SMARTPIPE_TOKEN
//   --out    输出目录，默认 .dev/ui-shots
//   --wait   每页等待毫秒数，默认 6000
//   位置参数 hash=文件名，hash 可省略开头的 #
//
// 令牌会先写进 localStorage（键 smartpipe.adminToken）再整页刷新，所以截图里是登录后状态。
// 页面导航用 ?t=<时间戳>#hash 强制整页加载，避免只改 hash 不触发应用启动。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/microsoft-edge",
  "/usr/bin/google-chrome",
];

function parseArgs(argv) {
  const opts = {
    base: "http://192.168.197.109:8092",
    token: process.env.SMARTPIPE_TOKEN || "",
    out: ".dev/ui-shots",
    wait: 6000,
    shots: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") opts.base = argv[++i];
    else if (arg === "--token") opts.token = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--wait") opts.wait = Number(argv[++i]);
    else if (arg.includes("=")) {
      const index = arg.indexOf("=");
      opts.shots.push({
        hash: arg.slice(0, index).startsWith("#") ? arg.slice(0, index) : "#" + arg.slice(0, index),
        file: arg.slice(index + 1),
      });
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.shots.length) {
    console.error("用法：node scripts/ui-shot.mjs --token <token> \"#stories=stories.png\" ...");
    process.exit(2);
  }
  const executable = EDGE_CANDIDATES.find((item) => fs.existsSync(item));
  if (!executable) throw new Error("找不到 Edge/Chrome 可执行文件");

  const port = 9200 + Math.floor(Math.random() * 300);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "ui-shot-"));
  const browser = spawn(executable, [
    "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--window-size=1600,1000", "about:blank",
  ], { stdio: "ignore" });

  try {
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch {}
      if (!target) await sleep(250);
    }
    if (!target) throw new Error("CDP 未就绪");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    const send = (method, params = {}) => new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: opts.base + "/" });
    await sleep(1500);
    if (opts.token) {
      await send("Runtime.evaluate", { expression: `localStorage.setItem("smartpipe.adminToken", ${JSON.stringify(opts.token)})` });
    }

    fs.mkdirSync(opts.out, { recursive: true });
    for (const shot of opts.shots) {
      const url = `${opts.base}/?t=${Date.now()}${shot.hash}`;
      await send("Page.navigate", { url });
      await sleep(opts.wait);
      const result = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      const file = path.resolve(opts.out, shot.file);
      fs.writeFileSync(file, Buffer.from(result.result.data, "base64"));
      console.log("saved", file);
    }
    ws.close();
  } finally {
    browser.kill();
    await Promise.race([new Promise((resolve) => browser.once("exit", resolve)), sleep(3000)]);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Edge 仍占用临时目录时忽略 */ }
  }
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
