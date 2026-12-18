import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/main.js';
import { HithinkClient } from '../src/market/hithink.js';

export const end = '2026-12-18';
export const time = (date,clock='15:10') => Date.parse(date+'T'+clock+':00+08:00');

/** 真实 HTTP 与三个隔离库，所有外部请求由测试显式提供。 */
export async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(),'finsoft-intel-'));
  let now = time(end);
  const client = new HithinkClient({ now:() => now, fetchImpl:async () => { throw new Error('offline'); } });
  const app = await startApp({ root, port:0, autoSchedule:false, autoDailyReview:false, marketMode:'sandbox',
    dataEngine:'legacy', collectorFactory:() => ({ now:() => now,hithinkClient:client,marketMode:'sandbox',
      resetHithinkClient:() => client.reset() }), screenerFetch:async () => { throw new Error('offline'); },...options });
  t.after(async () => { await app.close(); await rm(root,{ force:true,recursive:true }); });
  const headers = { Origin:app.origin,'Content-Type':'application/json' };
  const get = path => fetch(app.origin+path,{headers});
  const post = (path,input) => fetch(app.origin+path,{ method:'POST',headers,body:JSON.stringify(input) });
  const login = await post('/api/session',{ token:app.launchUrl.split('#session=')[1] });
  headers.Authorization = 'Bearer '+(await login.json()).session;
  return { ...app,root,client,headers,get,post,clock:() => now,setTime:v => { now = v; } };
}

export function pulse(date, overrides = {}) {
  return { tradeDate:date,domain:'sandbox',totalAmountYi:100,upCount:2000,downCount:1000,flatCount:1,
    upRatio:66.67,breadthEstimated:false,coverageScope:'sh_sz',marketScore:60,scoreConfigVersion:'v1',
    hmmState:'range',shClose:3000,shPctChange:1,finalized:true,sourceVerified:true,capturedAt:time(date),
    observedAt:time(date,'15:00'),historyRevision:1,...overrides };
}
