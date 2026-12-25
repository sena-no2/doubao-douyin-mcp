#!/usr/bin/env node
// Local stdio MCP server: 豆包 · 抖音视频分析
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { analyzeDouyin } from './lib/analyze.mjs';
import { logLine, UserFacingError } from './lib/douyin.mjs';

const SERVER = { name: 'doubao-douyin', version: '1.0.0' };
const jobs = new Map();
const pendingWrites = [];

function send(msg) {
  try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch (e) { logLine('[send:err]', String(e)); }
}
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

const TOOLS = [
  {
    name: 'douyin_analyze_video',
    description: '分析一条公开的抖音视频。输入抖音分享链接、分享口令（可含整段文字和一个链接）或视频 ID。工具会真实下载视频、读取公开互动数据、提取音轨、本地语音转写带时间戳的口播、测量响度/静音/语速等声音特征。耗时可能几十秒到数分钟：若返回 status=pending，必须继续调用 douyin_get_analysis(job_id) 等待完成。只要用户发了抖音链接并问视频内容、口播原话、逐段时间、讲了什么、音频/声音/数据，就应调用本工具，不要因为自己不能直接打开抖音而拒绝。',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: '抖音分享链接、包含链接的分享文案，或 15–25 位数字视频 ID' }, wait_seconds: { type: 'integer', minimum: 0, maximum: 25, description: '本次最多等待多少秒，默认 15。' } }, required: ['url'] },
    annotations: { title: '抖音视频实测分析', readOnlyHint: false, openWorldHint: true }
  },
  {
    name: 'douyin_get_analysis',
    description: '查询 douyin_analyze_video 启动的分析任务。若仍在处理，会等待至多 wait_seconds 秒；完成后返回同一份完整实测报告。若 status=pending，继续用同一个 job_id 调用本工具，直到 completed 或 failed。不要只凭 pending 状态作答或编造视频内容。',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string', description: 'douyin_analyze_video 返回的任务 ID' }, wait_seconds: { type: 'integer', minimum: 0, maximum: 25, description: '本次最多等待多少秒，默认 20。' } }, required: ['job_id'] },
    annotations: { title: '获取抖音分析结果', readOnlyHint: true, openWorldHint: false }
  }
];

function progressText(job) {
  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
  return '已用时约 ' + elapsed + ' 秒；当前阶段：' + job.progress.stage + ' — ' + job.progress.message;
}
function pendingResult(job) {
  return { content: [{ type: 'text', text: JSON.stringify({ status: 'pending', job_id: job.id, video_id: job.videoId || null, progress: job.progress, message: progressText(job) + '。请继续调用 douyin_get_analysis(job_id="' + job.id + '", wait_seconds=20) 获取结果。' }, null, 2) }] };
}
function completedResult(job) {
  return { content: [{ type: 'text', text: job.markdown }] };
}
function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: '分析失败：' + message }] };
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function startJob(url, waitSeconds) {
  const id = 'dy-' + randomUUID().slice(0, 8);
  const job = { id, startedAt: Date.now(), progress: { stage: 'queued', message: '排队准备分析', updatedAt: Date.now() }, done: false };
  job.promise = analyzeDouyin(url, {}, (stage, message) => { job.progress = { stage, message, updatedAt: Date.now() }; job.videoId = job.videoId || null; logLine('[progress]', id, stage, message); })
    .then(r => { job.done = true; job.ok = true; job.markdown = r.markdown; job.report = r.report; job.videoId = r.report.meta.video_id; job.progress = { stage: 'completed', message: '分析完成', updatedAt: Date.now() }; logLine('[job:done]', id, job.videoId, 'cached', r.cached); })
    .catch(e => { job.done = true; job.ok = false; job.error = (e instanceof UserFacingError ? e.message : (e?.message || String(e))); job.progress = { stage: 'failed', message: job.error, updatedAt: Date.now() }; logLine('[job:failed]', id, job.error.slice(0, 500)); });
  jobs.set(id, job);
  return job;
}

async function waitResult(job, waitSeconds) {
  const ms = Math.max(0, Math.min(25, Number.isFinite(waitSeconds) ? waitSeconds : 15)) * 1000;
  if (!job.done && ms > 0) await Promise.race([job.promise, sleep(ms)]);
  if (!job.done) return pendingResult(job);
  if (job.ok) return completedResult(job);
  return errorResult(job.error || '未知错误');
}

async function callTool(name, args) {
  args = args || {};
  if (name === 'douyin_analyze_video') {
    const url = args.url || args.link || args.input || args.share_text;
    if (typeof url !== 'string' || !url.trim()) return errorResult('缺少 url 参数，请提供抖音分享链接或视频 ID。');
    const wait = args.wait_seconds === undefined ? 15 : Number(args.wait_seconds);
    const job = startJob(url, wait); logLine('[tool]', 'douyin_analyze_video', job.id, 'url_len', url.length);
    return waitResult(job, wait);
  }
  if (name === 'douyin_get_analysis') {
    const id = String(args.job_id || '').trim();
    if (!id) return errorResult('缺少 job_id 参数。');
    const job = jobs.get(id);
    if (!job) return errorResult('找不到任务 ' + id + '（服务可能已重启）。请重新调用 douyin_analyze_video 分析原链接。');
    const wait = args.wait_seconds === undefined ? 20 : Number(args.wait_seconds);
    logLine('[tool]', 'douyin_get_analysis', id, 'wait', wait, 'done', job.done);
    return waitResult(job, wait);
  }
  return errorResult('未知工具：' + name);
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (method === 'initialize') {
    logLine('[rpc]', 'initialize', params?.clientInfo?.name || 'unknown');
    return reply(id, { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: '当用户给出抖音链接并希望分析视频内容、口播原话、声音或数据时，先调用 douyin_analyze_video；若 pending 就持续用同一 job_id 调用 douyin_get_analysis。最终只根据 completed 报告作答并标注时间戳、ASR 不确定性及数据边界。' });
  }
  if (isNotification) return; // notifications/initialized, notifications/cancelled ...
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') { logLine('[rpc]', 'tools/list'); return reply(id, { tools: TOOLS }); }
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments || {});
      return reply(id, result);
    } catch (e) { logLine('[tool:exception]', String(e?.stack || e).slice(0, 1000)); return reply(id, errorResult(e?.message || String(e))); }
  }
  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'prompts/list') return reply(id, { prompts: [] });
  if (!isNotification) fail(id, -32601, 'Method not found: ' + method);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch (e) { logLine('[rpc:bad-json]', line.slice(0, 100)); fail(null, -32700, 'Parse error'); continue; }
    Promise.resolve(handle(msg)).catch(e => { logLine('[rpc:exception]', String(e?.stack || e).slice(0, 1200)); if (msg && msg.id !== undefined) fail(msg.id, -32603, 'Internal error'); });
  }
});
process.stdin.on('end', () => { logLine('[server]', 'stdin ended'); setTimeout(() => process.exit(0), 200).unref(); });
process.on('uncaughtException', e => logLine('[uncaught]', String(e?.stack || e).slice(0, 1500)));
process.on('unhandledRejection', e => logLine('[unhandled]', String(e?.stack || e).slice(0, 1500)));
logLine('[server]', 'started pid', process.pid);
