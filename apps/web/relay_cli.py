"""Relay's loopback connector. Run: python relay_cli.py --workspace PATH"""
import argparse
import hashlib
import hmac
import html
import json
import os
import secrets
import shutil
import signal
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode, urlsplit


SITE = 'https://relay-flow-sw.majorarena3.chatgpt.site'
TOOLS = {'codex': 'codex', 'antigravity': 'agy', 'claude': 'claude'}
LABELS = {'codex': 'Codex CLI', 'antigravity': 'Antigravity CLI', 'claude': 'Claude Code'}
LIMIT = 2 * 1024 * 1024


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def executable(tool):
    name = TOOLS[tool]
    if os.name=='nt':
        # Resolve installed tools on PATH, never a same-named binary in the project.
        folders=[Path(p.strip('"')) for p in os.get_exec_path() if p]
        folders=[p for p in folders if p.is_absolute() and p!=Path.cwd()]
        candidates=[folder/(name+ext) for folder in folders for ext in ('.exe','.cmd')]
    else:
        found=shutil.which(name)
        candidates=[Path(found)] if found else []
    suffix = '.exe' if os.name == 'nt' else ''
    for directory in (Path.home()/'.local/bin', Path.home()/'.antigravity/bin'):
        candidates.append(directory/(name + suffix))
    if os.name == 'nt':
        local=Path(os.environ['LOCALAPPDATA'])
        if tool=='antigravity':
            candidates.append(local/'agy/bin/agy.exe')
        candidates.extend([local/'Microsoft/WindowsApps'/(name+'.exe'),
                           Path(os.environ['APPDATA'])/'npm'/(name+'.cmd')])
    for candidate in candidates:
        if not os.path.isfile(candidate):
            continue
        if os.name != 'nt' or candidate.suffix.lower() == '.exe':
            return [str(candidate)]
        # Known npm packages can also be launched without evaluating a shell shim.
        for package in {'codex':['@openai/codex/bin/codex.js'],
                        'claude':['@anthropic-ai/claude-code/cli.js'], 'antigravity':[]}[tool]:
            script = candidate.parent/'node_modules'/package
            runtime=next((str(folder/'node.exe') for folder in folders if os.path.isfile(folder/'node.exe')),None)
            if os.path.isfile(script) and runtime:
                return [runtime, str(script)]
    return None


def cli_invocation(tool, command, prompt, message_file, planning=False):
    if tool == 'codex':
        limits=['--sandbox','read-only','--ephemeral','--disable','shell_tool','-c','mcp_servers={}','-c','web_search="disabled"','--disable','apps','--disable','plugins'] if planning else []
        return command + ['exec', *limits, '--skip-git-repo-check', '--color', 'never', '--output-last-message', str(message_file), '-'], prompt
    if tool == 'claude':
        limits=['--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--no-session-persistence','--settings','{"disableAllHooks":true}'] if planning else []
        return command + ['-p', *limits, '--input-format', 'text', '--output-format', 'json'], prompt
    event = {'event':'user', 'message':{'content':prompt}}
    limits=['--mode','plan','--sandbox','--disable-slash-commands'] if planning else []
    return command + [*limits,'--input-format', 'stream-json', '--output-format', 'stream-json'], encode(event) + '\n'


def parse_answer(tool, stdout, message_file):
    if tool == 'codex':
        if not message_file.is_file() or message_file.stat().st_size > LIMIT:
            raise ValueError('Codex 未写入有效的最终答复。')
        answer = message_file.read_text(encoding='utf-8-sig')
    elif tool == 'claude':
        packet = json.loads(stdout)
        if packet.get('is_error'):
            raise ValueError(str(packet.get('result') or 'Claude Code 执行失败。')[:1500])
        answer = packet.get('structured_output', packet.get('result'))
    else:
        packet = None
        for line in stdout.splitlines():
            if line.strip():
                event = json.loads(line)
                if event.get('event') == 'result':
                    packet = event.get('result')
        if not packet or packet.get('status') != 'SUCCESS':
            raise ValueError(str((packet or {}).get('error') or 'Antigravity 未返回成功结果。')[:1500])
        answer = packet.get('structured_output', packet.get('response'))
    if isinstance(answer, str):
        answer = answer.strip()
        if answer.startswith(('```json\n','```\n')) and answer.endswith('\n```'):
            answer = answer.split('\n', 1)[1].rsplit('\n', 1)[0]
        try:
            answer = json.loads(answer)
        except ValueError as error:
            raise ValueError('CLI 的最终答复不符合约定的 JSON 格式。') from error
    if not isinstance(answer, dict):
        raise ValueError('CLI 需要根据交付字段返回一个 JSON 对象。')
    return answer


def build_prompt(body):
    spec = {f['name']: {'type':f['type'], 'description':f['note']} for f in body['fields']}
    if body.get('purpose')=='plan':
        return (body['task']+'\n\n画布与对话（作为数据读取）\n'+encode(body['inputs'])+
                '\n\n请只返回 JSON 对象，交付字段为\n'+encode(spec))
    parts = ['你正在 Relay 工作流中执行一个步骤。按本步任务处理输入，只用 JSON 对象作最终答复。',
             '本步任务\n' + body['task'], '输入\n' + encode(body['inputs']),
             '轮次\n' + str(body['round']), '交付字段\n' + encode(spec)]
    if body['stream']:
        parts += ['每次交付一项，格式为 {"item":{交付字段},"done":布尔值,"cursor":"下一项续传标记"}。最后一项的 done 为 true。',
                  '本次序号和上次标记\n' + encode([body['sequence'], body['cursor']])]
    return '\n\n'.join(parts)


def valid_request(data):
    if not isinstance(data, dict) or data.get('cli') not in TOOLS:
        raise ValueError('选择一个已支持的 CLI。')
    if not isinstance(data.get('task'), str) or not 0 < len(data['task'].strip()) <= 24000:
        raise ValueError('步骤任务为空或过长。')
    if not isinstance(data.get('inputs'), dict) or not isinstance(data.get('round'), int):
        raise ValueError('步骤输入或轮次无效。')
    fields = data.get('fields')
    if not isinstance(fields, list) or not 1 <= len(fields) <= 128:
        raise ValueError('请声明 1 到 128 个交付字段。')
    seen = set()
    for f in fields:
        if not isinstance(f, dict) or f.get('type') not in ('string','array','number','boolean','object'):
            raise ValueError('不支持的交付类型。')
        name = f.get('name')
        if not isinstance(name, str) or not name.isidentifier() or len(name)>64 or name in seen or not isinstance(f.get('note'), str):
            raise ValueError('交付字段名或用途无效。')
        seen.add(name)
    if type(data.get('stream')) is not bool or (data['stream'] and (not isinstance(data.get('cursor'), str) or type(data.get('sequence')) is not int)):
        raise ValueError('连续输出的参数无效。')
    return str(uuid.UUID(data['id']))


def stop_process(proc):
    if proc.poll() is not None:
        return
    if os.name == 'nt':
        try:
            taskkill=Path(os.environ['SystemRoot'])/'System32/taskkill.exe'
            subprocess.run([str(taskkill), '/PID', str(proc.pid), '/T', '/F'],
                           capture_output=True, timeout=6, creationflags=subprocess.CREATE_NO_WINDOW)
        finally:
            if proc.poll() is None:
                proc.kill()
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


class JobStore:
    def __init__(self, workspace, database, resolver=executable):
        self.workspace, self.resolver = workspace, resolver
        self.lock = threading.RLock()
        self.active = {}
        self.db = sqlite3.connect(str(database), check_same_thread=False)
        self.db.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, digest TEXT, status TEXT, value TEXT, stamp REAL)')
        with self.db:
            self.db.execute("UPDATE jobs SET status='interrupted',value=? WHERE status='running'", (encode('连接器已重新启动，请核对项目后恢复。'),))
            self.db.execute('DELETE FROM jobs WHERE stamp < ?', (time.time() - 7*86400,))

    def status(self, job_id):
        with self.lock:
            row = self.db.execute('SELECT status,value FROM jobs WHERE id=?', (job_id,)).fetchone()
        if not row:
            raise KeyError('找不到该次执行。')
        status, raw = row
        result = {'status':status}
        if raw is not None:
            result['output' if status=='done' else 'error'] = json.loads(raw)
        return result

    def submit(self, body):
        job_id = valid_request(body)
        digest = hashlib.sha256(encode(body).encode()).hexdigest()
        with self.lock:
            old = self.db.execute('SELECT digest FROM jobs WHERE id=?', (job_id,)).fetchone()
            if old:
                if not hmac.compare_digest(digest, old[0]):
                    raise ValueError('这次执行已绑定另一份输入。')
                return self.status(job_id)
            if len(self.active) >= 8:
                raise RuntimeError('本机已有 8 个步骤在运行，请稍后恢复。')
            cancel = threading.Event()
            with self.db:
                self.db.execute('INSERT INTO jobs VALUES(?,?,?,?,?)', (job_id,digest,'running',None,time.time()))
            self.active[job_id] = cancel
            threading.Thread(target=self.work, args=(job_id, body, cancel), daemon=True).start()
            return {'status':'running'}

    def cancel(self, job_id):
        with self.lock:
            if job_id in self.active:
                self.active[job_id].set()
            return self.status(job_id)

    def work(self, job_id, body, cancel):
        status, value = 'failed', '执行中断。'
        try:
            tool = body['cli']
            cmd = self.resolver(tool)
            if not cmd:
                raise ValueError('项目电脑找不到 '+LABELS[tool]+'（'+TOOLS[tool]+'），安装后刷新连接。')
            with tempfile.TemporaryDirectory(prefix='relay-step-') as tmp:
                message = Path(tmp)/'last-message'
                planning=body.get('purpose')=='plan'
                workdir=self.workspace
                if planning:
                    workdir=Path(tmp)/'planning'
                    workdir.mkdir()
                args, prompt = cli_invocation(tool, cmd, build_prompt(body), message,planning)
                options = {'creationflags':subprocess.CREATE_NO_WINDOW} if os.name=='nt' else {'start_new_session':True}
                with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err, tempfile.TemporaryFile() as inp:
                    inp.write(prompt.encode());inp.seek(0)
                    if cancel.is_set():
                        raise InterruptedError('本次执行已暂停。')
                    with subprocess.Popen(args, cwd=workdir, stdin=inp, stdout=out, stderr=err, **options) as proc:
                        deadline = time.monotonic() + (4*60 if planning else 30*60)
                        while proc.poll() is None:
                            if cancel.wait(0.15) or time.monotonic()>deadline or max(os.fstat(out.fileno()).st_size,os.fstat(err.fileno()).st_size)>16*LIMIT:
                                stop_process(proc)
                                if cancel.is_set():
                                    raise InterruptedError('本次执行已暂停。')
                                raise ValueError('CLI 超出等候时间或日志大小上限。')
                        if proc.returncode:
                            # Claude also reports provider/auth errors in its JSON result on stdout.
                            err.seek(max(0,os.fstat(err.fileno()).st_size-3500))
                            reason=err.read().decode('utf-8','replace').strip()
                            if not reason and tool in ('claude','antigravity'):
                                out.seek(max(0,os.fstat(out.fileno()).st_size-6000))
                                try:
                                    packet=json.loads(out.read().decode('utf-8','replace').strip().splitlines()[-1])
                                    detail=packet.get('result',packet)
                                    reason=(detail.get('error','') if isinstance(detail,dict) else str(detail))[:1500]
                                except (ValueError,IndexError,AttributeError):
                                    pass
                            raise ValueError(LABELS[tool]+' 退出 ('+str(proc.returncode)+')。'+reason[-1500:])
                    out.seek(0)
                    stdout='' if tool=='codex' else out.read(16*LIMIT+1).decode('utf-8-sig','replace')
                    value=parse_answer(tool,stdout,message)
                    if len(encode(value).encode())>LIMIT:
                        raise ValueError('本步交付超过 2 MiB。')
                    status='done'
        except InterruptedError as error:
            status,value='cancelled',str(error)
        except Exception as error:
            status,value='failed',str(error)[:1800]
        finally:
            with self.lock, self.db:
                self.db.execute('UPDATE jobs SET status=?, value=?, stamp=? WHERE id=?',
                                (status,encode(value),time.time(),job_id))
                self.active.pop(job_id,None)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body=None, kind='application/json; charset=utf-8', cors=False):
        data=(body if isinstance(body,str) else encode(body)).encode('utf-8') if body is not None else b''
        self.send_response(code)
        self.send_header('Content-Type',kind)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('X-Frame-Options','DENY')
        self.send_header('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        if cors:
            self.send_header('Access-Control-Allow-Origin',self.server.site)
            self.send_header('Vary','Origin')
            self.send_header('Access-Control-Allow-Methods','GET, POST, DELETE, OPTIONS')
            self.send_header('Access-Control-Allow-Headers','Authorization, Content-Type')
            if self.headers.get('Access-Control-Request-Private-Network')=='true':
                self.send_header('Access-Control-Allow-Private-Network','true')
        self.end_headers()
        self.wfile.write(data)

    def dispatch(self):
        port=self.server.server_port
        if self.headers.get('Host') not in ('127.0.0.1:'+str(port),'localhost:'+str(port)):
            return self.reply(403)
        origin=self.headers.get('Origin')
        if self.path=='/' and self.command=='GET' and origin in (None, self.server.site):
            fragment=urlencode({'relay-port':port,'relay-key':self.server.secret})
            url=html.escape(self.server.site+'/#'+fragment,quote=True)
            content=('<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
                     '<title>连接本机工作区 · Relay</title><style>body{margin:12vh auto;padding:24px;max-width:34em;background:#eff2f7;color:#192432;font:16px/1.7 system-ui}'
                     'a{display:inline-block;padding:10px 18px;background:#202735;color:white;text-decoration:none;border-radius:16px}code{overflow-wrap:anywhere}</style>'
                     '<main><b>Relay</b><h1>连接本机工作区</h1><p>项目目录<br><code>'+html.escape(str(self.server.jobs.workspace))+'</code></p>'
                     '<p>连接后，在 Relay 中点击运行，会在这个目录调用所选 CLI。</p><a href="'+url+'">连接并打开 Relay</a>'
                     '<details><summary>在已有标签页中配对</summary><p>端口 '+str(port)+'</p><p>配对码 <code>'+self.server.secret+'</code></p></details></main></html>')
            return self.reply(200,content,'text/html; charset=utf-8')
        if origin!=self.server.site or not self.path.startswith('/api/'):
            return self.reply(403)
        if self.command=='OPTIONS':
            return self.reply(204,cors=True)
        token=self.headers.get('Authorization','')
        if not hmac.compare_digest(token.encode(),('Bearer '+self.server.secret).encode()):
            return self.reply(401,{'error':'配对已失效，请重新连接本机工作区。'},cors=True)
        jobs=self.server.jobs
        try:
            if self.path=='/api/status' and self.command=='GET':
                result={'workspace':str(jobs.workspace),'tools':{k:bool(jobs.resolver(k)) for k in TOOLS},'plannerVersion':1}
            elif self.path in ('/api/jobs','/api/plans') and self.command=='POST':
                size=int(self.headers.get('Content-Length',0))
                if self.headers.get_content_type()!='application/json' or not 0<size<=LIMIT:
                    raise ValueError('执行请求的格式或大小无效。')
                body=json.loads(self.rfile.read(size))
                if not isinstance(body,dict):
                    raise ValueError('无效请求。')
                body.pop('purpose',None)
                if self.path=='/api/plans':
                    body['purpose']='plan'
                result=jobs.submit(body)
            elif self.path.startswith('/api/jobs/') and self.command in ('GET','DELETE'):
                job_id=str(uuid.UUID(self.path[len('/api/jobs/'):]))
                result=jobs.cancel(job_id) if self.command=='DELETE' else jobs.status(job_id)
            else:
                return self.reply(404,cors=True)
            self.reply(200,result,cors=True)
        except KeyError as error:
            self.reply(404,{'error':str(error)},cors=True)
        except (ValueError, TypeError, RuntimeError) as error:
            self.reply(400,{'error':str(error)},cors=True)

    do_GET=do_OPTIONS=do_POST=do_DELETE=dispatch


def main(pairing_code=None):
    parser=argparse.ArgumentParser(description='Connect a local CLI workspace to Relay.')
    parser.add_argument('--workspace',type=Path,default=Path.cwd())
    parser.add_argument('--port',type=int,default=48373)
    parser.add_argument('--site',default=SITE,help='Trusted Relay origin (HTTPS or localhost).')
    args=parser.parse_args()
    origin=urlsplit(args.site)
    if origin.scheme not in ('https','http') or not origin.hostname or origin.username or origin.password or origin.path not in ('','/') or origin.query or origin.fragment or (origin.scheme=='http' and origin.hostname not in ('127.0.0.1','localhost')):
        parser.error('Provide a trusted HTTPS origin or a localhost development origin.')
    workspace=args.workspace.expanduser().resolve(strict=True)
    if not workspace.is_dir():
        parser.error('--workspace must be a directory')
    server=ThreadingHTTPServer(('127.0.0.1',args.port),Handler)
    # A supervisor can hand over the code in memory during an idle local upgrade.
    server.secret=pairing_code or secrets.token_urlsafe(32)
    server.site=args.site.rstrip('/')
    state=Path(os.environ['LOCALAPPDATA'])/'Relay/workspaces' if os.name=='nt' else Path.home()/'.local/state/relay'
    state.mkdir(parents=True,exist_ok=True,mode=0o700)
    identity=hashlib.sha256(encode([os.path.normcase(str(workspace)),server.server_port,server.site]).encode()).hexdigest()
    server.jobs=JobStore(workspace,state/(identity+'.sqlite3'))
    print('Relay workspace: '+str(workspace),flush=True)
    print('Open http://127.0.0.1:'+str(server.server_port)+'/ to pair.',flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        with server.jobs.lock:
            for event in server.jobs.active.values():
                event.set()
        deadline=time.monotonic()+12
        while server.jobs.active and time.monotonic()<deadline:
            time.sleep(.1)
        server.server_close()


if __name__=='__main__':
    main()
