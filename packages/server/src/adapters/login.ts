import type { LoginStatus } from './types.js';

export const loginOk = (summary:string,detail:string):LoginStatus=>({status:'ok',summary,detail});
export const loginFail = (summary:string,fix:{text:string;command:string},detail:string):LoginStatus=>({status:'fail',summary,fix,detail});
