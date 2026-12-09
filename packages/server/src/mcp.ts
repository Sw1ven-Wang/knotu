import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { toolClient } from './agent-tools.js';

export async function serveMcp(path: string) {
  const call=toolClient(path);
  const server=new Server({name:'weave',version:'0.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:(await call({action:'list'})).tools??[]}));
  server.setRequestHandler(CallToolRequestSchema,async({params})=>{
    try {
      const result=await call({action:'call',name:params.name,arguments:params.arguments??{}});
      return {content:[{type:'text',text:JSON.stringify(result)}],isError:Boolean(result.error)};
    } catch(error) {
      return {content:[{type:'text',text:error instanceof Error?error.message:String(error)}],isError:true};
    }
  });
  await server.connect(new StdioServerTransport());
}
