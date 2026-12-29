(() => {
  "use strict";
  const $ = (q, root=document) => root.querySelector(q);
  const $$ = (q, root=document) => Array.from(root.querySelectorAll(q));
  const html = document.documentElement;
  const icon = id => `<svg class="ic" aria-hidden="true"><use href="#${id}"></use></svg>`;
  const strings = $$("[data-en]").map(el => [el, el.innerHTML]);
  const labels = $$("[data-aria]").map(el => [el, el.getAttribute("aria-label")]);
  const links = $$("[data-url-en]").map(el => [el,el.getAttribute("href")]);
  let en = new URLSearchParams(location.search).get("lang") === "en";
  const t = (cn,english) => en ? english : cn;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let paused = reduce.matches || Boolean(navigator.connection?.saveData);
  let heroVisible = true;
  const buddy=$("#buddy");
  const motion=$("#motion");
  const cinema=$("#cinema"), gallery=$("#gallery"), film=$("#movie");
  let activePanel=0, answered=true, setupStep=0, activePage="home";
  let noticeTimer, animation, lightSession=false;
  function toast(value) {
    clearTimeout(noticeTimer);
    $("#notice").textContent=value;
    $("#notice").classList.add("show");
    noticeTimer=setTimeout(()=>$("#notice").classList.remove("show"),2300);
  }
  function motionState() {
    html.classList.toggle("pause-motion",paused);
    motion.setAttribute("aria-pressed", String(paused));
    motion.setAttribute("aria-label", paused?t("播放动画","Play motion"):t("暂停动画","Pause motion"));
    if (paused || !heroVisible || document.hidden || cinema.open || gallery.open) {
      buddy.pause();
      $(".qiao").style.transform="";
    } else {
      if (!buddy.getAttribute("src")) buddy.src=buddy.dataset.src;
      buddy.muted=true;
      buddy.play().catch(error=>{
        if(error.name==="AbortError")return;
        if (heroVisible && !document.hidden && !cinema.open && !gallery.open) { paused=true;motionState(); }
      });
    }
  }
  motion.addEventListener("click",()=>{ paused=!paused; motionState(); });
  reduce.addEventListener?.("change",e=>{paused=e.matches;motionState();});
  document.addEventListener("visibilitychange",motionState);
  const art=$(".hero-art");
  art.addEventListener("pointermove",e=>{
    if (paused || reduce.matches || e.pointerType==="touch") return;
    const box=art.getBoundingClientRect();
    const dx=(e.clientX-box.left)/box.width-.5, dy=(e.clientY-box.top)/box.height-.5;
    cancelAnimationFrame(animation);
    animation=requestAnimationFrame(()=>{
      $(".qiao").style.transform=`translate3d(${dx*13}px,${dy*10}px,0) rotateY(${dx*4}deg) rotateX(${-dy*3}deg)`;
    });
  });
  art.addEventListener("pointerleave",()=>{
    cancelAnimationFrame(animation);
    $(".qiao").style.transform="";
  });
  function setMenu(open) {
    $("#nav-toggle").setAttribute("aria-expanded",String(open));
    $("#primary").classList.toggle("open",open);
  }
  $("#nav-toggle").addEventListener("click",()=>setMenu(!$("#primary").classList.contains("open")));
  document.addEventListener("click",e=>{ if(!e.target.closest("#nav-toggle"))setMenu(false); });
  document.addEventListener("keydown",e=>{
    if(e.key==="Escape" && $("#primary").classList.contains("open")){setMenu(false);$("#nav-toggle").focus();}
  });
  matchMedia("(min-width:944px)").addEventListener?.("change",()=>setMenu(false));
  const navLinks=$$("#primary a");
  const sections=navLinks.map(link=>$(link.hash));
  function mark() {
    html.classList.toggle("scrolled",scrollY>8);
    const current=sections.map(s=>s.getBoundingClientRect().top<innerHeight*.38).lastIndexOf(true);
    navLinks.forEach((a,i)=>{ if (i===current)a.setAttribute("aria-current","location");else a.removeAttribute("aria-current"); });
  }
  addEventListener("scroll",mark,{passive:true});
  addEventListener("resize",mark);
  mark();
  if ("IntersectionObserver" in window) {
    const show = new IntersectionObserver(entries=>entries.forEach(row=>{
      if(row.isIntersecting){row.target.classList.add("shown");show.unobserve(row.target);}
    }),{rootMargin:"110px 0px"});
    $$(".reveal").forEach(el=>show.observe(el));
    new IntersectionObserver(entries=>{
      heroVisible=entries[0].isIntersecting;motionState();
    },{rootMargin:"160px 0px"}).observe(art);
    html.classList.add("js");
  }
  function animated(el,frames) {
    if(reduce.matches || paused || !el.animate)return;
    el.animate(frames || [{opacity:.18,transform:"translateY(9px)"},{opacity:1,transform:"none"}],
      {duration:380,easing:"cubic-bezier(.24,.82,.22,1)"});
  }
  // Use the same rendered poses as the film. Keep the posters for reduced motion and data saving.
  function animateTools() {
    if (!("IntersectionObserver" in window) || navigator.connection?.saveData) return;
    const visible=new IntersectionObserver(entries=>{
      for(const item of entries){
        const illustration=item.target;
        const card=illustration.closest(".feature");
        if (!item.isIntersecting || paused || reduce.matches) continue;
        visible.unobserve(illustration);
        const img=new Image();
        img.onload=()=>{
          const layer=document.createElement("canvas");
          layer.width=img.naturalWidth/6;
          layer.height=img.naturalHeight/5;
          const ctx=layer.getContext("2d");
          if (!ctx) return;
          let pos=0, raf=0;
          const paint=frame=>{
            const w=layer.width,h=layer.height;
            ctx.clearRect(0,0,w,h);
            ctx.drawImage(img,(frame%6)*w,Math.floor(frame/6)*h,w,h,0,0,w,h);
          };
          const glide=target=>{
            cancelAnimationFrame(raf);
            const start=pos, since=performance.now();
            const step=now=>{
              if (paused || reduce.matches || document.hidden || cinema.open || gallery.open) return;
              const t=Math.min(1,Math.max(0,(now-since)/Math.max(130,Math.abs(target-start)*33)));
              const next=Math.round(start+(target-start)*(t*t*(3-2*t)));
              if (next!==pos) paint(pos=next);
              if(t<1) raf=requestAnimationFrame(step);
            };
            raf=requestAnimationFrame(step);
          };
          paint(0);
          illustration.appendChild(layer);
          card.addEventListener("pointerenter",e=>{if(e.pointerType!=="touch")glide(29)});
          card.addEventListener("pointerleave",e=>{if(e.pointerType!=="touch")glide(0)});
          card.addEventListener("focusin",()=>glide(29));
          card.addEventListener("focusout",()=>glide(0));
          if (card.matches(":hover") || matchMedia("(hover: none)").matches) glide(29);
        };
        img.src=$("img",illustration).src.replace(/\.webp$/, "-motion.webp");
      }
    },{threshold:.35});
    $$(".mini-art").forEach(artwork=>visible.observe(artwork));
  }
  animateTools();
  const stage=$(".stage");
  const change=$("#advance"),alternate=$("#alternate");
  const qiao='<img src="assets/qiao.svg" alt="">';
  const windowHeader=(caption,tail,kind="chat")=>`<header class="window-title"><span class="seal ${kind==="chat"?"orange-mark":""}">${kind==="qiao"?qiao:icon(kind)}</span>${caption}<small>${tail}</small></header>`;
  function talk(bot,author,at,txt) {
    return `<div class="talk ${bot?"bot":""}"><span class="avatar ${bot?"bot":""}">${bot?qiao:t("夏","X")}</span><div><div class="talk-head">${author}<time>${at}</time></div><div class="speech">${txt}</div></div></div>`;
  }
  function demo(n,post=true,animate=true) {
    activePanel=n;answered=post;
    const title=t("项目讨论组","Project chat"),person=t("小夏","Xia");
    const msg=t("明早演示，快速开始的链接打不开。能帮忙看一下吗？","The Quick Start link is broken and our demo is tomorrow. Could you check?");
    const response=t("旧链接已迁移。从官网点「快速开始」就能打开，刚验证过。","The page moved. Quick Start on our homepage works. I checked.");
    const plan=[
     [t("同事来问，<br>你正好在路上。","A question comes in.<br>You’re on the move."),
      t("群里把问题转给技术。你用本人的飞书账号回复「我来处理」，桥仔就把这件事带到你的私聊。","A teammate asks for technical help. Reply in the thread as the owner to move the investigation to your DMs."),
      t("我来处理","Take over"),
      windowHeader(title,"18:06")+talk(false,person,"18:06",msg)+talk(true,"CodeBridge","18:06",t("已登记技术排查，负责人可以引用这条消息回复「我来处理」。","Ready for investigation. The owner can reply here to take over."))],
     [t("让本机 Agent<br>核对两个入口。","Your Mac checks<br>both links."),
      t("在私聊里继续问。示例中的 Agent 在 Mac 上核对了两个地址。代码和工具输出只留在排查对话里。","Ask a follow-up in your private session. In this example the agent checks both paths on your Mac. The technical details stay out of the group."),
      t("生成回群预览","Preview reply"),
      windowHeader("Pi · Lumen","~/Lumen","terminal")+`<p>${t("核对官网快速开始入口","Check the Quick Start links")}</p>
       <div class="line" style="animation-delay:.18s"><i style="background:#ff7651"></i>/start <span class="bad">404</span></div>
       <div class="line" style="animation-delay:.34s"><i></i>/quickstart <span>200 OK</span></div><p class="entrance" style="animation-delay:.48s">${t("旧链接已失效。官网上的新入口可访问，项目文件无需修改。","The old link is broken. The new page works. No file changes needed.")}</p>`],
     [t("发回群里之前，<br>先过目。","Read it before<br>it goes out."),
      t("看清收件人和完整正文，再选发送。想自己回复，也可以只结案。","Check the recipient and exact wording. Send it back, or close the case and reply yourself."),
      t("发送并结案","Send & close"),
      windowHeader(t("负责人私聊","Owner’s DM"),"18:16","qiao")+`<div class="proposal"><div class="proposal-head">${t("回群预览","Reply preview")}</div><small>${title}　·　@${person}</small><p>${response}</p></div><div class="demo-stamp">${t("等你确认","Review")}</div>`],
     post?[t("带着答案，<br>回到原话题。","Back to the team,<br>answer in hand."),
      t("确认后，机器人在原话题提醒提问人。对方能接着看，处理结果也有了记录。","After confirmation, the bot mentions the requester in the original thread and records delivery."),
      t("再体验一次","Replay"),
      windowHeader(title,"18:16")+`<div class="reply-echo">${person} · ${t("快速开始的链接打不开…","The Quick Start link is broken…")}</div>`+talk(true,"CodeBridge","18:16",`<strong>@${person}</strong> ${response}`)+`<div class="result-state">${icon("check")}${t("已反馈并结案","Reply delivered · Case closed")}</div>`]
      :[t("这一次，<br>由你自己回复。","This time,<br>you’ll reply."),
      t("工单已关闭，系统没有向群内发消息。私聊里的排查记录仍然可查。","The case is closed. Nothing was posted to the group. Your investigation is still in your private session."),
      t("再体验一次","Replay"),
      windowHeader(t("负责人私聊","Owner’s DM"),"18:16","qiao")+talk(true,"CodeBridge","18:16",t("已结案，未向群内发送。","Closed without posting to the group."))]
    ][n];
    stage.dataset.step=String(n);
    $$(".stage-switch button").forEach((b,i)=>{b.setAttribute("aria-pressed",String(i===n));b.classList.toggle("past",i<n)});
    $("#chapter").innerHTML=`<h3>${plan[0]}</h3><p>${plan[1]}</p>`;
    if(animate)animated($("#chapter"));
    change.querySelector("span").textContent=plan[2];
    alternate.hidden=n!==2;alternate.textContent=t("仅结案","Close only");
    $("#scene").innerHTML=`<div class="demo-window ${n===1?"sandbox":""}">${plan[3]}</div>`;
  }
  $$(".stage-switch button").forEach(b=>b.addEventListener("click",()=>demo(Number(b.dataset.step))));
  change.addEventListener("click",()=>demo((activePanel+1)%4));
  alternate.addEventListener("click",()=>{demo(3,false);change.focus({preventScroll:true});});
  $("#reset").addEventListener("click",()=>demo(0));
  $(".qiao").addEventListener("click",()=>{if(!paused&&buddy.readyState>=2)buddy.currentTime=1.55;demo(0);});
  function switchPage(page){
    activePage=page;
    const label={
      home:t("查看在线的 Agent、待处理事项和最近会话。","See connected agents, open items and recent conversations."),
      session:t("按工作空间和项目切换会话，保留当前页面里的草稿。","Switch projects and conversations without losing drafts in this tab."),
      tasks:t("查看下一次执行时间，暂停或恢复计划，核对每次投递记录。","See the next run, pause a schedule and verify delivery for each result."),
      assistant:t("把飞书消息、文档评论和任务放在一起。核实后拟稿，由你审核发送。","Review mentions, document comments and tasks together. Check the evidence before sending a draft.")
    }[page];
    $$(".screen-nav [data-page]").forEach(b=>b.setAttribute("aria-pressed",String(b.dataset.page===page)));
    $("#caption").textContent=label;
    const day=$("#day");
    day.textContent=lightSession?t("查看深色界面","Dark view"):t("查看浅色界面","Light view");
    day.setAttribute("aria-pressed",String(lightSession));
    if(lightSession)page+="-day";
    const img=$("#screen");img.alt=label;
    if(img.getAttribute("src")!==`assets/${page}.webp`){
      img.onload=()=>animated(img,[{opacity:.24,transform:"translateY(9px) scale(1.015)"},{opacity:1,transform:"none"}]);
      img.src=`assets/${page}.webp`;
    }
  }
  $$(".screen-nav [data-page]").forEach(b=>b.onclick=()=>switchPage(b.dataset.page));
  $("#day").onclick=()=>{lightSession=!lightSession;switchPage(activePage);};
  function viewCapture() {
    $("#zoomed").src=$("#screen").src;
    $("#zoomed").alt=$("#screen").alt;
    gallery.showModal();
    $(".pan").scrollLeft=0;
    motionState();
  }
  $("#zoom").onclick=viewCapture;$("#screen-button").onclick=viewCapture;

  function setup(index){
    setupStep=index;
    const cd="cd CodeBridge";
    const command=(title,body)=>`<div class="cmd"><div><b>${title}</b><button class="copy">${icon("copy")}<span>${t("复制","Copy")}</span></button></div><pre><code>${body}</code></pre></div>`;
    const setupData=[
      [t("在新目录里打开终端，按向导配置。Agent 工具和账号需要单独安装和登录。","Open a terminal in a new folder. Configure CodeBridge when prompted. Install and sign in to your agent separately."),
        command("Terminal",["git clone https://github.com/Chenkeliang/CodeBridge.git",cd,"pnpm install --frozen-lockfile","pnpm build","node apps/bridge/dist/cli.js init"].join("\n"))],
      [t("在项目根目录开两个终端，依次运行。已用脚本或系统服务启动的，请勿重复启动。","Run these in two terminals in the project folder. Skip this step if the services are already running."),
        command(t("终端 1 · Runner","Terminal 1 · Runner"),"node packages/runner-host/dist/cli.js")+
        command(t("终端 2 · Bridge","Terminal 2 · Bridge"),"node apps/bridge/dist/cli.js start --web")],
      [t("浏览器打开终端显示的本机工作台地址。选一个就绪的 Agent，创建会话，试试这句。","Open the local Workbench URL printed in your terminal. Choose a ready agent and try this in a new conversation."),
        command(t("示例消息","First message"),t("只读查看这个项目的 README，告诉我从哪一个文件开始读。","Read the project README. Tell me which file to open first. Do not change any files."))+
        `<p>${t("要从手机继续，在「管理 → 消息渠道」配置飞书或 Telegram。","To continue on mobile, set up Feishu or Telegram under Manage → Channels.")}</p>`]
    ][index];
    $$(".install-tabs button").forEach((b,i)=>b.setAttribute("aria-pressed",String(index===i)));
    const node=$("#instructions");
    node.innerHTML=`<p>${setupData[0]}</p>${setupData[1]}`;
    animated(node);
    $("#next-setup span").textContent=index===2?t("回到第一步","Back to step 1"):t("下一步","Next");
  }
  $$(".install-tabs button").forEach((el,i)=>el.onclick=()=>setup(i));
  $("#next-setup").addEventListener("click",()=>setup((setupStep+1)%3));
  $("#instructions").addEventListener("click",async e=>{
    const btn=e.target.closest(".copy");
    if(!btn)return;
    const target=btn.closest(".cmd").querySelector("code");
    try {
      await navigator.clipboard.writeText(target.textContent);
      btn.innerHTML=icon("check")+t("已复制","Copied");
      setTimeout(()=>{btn.innerHTML=icon("copy")+t("复制","Copy")},1600);
    } catch {
      const range=document.createRange();
      range.selectNodeContents(target);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
      toast(t("已选中文字，请使用系统复制","Text selected. Use your copy shortcut."));
    }
  });
  for(const modal of [cinema,gallery]){
    $("[data-close]",modal).onclick=()=>modal.close();
    modal.addEventListener("click",e=>{if(e.target===modal)modal.close();});
    modal.addEventListener("close",()=>{
      if(modal===cinema){
        pendingClip?.abort();
        pendingClip=undefined;
        playback.textContent="";
        film.pause();
      }
      motionState();
    });
  }
  function watch(){
    if(!cinema.open)cinema.showModal();
    motionState();
    if(!film.getAttribute("src"))film.src=film.dataset.src;
    if(film.ended)film.currentTime=0;
    film.play().catch(()=>{if(film.error)playback.textContent=t("影片暂时无法载入，请尝试下载。","Playback unavailable. Try downloading the film.")});
  }
  $$("[data-movie]").forEach(el=>el.addEventListener("click",watch));
  const chapters=$$(".chapters button");
  const playback=$("#playback");
  let clipURL, pendingClip, targetTime=0;
  // Some static hosts return 200 for a byte-range request. Buffer the same file
  // only on a chapter click in that case. Normal playback never needs this path.
  async function seekChapter(seconds) {
    targetTime=seconds;
    if (pendingClip) return;
    if (!clipURL && location.protocol.startsWith("http") &&
        (!film.seekable.length || film.seekable.end(film.seekable.length-1)<seconds)) {
      const request=new AbortController();
      pendingClip=request;
      playback.textContent=t("正在载入章节…","Loading chapter…");
      try {
        const res=await fetch(film.dataset.src,{signal:request.signal,cache:"force-cache"});
        if(!res.ok)throw Error(String(res.status));
        const data=await res.blob();
        if(request.signal.aborted || !cinema.open)return;
        clipURL=URL.createObjectURL(data);
        film.src=clipURL;
        playback.textContent="";
      } catch {
        if(!request.signal.aborted)playback.textContent=t("无法跳转，请下载影片查看。","Can't jump ahead. Download the film to seek.");
        return;
      } finally {
        if(pendingClip===request)pendingClip=undefined;
      }
    }
    film.currentTime=targetTime;
    watch();
  }
  for(const jump of chapters)jump.onclick=()=>seekChapter(Number(jump.dataset.seek));
  film.addEventListener("timeupdate",()=>{
    const current=chapters.findLast(b=>film.currentTime>=Number(b.dataset.seek));
    for(const jump of chapters) {
      if(jump===current)jump.setAttribute("aria-current","time");
      else jump.removeAttribute("aria-current");
    }
  });
  function language(){
    html.lang=en?"en":"zh-CN";html.classList.toggle("en",en);
    document.title=t("CodeBridge 码桥 · 电脑留在桌上，Agent 随你走","CodeBridge · Leave your desk. Keep building.");
    for(const [el,zh] of strings)el.innerHTML=en?el.dataset.en:zh;
    for(const [el,zh] of labels)el.setAttribute("aria-label",en?el.dataset.aria:zh);
    for(const [el,zh] of links)el.href=en?el.dataset.urlEn:zh;
    const video=$("#download").getAttribute("href");
    if (film.dataset.src!==video){
      film.pause();
      if(clipURL){URL.revokeObjectURL(clipURL);clipURL=undefined;}
      film.removeAttribute("src");
      film.dataset.src=video;
      film.poster=t("assets/cover.jpg","assets/cover-en.jpg");
      film.load();
    }
    $("#download").download=t("CodeBridge.mp4","CodeBridge-EN.mp4");
    $("#language span").textContent=t("EN","中文");
    $("#language").setAttribute("aria-label",t("Switch to English","切换到中文"));
    $("#language").title=t("English","简体中文");
    demo(activePanel,answered,false);
    switchPage(activePage);
    setup(setupStep);
    motionState();
    mark();
  }
  $("#language").addEventListener("click",()=>{
    en=!en;
    if (location.protocol.startsWith("http")) {
      const url=new URL(location.href);
      if(en)url.searchParams.set("lang","en");else url.searchParams.delete("lang");
      history.replaceState(null,"",url);
    }
    language();
  });
  language();
  if(location.hash==="#film")watch();
})();
