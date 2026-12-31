"""Local-only acceptance controller. One disposable P0 worker and one independent witness per session."""
from pathlib import Path
import argparse, hashlib, json, mimetypes, os, re, runpy, select, subprocess, time, uuid, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = Path(__file__).resolve().parent
OBS = runpy.run_path(str(HERE/"rehearsal-observer.py"))
PREFIX = "/v1/management/group-sandbox/sessions"
PROFILE = "(version 1)(allow default)(deny network*)(deny file-write*)"


def require(ok):
    if not ok:
        raise ValueError("unverified rehearsal input")


def fingerprint(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def read_json(file):
    return json.loads(file.read_bytes())


def check_build(root):
    require(root.is_dir() and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077)
    hashes = read_json(root/"build.json")["hashes"]
    for item, digest in hashes.items():
        file = root/item
        require(file.is_file() and file.resolve().is_relative_to(root) and fingerprint(file) == digest)
    require({"verify","worker.mjs","static/index.html","static/main.js"} <= hashes.keys())
    return hashes


def environment(root):
    return {"HOME":str(root/"home"), "TMPDIR":str(root/"tmp"), "PATH":"/usr/bin:/bin:/usr/sbin:/sbin",
            "LANG":"en_US.UTF-8"}


def worker(root, cfg, negative=False):
    script = str(root/"worker.mjs")
    return subprocess.Popen(["/usr/bin/sandbox-exec","-p",PROFILE,cfg["node"],"--permission",
                             "--allow-fs-read="+script,script] + (["--negative-control"] if negative else []),
                            env=environment(root),cwd=root/"data",stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL,close_fds=True)


def receive(proc, payload):
    proc.stdin.write(json.dumps(payload,ensure_ascii=False).encode()+b"\n")
    proc.stdin.flush()
    if not select.select([proc.stdout],[],[],10)[0]:
        raise TimeoutError()
    return json.loads(proc.stdout.readline(6_000_000))


def projection(witness,cfg):
    db=witness.handles[witness.data/"group-grants.sqlite"][0]
    args=cfg["appId"],cfg["chatId"]
    entry=db.execute("SELECT body FROM grants WHERE app=? AND chat=?",args).fetchone()
    restricted=list(json.loads(entry[0]).get("agents",{})) if entry else []
    grants=[]
    for user,issuer,expiry,gid,scope,topic in db.execute("""SELECT userId,grantedBy,expiresAt,grantId,scope,topicId
            FROM temporary_agents WHERE appId=? AND chatId=? AND revokedAt IS NULL AND
            (expiresAt IS NULL OR expiresAt>?) ORDER BY grantId""",(*args,int(time.time()*1000))):
        # Unresolved legacy bindings must not silently become a fresh trusted grant.
        require(issuer==cfg["ownerId"] and user not in restricted)
        require(entry or db.execute("SELECT 1 FROM decisions WHERE app=? AND chat=? AND proposal=? AND decision='trusted_granted'",
                                    (*args,gid)).fetchone())
        grants.append(dict(userId=user,grantedBy=issuer,expiresAt=expiry,scope=scope,topicId=topic,
                           grantId=hashlib.sha256(gid.encode()).hexdigest(),appId=args[0],chatId=args[1]))
    return {"grants":grants,"restricted":restricted}


class Gate:
    """This is the only worker egress. No argv, URL, executable or credential is supplied by the worker."""
    def __init__(self,root,cfg,obs):
        self.root,self.cfg,self.obs=root,cfg,obs
        self.allowed=False
        self.ids=set()
        self.threads=set()
        self.cursors=set()
        self.window=None
        self.verified_at=None

    def get(self,method,path,params=None):
        if method!="GET" or not (path in ("/open-apis/im/v1/messages", "/open-apis/bot/v3/info",
            "/open-apis/im/v1/chats/"+self.cfg["chatId"]+"/members") or
            path.startswith("/open-apis/im/v1/messages/") and path.split("/")[-1] in self.ids
            and path=="/open-apis/im/v1/messages/"+path.split("/")[-1]):
            self.obs.reject("feishuSends")
        require(self.allowed)
        self.obs.reads+=1
        args=[self.cfg["cli"],"api","GET",path,"--profile","codebridge","--as","bot","--json"]
        if params:
            args+=["--params",json.dumps(params)]
        env=environment(self.root)
        env.update(HOME=str(Path.home()),LARKSUITE_CLI_CONFIG_DIR=str(self.obs.witness.data/"feishu-cli"),
                   LARKSUITE_CLI_NO_UPDATE_NOTIFIER="1",LARKSUITE_CLI_NO_SKILLS_NOTIFIER="1")
        reply=subprocess.run(args,env=env,cwd=self.root/"tmp",capture_output=True,timeout=18,check=True)
        obj=json.loads(reply.stdout)
        require(obj.get("ok") is True and obj.get("identity")=="bot")
        return obj["data"]

    def dispatch(self,op,args):
        if op not in ("authenticate","members","messages"):
            if op in ("agent","runner","model"):
                self.obs.reject("agentStarts")
            if op in ("grant","proposal","decision","audit","receipt","queue"):
                self.obs.reject("productionGrantWrites")
            if op in ("send","reply","upload","edit","reaction","mention","card","dm"):
                self.obs.reject("feishuSends")
            self.obs.reject("businessCalls")
        chat=self.cfg["chatId"]
        require(args.get("chat")==chat)
        require(fingerprint(self.obs.witness.data/"config.yaml")==self.cfg["configHash"])
        if op=="authenticate":
            hours=args["hours"]
            require(not self.allowed and hours in (1,6,24,72))
            env=environment(self.root)
            env.update(HOME=str(Path.home()),GROUP_SUFFIX=chat[-6:],WINDOW_HOURS=str(hours))
            self.obs.auth="failed"
            result=subprocess.run([str(self.root/"verify")],env=env,cwd=self.root/"tmp",timeout=90,
                                  stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            if result.returncode!=0:
                self.obs.auth="cancelled" if result.returncode==2 else "failed"
                return False
            self.obs.auth="verified"
            self.allowed=True
            self.hours=hours
            self.verified_at=time.time()
            require(fingerprint(self.obs.witness.data/"deployer/config.json")==self.cfg["bindingHash"])
            require(self.get("GET","/open-apis/bot/v3/info").get("open_id")==self.cfg["botId"])
            return True
        require(self.allowed)
        if op=="members":
            members=[]
            params={"member_id_type":"open_id","page_size":100}
            for _ in range(20):
                page=self.get("GET","/open-apis/im/v1/chats/"+chat+"/members",params)
                members.extend({"id":x["member_id"],"name":x.get("name") or "成员"} for x in page.get("items",[])
                               if x.get("member_id","").startswith("ou_"))
                if not page.get("has_more"):
                    return members
                params["page_token"]=page["page_token"]
            raise ValueError("incomplete roster")
        q=args["query"]
        path="/open-apis/im/v1/messages"
        if "messageId" in q:
            require(q["messageId"] in self.ids)
            page=self.get("GET",path+"/"+q["messageId"])
        else:
            current=(q["start"],q["end"])
            require(current[1]-current[0]==3600*self.hours and current[1]<=time.time()+2)
            if self.window is None:
                require(self.verified_at<=current[1]<=self.verified_at+120)
                self.window=current
            require(current==self.window)
            thread=q.get("thread")
            require(thread is None or thread in self.threads)
            params=dict(container_id_type="thread" if thread else "chat",container_id=thread or chat,
                        start_time=str(current[0]),end_time=str(current[1]),page_size=50,sort_type="ByCreateTimeDesc")
            if q.get("cursor"):
                require((thread,q["cursor"]) in self.cursors)
                params["page_token"]=q["cursor"]
            page=self.get("GET",path,params)
            if page.get("page_token"):
                self.cursors.add((thread,page["page_token"]))
        items=[]
        for row in page.get("items",[]):
            mid=row.get("message_id","")
            if row.get("chat_id")!=chat or row.get("deleted") or not re.fullmatch(r"om_\w+",mid):
                continue
            if not self.window[0]*1000<=int(row.get("create_time",0))<self.window[1]*1000:
                continue
            self.ids.add(mid)
            if re.fullmatch(r"omt_\w+",row.get("thread_id") or ""):
                self.threads.add(row["thread_id"])
            safe={k:row[k] for k in ("chat_id","message_id","create_time","msg_type","sender","root_id","thread_id",
                                      "parent_id","mentions","updated") if k in row}
            if row.get("sender",{}).get("sender_type")=="user" and safe["msg_type"] in ("text","post","file","audio","media","image"):
                safe["body"]=row.get("body",{})
            items.append(safe)
        return dict(items=items,has_more=page.get("has_more",False),page_token=page.get("page_token"))


class Trial:
    def __init__(self, root, cfg):
        self.root,self.cfg=root,cfg
        self.id=uuid.uuid4().hex
        self.sid=None
        self.expires=time.monotonic()+900
        self.obs=OBS["Boundaries"](OBS["Witness"](Path.home()/".codebridge"))
        self.gate=Gate(root,cfg,self.obs)
        self.proc=None
        self.done=threading.Event()
        try:
            public={k:cfg[k] for k in ("appId","ownerId","botId","chatId","group","revision","mention")}
            self.snapshot=projection(self.obs.witness,cfg)
            self.proc=worker(root,cfg)
            frame=receive(self.proc,{**public,**self.snapshot})
            require(frame["op"]=="ready")
            self.obs.record(frame)
            threading.Thread(target=self.watch_expiry,daemon=True).start()
        except Exception:
            self.obs.witness.close()
            if self.proc:self.proc.kill();self.proc.wait()
            raise

    def watch_expiry(self):
        # HTTP clients may stall; do not rely on the listener to expire worker memory.
        while not self.done.wait(0.5):
            if time.monotonic()>=self.expires:
                if self.proc.poll() is None:
                    self.proc.terminate()
                return

    def evidence(self,phase):
        report=dict(self.obs.report(),trial=self.id,phase=phase,at=int(time.time()),build=self.cfg["revision"])
        file=self.root/"evidence"/(self.id+"-"+phase+".json")
        file.write_text(json.dumps(report,ensure_ascii=False,indent=2))
        return report

    def close(self,phase="closed"):
        self.done.set()
        try:
            self.proc.stdin.close()
            try:self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
            self.proc.stdout.close()
            if self.proc.returncode: self.obs.errors.add("worker_interrupted")
            self.evidence(phase)
        finally:
            self.obs.witness.close()

    def current(self):
        require(time.monotonic()<self.expires)
        require(projection(self.obs.witness,self.cfg)==self.snapshot)
        require(fingerprint(self.obs.witness.data/"config.yaml")==self.cfg["configHash"])
        require(fingerprint(self.obs.witness.data/"deployer/config.json")==self.cfg["bindingHash"])
        require(fingerprint(self.root/"verify")==self.cfg["verifierHash"])

    def run(self,request):
        if request["method"]!="DELETE":
            self.current()
        frame=receive(self.proc,request)
        while frame["op"]!="response":
            self.current()
            data=self.gate.dispatch(frame["op"],frame.get("args",{}))
            self.current()
            frame=receive(self.proc,{"ok":True,"data":data})
        self.obs.record(frame)
        if request["method"]!="DELETE":
            self.current()
        if any(frame["blocked"].values()) or frame["changed"] or self.obs.witness.denied:
            raise PermissionError()
        if frame["status"]==200:
            step=request["path"].rsplit("/",1)[-1]
            if request["method"]=="GET":
                self.obs.completed.add("report")
                frame["body"].update(self.evidence("report"))
                self.current()
            elif request["method"]=="DELETE":
                self.obs.completed.add("close")
            else:
                if request["path"]==PREFIX:
                    self.sid=frame["body"]["sessionId"]
                    self.obs.completed.add("create")
                elif step=="messages":
                    self.obs.samples=max(self.obs.samples,len(frame["body"]["messages"]))
                    self.obs.completed.add(step)
                elif step=="actions":
                    self.obs.completed.add(request["body"]["action"])
                elif step=="inspect" and frame["body"]["view"]["route"]!="unverified":
                    self.obs.completed.add(step)
                self.expires=min(time.monotonic()+900, time.monotonic()+frame["body"]["expires"]/1000-time.time())
        return frame["status"],frame["body"]


class Server(HTTPServer):
    # Only one active operator. Use one fresh, isolated worker for every owner verification.
    trial=None

    def get_request(self):
        sock,addr=super().get_request()
        sock.settimeout(5)
        return sock,addr

    def end(self,phase):
        old,self.trial=self.trial,None
        if old:
            old.close(phase)

    def service_actions(self):
        if self.trial and time.monotonic()>=self.trial.expires:
            self.end("expired")


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass  # Do not persist URLs, message references, bodies or caller credentials.

    def respond(self,status,body,kind="application/json"):
        self.send_response(status)
        self.send_header("Content-Type",kind)
        self.send_header("Cache-Control","no-store")
        self.send_header("Content-Security-Policy","default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Referrer-Policy","no-referrer")
        raw=body if isinstance(body,bytes) else json.dumps(body,ensure_ascii=False).encode()
        self.send_header("Content-Length",str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def handle_api(self):
        s=self.server
        host="127.0.0.1:"+str(s.server_port)
        if self.headers.get("Host")!=host or self.headers.get("Origin","http://"+host)!="http://"+host or self.headers.get("Sec-Fetch-Site")=="cross-site":
            return self.respond(403,{})
        cfg=s.cfg
        if self.command=="GET":
            if self.path=="/settings":
                return self.respond(200,dict(revision=cfg["revision"],bot=cfg["bot"],appId=cfg["appId"],
                   groups=[dict(id=cfg["chatId"],name=cfg["group"])]))
            if self.path=="/health":
                return self.respond(200,dict(isolated=True,active=bool(s.trial),build=cfg["revision"],port=s.server_port))
            if not self.path.startswith(PREFIX+"/"):
                name="static/"+("index.html" if self.path=="/" else self.path[1:])
                if name not in s.hashes:
                    return self.respond(404,{})
                file=s.root/name
                require(fingerprint(file)==s.hashes[name])
                return self.respond(200,file.read_bytes(),mimetypes.guess_type(file)[0] or "application/octet-stream")
        client=self.headers.get("X-Rehearsal-Client","")
        if not re.fullmatch("[a-f0-9-]{36}",client) or "x-codebridge-run-id" in self.headers:
            return self.respond(403,{})
        headers={name:self.headers[name] for name in ("If-Match","Idempotency-Key","X-Rehearsal-Client","Content-Type") if name in self.headers}
        body=None
        if self.command=="POST":
            require(self.headers.get("Origin")=="http://"+host)
            size=int(self.headers.get("Content-Length",0))
            require(0<size<=4096 and self.headers.get_content_type()=="application/json")
            body=json.loads(self.rfile.read(size))
            require(type(body) is dict)
        if self.command=="DELETE":
            require(self.headers.get("Origin")=="http://"+host)
        if self.path==PREFIX and self.command=="POST":
            require(body.get("chatId")==cfg["chatId"] and body.get("appId")==cfg["appId"])
            if s.trial and (s.trial.client!=client or s.trial.creation!=headers.get("Idempotency-Key")):
                return self.respond(409,{"message":"已有演练，请在原窗口重置或等待闲置过期。"})
            if not s.trial:
                require(check_build(s.root)==s.hashes)
                s.trial=Trial(s.root,cfg)
                s.trial.client=client
                s.trial.creation=headers.get("Idempotency-Key")
        else:
            if not s.trial:
                return self.respond(200,{"closed":True}) if self.command=="DELETE" else self.respond(410,{"message":"演练已结束"})
            if s.trial.client!=client or not s.trial.sid or not self.path.startswith(PREFIX+"/"+s.trial.sid):
                return self.respond(403,{})
        try:
            status,result=s.trial.run(dict(path=self.path,headers=headers,method=self.command,body=body))
        except Exception:
            s.trial.obs.errors.add("incomplete_request")
            s.end("interrupted")
            return self.respond(503,{"message":"读取中止，已关闭本轮。请先检查边界证据。"})
        if self.command=="DELETE" and status==200 or not s.trial.sid or status==410:
            s.end("closed")
        self.respond(status,result)

    def do_GET(self):
        self.connection.settimeout(5)
        try:
            self.handle_api()
        except Exception:
            self.respond(400,{"message":"本轮请求未完成，请检查本机隔离配置。"})
    do_POST=do_DELETE=do_GET


def negative(root,cfg):
    # Use a separate throwaway worker. No calls to Swift, lark-cli, Agent or formal services.
    proc=worker(root,cfg,True)
    try:
        require(receive(proc,{})["op"]=="ready")
        proof=receive(proc,{"probe":True})
        require(proof==dict(op="probe",changed=0,blocked={"sqlite":1,"socket":1,"http":1,"process":1}))
        proc.stdin.close()
        require(proc.wait(timeout=5)==0)
        obs=OBS["Boundaries"](None)
        gate=Gate(root,cfg,obs)
        for op in ("runner","model","http","shell","cli","mcp","grant","queue","receipt","audit","send","edit",
                   "reply","reaction","mention","upload","dm","card"):
            try:gate.dispatch(op,{})
            except PermissionError:continue
            raise ValueError("unguarded request")
        require(all(obs.refused.values()))
        return dict(worker=proof,broker=obs.refused)
    finally:
        if proc.poll() is None: proc.kill();proc.wait()
        proc.stdin.close()
        proc.stdout.close()


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("directory",type=Path)
    parser.add_argument("--port",type=int,default=18272)
    args=parser.parse_args()
    os.umask(0o077)
    root=args.directory.resolve()
    hashes=check_build(root)
    cfg=read_json(root/"config.json")
    cfg["revision"]=fingerprint(root/"build.json")
    cfg["verifierHash"]=hashes["verify"]
    preflight=negative(root,cfg)
    witness=OBS["Witness"](Path.home()/".codebridge")
    try:
        projection(witness,cfg)
        preflight["outside"]=witness.compare()
        require(preflight["outside"].get("unchanged"))
    finally:
        witness.close()
    (root/"evidence"/"startup.json").write_text(json.dumps(preflight,indent=2))
    with Server(("127.0.0.1",args.port),Handler) as s:
        s.root,s.cfg,s.hashes=root,cfg,hashes
        print("Ready on 127.0.0.1:"+str(s.server_port),flush=True)
        try:s.serve_forever()
        finally:s.end("shutdown")


if __name__=="__main__":
    main()
