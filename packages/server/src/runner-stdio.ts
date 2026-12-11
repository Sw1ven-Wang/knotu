import type { Readable, Writable } from 'node:stream';

const limit=9*1024*1024;
const backlog=5*limit;

export type StdioRecord=Record<string,unknown>&{type:string};
export class StdioLink {
  private readonly header=Buffer.alloc(4);
  private offset=0;
  private body?:Buffer;
  private closed=false;

  constructor(private readonly output:Writable,input:Readable,
    private readonly receive:(record:StdioRecord)=>void,private readonly disconnected:()=>void){
    input.on('data',(chunk:Buffer)=>{
      try{this.read(chunk);}catch{this.close();}
    });
    input.once('end',()=>this.close());
    input.once('error',()=>this.close());
    output.once('error',()=>this.close());
  }
  send(record:StdioRecord){
    if(this.closed)throw Error('Runner 控制通道已断开。');
    const body=Buffer.from(JSON.stringify(record));
    if(body.length>limit||this.output.writableLength+body.length>backlog){
      this.close();
      throw Error('Runner 控制通道超出传输上限。');
    }
    const header=Buffer.allocUnsafe(4);
    header.writeUInt32BE(body.length);
    this.output.write(Buffer.concat([header,body]));
  }
  close(){
    if(this.closed)return;
    this.closed=true;
    this.output.end();
    this.disconnected();
  }
  private read(chunk:Buffer){
    while(chunk.length&&!this.closed){
      const target=this.body??this.header;
      const written=chunk.copy(target,this.offset);
      this.offset+=written;
      chunk=chunk.subarray(written);
      if(this.offset!==target.length)continue;
      this.offset=0;
      if(!this.body){
        const size=this.header.readUInt32BE();
        if(!size||size>limit)throw Error('Runner stdio 帧大小无效。');
        this.body=Buffer.allocUnsafe(size);
      }else{
        this.body=undefined;
        const record=JSON.parse(target.toString('utf8'));
        if(!record||typeof record!=='object'||Array.isArray(record)||typeof record.type!=='string')
          throw Error('Runner stdio 帧无效。');
        this.receive(record);
      }
    }
  }
}

export const runnerCapabilities=['turns','tools','process-ack','cleanup-ack','local-recovery','output-credit'] as const;
export const runnerCredits=4;

// Startup inherits only process discovery, locale, temporary storage and platform paths.
// Provider secrets are exchanged by reference. Native local login uses the authorized HOME.
const baseKeys=['PATH','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','SystemRoot','WINDIR','COMSPEC','PATHEXT',
  'TEMP','TMP','TMPDIR','LANG','LANGUAGE','LC_ALL','LC_CTYPE','TZ','TERM','XDG_CONFIG_HOME','XDG_CACHE_HOME',
  'XDG_DATA_HOME','XDG_STATE_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR',
  'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','ALL_PROXY','NODE_EXTRA_CA_CERTS','SSL_CERT_FILE'];
const fixtureKeys=['FAKE_CLI_SESSION_ROOT','FAKE_DEEP','FAKE_PROBE_LOGIN_EXIT_ZERO','FAKE_PLANNING_REPAIR_GATE','FAKE_RUNNER_BEFORE_READY','FAKE_RUNNER_TOOL_REPLY','FAKE_RUNNER_CLEANUP'];
const fakeCliKeys=['KNOTU_TEST_CLI_CODEX','KNOTU_TEST_CLI_CLAUDE','KNOTU_TEST_CLI_ANTIGRAVITY'];
export function runnerEnvironment(source:NodeJS.ProcessEnv,extra:readonly string[]=[]){
  const test=source.NODE_ENV==='test';
  const hasFake=Object.keys(source).some(key=>key.startsWith('KNOTU_TEST_CLI_'));
  if((source.VITEST||hasFake)&&!test||test&&!fakeCliKeys.some(key=>source[key]))
    throw Error('测试 Runner 必须设置 NODE_ENV=test 并显式提供假 CLI。');
  const allowed=new Set((test?[...baseKeys,...fakeCliKeys,...fixtureKeys]:baseKeys).map(key=>key.toUpperCase()));
  for(const name of extra){
    if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)||/^(?:NODE_OPTIONS$|NODE_PATH$|NODE_ENV$|LD_|DYLD_|VITEST|KNOTU_TEST_)/i.test(name))
      throw Error('Runner 环境变量名称无效或保留：'+name);
    allowed.add(name.toUpperCase());
  }
  return {...Object.fromEntries(Object.entries(source).filter(([key,value])=>value!==undefined&&allowed.has(key.toUpperCase()))),
    ...(test?{NODE_ENV:'test'}:{})};
}
