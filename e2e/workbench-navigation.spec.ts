import { expect, test } from "@playwright/test";

const now = "2026-01-15T08:00:00.000Z";
const session = {
  session_id: "example_session",
  agent_id: "codex",
  title: "示例会话",
  status: "idle",
  created_at: now,
  updated_at: now,
  cwd: "/workspace",
  additional_directories: [],
  config_overrides: {},
};
const pending = ["查看示例文件", "预览示例文档", "核对项目摘要"].map((title, index) => ({
  title,
  summary: "示例说明",
  kind: "runtime_approval",
  id: "item_" + index,
  updatedAt: now,
  runId: "run_" + index,
  approvalId: "step_" + index,
  sessionId: session.session_id,
  agentId: session.agent_id,
}));

function approval(index: number) {
  return {
    timeline_index: index,
    turn_id: "turn_" + index,
    run_id: "run_" + index,
    status: "running",
    blocks: [
      {
        block_index: 0,
        block_id: "block_" + index,
        kind: "approval",
        status: "waiting",
        segments: [],
        metadata: { approval_id: pending[index]!.approvalId, step_id: pending[index]!.title },
        next_segment_cursor: null,
      },
    ],
  };
}

test.beforeEach(async ({ page }) => {
  await page.route("**/workbench/config.json", (r) => r.fulfill({ json: { token: "fixture" } }));
  await page.route("**/v1/**", async (r) => {
    const path = new URL(r.request().url()).pathname;
    const json = (value: unknown) => r.fulfill({ json: value });
    if (path === "/v1/agents")
      return json({
        agents: [
          {
            agent_id: "codex",
            display_name: "Codex",
            status: "healthy",
            capabilities: [],
            models: [],
            session_features: [],
          },
        ],
        default_agent_id: "codex",
        effective_default_agent_id: "codex",
      });
    if (path === "/v1/sessions") return json({ sessions: [session] });
    if (path === "/v1/sessions/import") return json({ sessions: [], provider_errors: [] });
    if (path === "/v1/management/connections") return json({ channels: [] });
    if (path === "/v1/management/pending")
      return json({ items: pending, total: 3, nextOffset: null, issues: [], checkedAt: now });
    if (path === "/v1/sessions/example_session")
      return json({
        session,
        commands: [],
        events: [],
        options: [],
        runs: [],
        runtime: {
          active_run: null,
          queue_state: "ready",
          queue: { turns: [], total: 0, next_cursor: null },
          version: 1,
          last_event_sequence: 0,
        },
        timeline: { turns: [approval(1)], previous_cursor: 1, truncated_block_ids: [] },
      });
    if (path.endsWith("/timeline"))
      return json({ turns: [approval(2)], previous_cursor: null, truncated_block_ids: [] });
    if (path.endsWith("/config-options")) return json({ options: [] });
    if (path.endsWith("/commands")) return json({ commands: [] });
    if (path.endsWith("/events")) return r.fulfill({ contentType: "text/event-stream", body: ": wait\n\n" });
    if (path.endsWith("/approvals")) return json({ approvals: [] });
    if (path === "/v1/management")
      return json({
        revision: "demo",
        channels: [],
        alerts: [],
        publishers: [],
        local: { tasks: [], issues: [], supported: true },
      });
    return r.fulfill({ status: 404, json: { error: "unsupported_fixture" } });
  });
});

test("targets the original approval across history pages and returns without acting", async ({ page }) => {
  const actions: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && !request.url().endsWith("/sessions/import")) actions.push(request.url());
  });
  await page.goto("/workbench/");
  await page.getByRole("button", { name: /核对项目摘要/ }).click();
  const drawer = page.getByRole("dialog", { name: "核对项目摘要" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("允许本次操作")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "搜索工作台" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "进入会话审批" }).click();
  const original = page.locator('[data-runtime-approval][data-run="run_2"][data-approval="step_2"]');
  await expect(original).toBeFocused();
  await expect(original).toHaveClass(/cb-focus-step/);
  await expect(original).toBeInViewport();
  await expect(page.locator("[data-runtime-approval]")).toHaveCount(2);
  const room = await page
    .locator('[aria-label="Session conversation"]')
    .evaluate((el) => el.scrollHeight - el.clientHeight);
  if (room === 0) await expect(page.getByRole("button", { name: "回到底部" })).toHaveCount(0);
  await page.getByRole("button", { name: "返回待处理" }).click();
  await expect(page.getByRole("button", { name: /核对项目摘要/ })).toBeFocused();
  expect(actions).toEqual([]);
});

test("mobile prioritizes pending work and keeps management destinations available", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/workbench/");
  await expect(page.getByRole("button", { name: /查看示例文件/ })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "播放动效" })).toBeVisible();
  await expect(page.locator(".cb-work button:visible")).toHaveCount(5);
  await page.getByRole("button", { name: "更多", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "更多功能" });
  for (const name of ["配置中心", "Agent 与模型", "Skills", "消息渠道"])
    await expect(sheet.getByRole("button", { name })).toBeVisible();
  await sheet.getByRole("button", { name: "消息渠道" }).click();
  await expect(page.getByRole("heading", { name: "消息渠道" })).toBeVisible();
});

test("common searches land on the requested tab, even after manual tab changes", async ({ page }) => {
  await page.goto("/workbench/");
  for (const [query, tab] of [
    ["群告警", "告警"],
    ["本机计划", "本地计划"],
    ["本地计划", "本地计划"],
    ["推送器", "推送"],
    ["告警群", "告警"],
  ] as const) {
    await page.getByRole("button", { name: "搜索功能和会话", exact: true }).click();
    await page.getByLabel("命令面板").fill(query);
    await page.getByLabel("命令面板").press("Enter");
    const nav = page.getByRole("navigation", { name: "任务类型" });
    await expect(nav.getByRole("button", { name: new RegExp("^" + tab) })).toHaveAttribute("aria-pressed", "true");
    await nav.getByRole("button", { name: /^推送/ }).click();
  }
});

for (const width of [1440, 375]) {
  test(`previews private replies, conditional tasks and runtime diagnostics offline at ${width}px`, async ({page}) => {
    await page.setViewportSize({width, height:850});
    await page.emulateMedia({colorScheme:width === 375 ? "dark" : "light",reducedMotion:"reduce"});
    const actions: string[] = [];
    page.on("request", request => {
      if (request.method() !== "GET" && !request.url().endsWith("/sessions/import")) actions.push(new URL(request.url()).pathname);
    });
    await page.route("**/v1/management/system", route => route.fulfill({json:{
      revision:"demo",restartRequired:[],maintenance:{runnerLocal:true,workspaceOptions:[],backendTypes:{codex:"codex"}},
      settings:{
        session:{maxQueuedTurns:100,autoRotate:{enabled:true,idleHours:12}},runnerHost:{maxConcurrentRuns:4},
        workspaces:{default:""},backends:{codex:{model:"",effort:"",strictModel:false}},feishu:{respondToMentionAll:false},
        telegram:null,alertMonitor:null,
        interaction:{verbosity:"inherit",thinking:"inherit",tools:"inherit",footer:"standard",questions:false,progress:"inherit",checkMissed:false},
        contextRetrieval:{enabled:false,scope:"related",strategy:"smart",warningPercent:80,autoCompact:false},
        automation:{enabled:true,maxConcurrent:0,reserveInteractive:0,failureThreshold:3,progressCard:false},
      },
    }}));
    await page.route("**/v1/management/agent-tasks", route => route.fulfill({json:{
      revision:"demo",tasks:[],scheduler:{running:true,enabled:true,active:0,maxConcurrent:4},
    }}));
    await page.route("**/v1/management/agent-tasks/options", route => route.fulfill({json:{
      agents:[{id:"codex",name:"Codex",ready:true}],skills:[],targets:[{label:"本地",target:{channel:"local"}}],
      defaultCwd:"/workspace",timezone:"Asia/Shanghai",
    }}));
    await page.route("**/v1/management/agent-tasks/preflight", route => {
      expect(route.request().postDataJSON()).toMatchObject({enabled:false,watch:{source:"git_head",maxIntervalMinutes:120,skipInitial:true}});
      return route.fulfill({json:{valid:true,checks:[],nextRuns:[now],schedule:{kind:"interval",minutes:30,label:"每30分钟"}}});
    });
    await page.route("**/v1/providers", route => route.fulfill({json:{providers:{}}}));
    await page.route("**/v1/providers/presets", route => route.fulfill({json:{presets:[]}}));
    await page.route("**/v1/skills", route => route.fulfill({json:{skills:[]}}));
    await page.route("**/v1/management/runtime-check", route => {
      expect(route.request().headers()["if-match"]).toBe("demo");
      expect(route.request().postDataJSON()).toEqual({agentId:"codex",cli:["git"],mcp:[],skills:[]});
      return route.fulfill({json:{checkedAt:now,checks:[
        {name:"CLI · git",state:"pass",message:"已安装"},{name:"模型",state:"unknown",message:"当前未验证"},
      ]}});
    });
    await page.goto("/workbench/");
    const button = (name:string) => page.getByRole("button",{name,exact:true});
    const openSettings = async (name:string) => {
      if (width === 375) await button("更多").click();
      await button(name).click();
    };
    await openSettings("配置中心");
    await page.getByRole("tab",{name:"上下文检索"}).click();
    await expect(page.getByRole("switch",{name:"启用历史检索"})).toHaveAttribute("aria-checked","false");
    await page.getByRole("tab",{name:"自动化调度"}).click();
    await expect(page.getByLabel("后台并发上限")).toHaveValue("0");
    await page.getByRole("tab",{name:"消息与交互"}).click();
    await button("详细").click();
    const preview = page.getByLabel("飞书私聊预览");
    await expect(preview).toContainText("8 项检查");
    await page.getByText("飞书私聊 · 交互实验").click();
    await page.getByRole("switch",{name:"选项问答"}).click();
    await expect(preview).toContainText("接下来查看哪部分");
    await button("放弃修改").click();
    await expect(preview).not.toContainText("接下来查看哪部分");
    expect(actions).toEqual([]);
    await page.locator('button[aria-label="自动化任务"]').click();
    await button("新建定时任务").click();
    await button("条件监控").click();
    await page.getByLabel("任务名称").fill("观察项目");
    await page.getByLabel("执行指令").fill("汇总提交变更");
    await page.getByLabel("最大检查间隔",{exact:true}).fill("120");
    await page.getByLabel("首次仅记录基线",{exact:true}).check();
    await button("检查并预览").click();
    await expect(page.getByText("运行前检查通过")).toBeVisible();
    await button("取消").click();
    await openSettings("Agent 与模型");
    await button("运行环境").click();
    await page.getByLabel("诊断 CLI").fill("git");
    await button("检查运行环境").click();
    await expect(page.getByText("已验证",{exact:true})).toBeVisible();
    await expect(page.getByText("未知",{exact:true})).toBeVisible();
    expect(actions).toEqual(["/v1/management/agent-tasks/preflight","/v1/management/runtime-check"]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("session toolbar actions line up with both edges of the conversation", async ({ page }) => {
  await page.goto("/workbench/?session=example_session");
  const column = page.getByRole("region", { name: "Session conversation" }).locator(":scope > div");
  const list = page.getByRole("button", { name: "会话列表", exact: true });
  const menu = page.getByRole("button", { name: "Session 操作" });
  await expect(menu).toBeVisible();
  await expect(list).toHaveAttribute("aria-haspopup", "dialog");
  await expect(list.locator("#cb-thread-title")).toHaveText(session.title);
  await expect(list.locator("#cb-thread-details")).toContainText("Codex");
  for (const width of [1440, 1024, 900, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const [body, left, right] = await Promise.all([column.boundingBox(), list.boundingBox(), menu.boundingBox()]);
    expect(Math.abs(left!.x - body!.x), `left edge at ${width}px`).toBeLessThan(1);
    expect(Math.abs(right!.x + right!.width - body!.x - body!.width), `right edge at ${width}px`).toBeLessThan(1);
  }
});

test("the horizontal shell keeps conversations in a modal and the 3D map respects playback controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/workbench/");
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  await expect(nav.getByRole("button", { name: "配置中心" })).toBeVisible();
  const rect = await nav.boundingBox();
  expect(rect!.width).toBeGreaterThan(4 * rect!.height);
  const map = page.locator("canvas.cb-scene");
  const frame = () => map.evaluate((el) => (el as HTMLCanvasElement).toDataURL());
  await expect(map).toBeVisible();
  await page.getByRole("button", { name: "暂停动效" }).click();
  await expect(page.getByRole("button", { name: "播放动效" })).toBeVisible();
  await map.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const still = await frame();
  await page.waitForTimeout(180);
  expect((await frame()) === still).toBe(true);
  await page.getByRole("button", { name: "播放动效" }).click();
  await expect.poll(async () => (await frame()) !== still).toBe(true);
  await page.getByRole("button", { name: "放大拓扑" }).click();
  await expect(page.getByRole("dialog", { name: "连接拓扑" })).toBeVisible();
  await page.keyboard.press("Escape");
  await nav.getByRole("button", { name: "会话", exact: true }).click();
  await expect(page.locator("#workbench-session-panel")).toHaveCount(0);
  await page.getByRole("button", { name: "会话列表", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "会话列表" });
  await expect(picker).toBeVisible();
  const box = await picker.boundingBox();
  expect(Math.abs(box!.x * 2 + box!.width - 1280)).toBeLessThan(2);
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
});

for (const width of [1440,375]) {
  test("explains effective access and confirms a draft without sending it at "+width,async({page})=>{
    await page.setViewportSize({width,height:850});
    await page.emulateMedia({colorScheme:width===375?"dark":"light",reducedMotion:"reduce"});
    const writes:string[]=[];
    page.on("request",r=>{if(r.method()!=="GET"&&r.url().includes("/management/"))writes.push(r.url());});
    await page.route("**/v1/management",r=>r.fulfill({json:{revision:"demo",alerts:[],local:{tasks:[],issues:[]},channels:[
      {channel:"feishu",configured:true,superAdmin:"ou_test_owner",catalog:[
        {id:"demo.lookup",name:"示例查询",status:"published",version:"v1",risk:"read_only",environments:["test"],visibility:"group",summary:"核对示例状态",confirmation:"none",adapter:"cli"}],
        groupAccess:[{chat:"oc_test",grantVersion:1,environment:"test",writes:false,users:[],defaults:["demo.lookup"],audit:[]}]}
    ]}}));
    await page.route("**/v1/management/feishu/chats",r=>r.fulfill({json:{chats:[{id:"oc_test",name:"示例协作群"}]}}));
    await page.route("**/v1/management/feishu/members/oc_test",r=>r.fulfill({json:{members:[{id:"ou_test_owner",name:"示例负责人"},{id:"ou_test_user",name:"示例成员"}]}}));
    await page.goto("/workbench/?area=collaboration");
    await expect(page.getByText(/2 位群成员/)).toBeVisible();
    await page.getByRole("button",{name:/示例协作群/}).click();
    await page.getByLabel("选择 示例成员").check();
    await page.getByLabel("能力",{exact:true}).click();
    await page.getByRole("option",{name:"示例查询"}).click();
    await page.getByRole("button",{name:"核对变更"}).click();
    await expect(page.getByRole("dialog")).toContainText("示例成员");
    await page.getByRole("button",{name:"取消",exact:true}).click();
    await page.getByRole("button",{name:"能力目录"}).click();
    await page.getByRole("button",{name:/示例查询/}).click();
    await expect(page.getByText("核对示例状态")).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(writes).toEqual([]);
  });
}

test("sends a session to trash and cancels permanent deletion before touching the provider",async({page})=>{
  const writes:string[]=[];
  let trashed=false;
  await page.route("**/v1/sessions/example_session",async route=>{
    if(route.request().method()==="GET")return route.fallback();
    writes.push(route.request().method());
    trashed=!!route.request().postDataJSON()?.trashed;
    return route.fulfill({json:{...session,trashed,archived_at:trashed?now:null}});
  });
  await page.route("**/v1/sessions?**",r=>r.fulfill({json:{sessions:[{...session,trashed,archived_at:trashed?now:null}]}}));
  await page.goto("/workbench/?session=example_session");
  await page.getByRole("button",{name:"管理会话",exact:true}).click();
  await page.getByRole("button",{name:"删除",exact:true}).click();
  await expect(page.getByText("将移到回收站，可以恢复。")).toBeVisible();
  await page.getByRole("button",{name:"删除",exact:true}).click();
  await expect.poll(()=>writes).toEqual(["PATCH"]);
  await page.getByRole("button",{name:"会话列表",exact:true}).click();
  await page.getByRole("button",{name:"回收站",exact:true}).click();
  await page.getByRole("button",{name:"管理 示例会话"}).click();
  await page.getByRole("button",{name:"永久删除",exact:true}).click();
  await page.getByRole("button",{name:"永久删除",exact:true}).click();
  await expect(page.getByLabel("输入 删除 确认")).toBeVisible();
  await page.getByRole("button",{name:"取消",exact:true}).click();
  expect(writes).toEqual(["PATCH"]);
});

test("organizes selected mock plans without restarting them",async({page})=>{
  const actions:string[]=[];
  const task={id:"task_demo",name:"每日报告",version:1,agentId:"codex",target:{channel:"local"},enabled:false,lifecycle:""};
  await page.route("**/v1/management/agent-tasks",r=>r.fulfill({json:{revision:"demo",tasks:[task],scheduler:{running:true}}}));
  await page.route("**/v1/management/agent-tasks/options",r=>r.fulfill({json:{agents:[],skills:[],targets:[]}}));
  await page.route("**/v1/management/agent-tasks/organize",r=>{
    const input=r.request().postDataJSON();
    expect(input.items).toEqual([{id:task.id,version:task.version}]);
    actions.push(input.action);task.lifecycle=input.action==="trash"?"trash":"";task.version++;
    return r.fulfill({json:{ok:true}});
  });
  await page.goto("/workbench/?area=tasks");
  await page.getByRole("button",{name:"批量管理"}).click();
  for(const cmd of ["删除到回收站","恢复"]){
    await page.getByLabel("选择 每日报告").check();
    await page.getByRole("button",{name:cmd,exact:true}).click();
    await page.getByRole("dialog").getByRole("button",{name:cmd,exact:true}).click();
    await expect(page.getByLabel("选择 每日报告")).toHaveCount(0);
    if(cmd==="删除到回收站")await page.getByRole("button",{name:"回收站",exact:true}).click();
  }
  expect(actions).toEqual(["trash","restore"]);
});
