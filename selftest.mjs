#!/usr/bin/env node
// Standalone connector smoke test: speaks MCP to server.mjs exactly like a client would.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2];
if (!url) { console.error('用法: node selftest.mjs "<抖音链接或视频ID>" [输出报告.md]'); process.exit(2); }
const outFile = process.argv[3];
const child = spawn(process.execPath, [path.join(here, 'server.mjs')], { cwd: here, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', nextId = 1; const waiting = new Map();
child.stderr.on('data', d => process.stderr.write(d));
child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; } if (m.id && waiting.has(m.id)) { const { resolve } = waiting.get(m.id); waiting.delete(m.id); resolve(m); } } });
function rpc(method, params, notify = false) { const id = nextId++; const msg = { jsonrpc: '2.0', method, params }; if (!notify) msg.id = id; child.stdin.write(JSON.stringify(msg) + '\n'); if (notify) return Promise.resolve(); return new Promise((resolve, reject) => { waiting.set(id, { resolve }); setTimeout(() => reject(new Error('RPC timeout: ' + method)), 20 * 60 * 1000).unref(); }); }
try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'doubao-douyin-selftest', version: '1.0.0' } });
  console.log('初始化:', init.result.serverInfo.name, init.result.serverInfo.version);
  await rpc('notifications/initialized', {}, true);
  const tl = await rpc('tools/list', {});
  console.log('工具:', tl.result.tools.map(t => t.name).join(', '));
  let started = Date.now(); let res = await rpc('tools/call', { name: 'douyin_analyze_video', arguments: { url, wait_seconds: 2 } });
  let txt = res.result.content[0].text; let rounds = 0;
  while (res.result && !res.result.isError && txt.includes('"status": "pending"')) {
    const p = JSON.parse(txt); console.log('[' + Math.round((Date.now() - started) / 1000) + 's]', p.message);
    res = await rpc('tools/call', { name: 'douyin_get_analysis', arguments: { job_id: p.job_id, wait_seconds: 20 } });
    txt = res.result.content[0].text; rounds++; if (rounds > 150) throw new Error('too many polls');
  }
  if (!res.result || res.result.isError) throw new Error(txt);
  console.log('完成，用时 ' + Math.round((Date.now() - started) / 1000) + ' 秒，报告 '+ txt.length +' 字符');
  if (outFile) fs.writeFileSync(outFile, txt, 'utf8');
  console.log(txt.split('\n').slice(0, 18).join('\n'));
} catch (e) { console.error('SELFTEST_FAILED', e.message); process.exitCode = 1; }
finally { child.stdin.end(); setTimeout(() => { try { child.kill(); } catch {} }, 100); }
