import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROJECT_ROOT, DATA_DIR, RUNTIME_DIR, STATE_DIR, resolveMetadata, downloadVideo, UserFacingError, logLine } from './douyin.mjs';

const REPORTS = path.join(DATA_DIR, 'reports');
const PYTHON = process.env.DOUYIN_PYTHON || 'python';
export const DEFAULT_MODEL = process.env.DOUYIN_WHISPER_MODEL || 'small';

function run(cmd, args, { onStdout, onStderr, timeoutMs = 30 * 60 * 1000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: PROJECT_ROOT, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env } });
    let stdout = '', stderr = '', killed = false;
    const timer = setTimeout(() => { killed = true; try { child.kill(); } catch {} }, timeoutMs);
    child.stdout.on('data', d => { const s = d.toString('utf8'); stdout += s; if (stdout.length > 4_000_000) stdout = stdout.slice(-4_000_000); if (onStdout) for (const l of s.split(/\r?\n/)) if (l.trim()) onStdout(l.trim()); });
    child.stderr.on('data', d => { const s = d.toString('utf8'); stderr = (stderr + s).slice(-12000); if (onStderr) for (const l of s.split(/\r?\n/)) if (l.trim()) onStderr(l.trim()); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => { clearTimeout(timer); if (killed) reject(new Error('process timed out after ' + timeoutMs + ' ms')); else resolve({ code, stdout, stderr }); });
  });
}

export async function extractAudio(videoPath, id, onProgress = () => {}, { force = false } = {}) {
  const out = path.join(DATA_DIR, 'audio', id + '.wav');
  if (!force) { try { if ((await fsp.stat(out)).size > 1000) return out; } catch {} }
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const tmp = out + '.tmp-' + process.pid + '.wav';
  onProgress('audio', '正在分离音轨（16 kHz 单声道 WAV）');
  const ffmpeg = path.join(RUNTIME_DIR, 'ffmpeg.exe');
  const r = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', tmp], { timeoutMs: 15 * 60 * 1000 });
  if (r.code !== 0) { try { await fsp.unlink(tmp); } catch {} throw new UserFacingError('音轨提取失败：' + (r.stderr || 'ffmpeg error').slice(-600)); }
  await fsp.rename(tmp, out);
  onProgress('audio', '音轨分离完成');
  return out;
}

async function audioStats(wavPath, id, force = false) {
  const out = path.join(REPORTS, id + '.audio.json');
  if (!force) { try { return JSON.parse(await fsp.readFile(out, 'utf8')); } catch {} }
  const r = await run(PYTHON, [path.join(RUNTIME_DIR, 'audio_stats.py'), wavPath, out], { timeoutMs: 3 * 60 * 1000 });
  if (r.code !== 0) throw new UserFacingError('声音特征计算失败：' + (r.stderr || r.stdout).slice(-800));
  return JSON.parse(await fsp.readFile(out, 'utf8'));
}

async function transcribe(wavPath, id, modelName, onProgress = () => {}, force = false, prompt = '') {
  const safeModel = modelName.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const jsonl = path.join(REPORTS, id + '.transcript.' + safeModel + '.jsonl');
  const metaOut = path.join(REPORTS, id + '.transcript.' + safeModel + '.meta.json');
  if (!force) { try { const m = JSON.parse(await fsp.readFile(metaOut, 'utf8')); const lines = (await fsp.readFile(jsonl, 'utf8')).trim().split('\n').filter(Boolean); if (m && typeof m.segments === 'number' && lines.length === m.segments) { onProgress('transcribe', '复用已缓存的口播转写'); return { meta: m, lines: lines.map(JSON.parse) }; } } catch {} }
  const maxWaitMs = Number(process.env.DOUYIN_TRANSCRIBE_TIMEOUT_MS || 45 * 60 * 1000);
  let lastReported = 0;
  const r = await run(PYTHON, [path.join(RUNTIME_DIR, 'transcribe.py'), modelName, wavPath, jsonl, metaOut], {
    timeoutMs: maxWaitMs,
    env: { DOUYIN_WHISPER_MODEL: modelName, HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com', ...(prompt ? { DOUYIN_WHISPER_PROMPT: prompt } : {}) },
    onStdout: line => {
      const m = line.match(/transcribed (\d+) segments, current ([0-9.]+)s/);
      if (m && Date.now() - lastReported > 1200) { lastReported = Date.now(); onProgress('transcribe', '正在转写口播：已识别 ' + m[1] + ' 段，约到 ' + formatTime(Number(m[2]))); }
      else if (line.startsWith('loading model') || line.startsWith('model loaded')) logLine('[transcribe]', line);
    },
    onStderr: line => logLine('[transcribe:err]', line.slice(0, 500))
  });
  if (r.code !== 0) {
    const hint = /Connection|timed out|Max retries|Could not resolve|offline|LocalEntryNotFound/i.test(r.stderr) ? '（语音模型下载/加载失败，请检查网络或 DOUYIN_WHISPER_MODEL 设置）' : '';
    throw new UserFacingError('口播转写失败' + hint + '：' + (r.stderr || r.stdout).slice(-900));
  }
  const m = JSON.parse(await fsp.readFile(metaOut, 'utf8'));
  const lines = (await fsp.readFile(jsonl, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { meta: m, lines };
}

function formatTime(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h > 0 ? [h, String(m).padStart(2, '0'), String(s).padStart(2, '0')].join(':') : [String(m).padStart(2, '0'), String(s).padStart(2, '0')].join(':');
}

function safeNum(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
function fmtInt(v) { return typeof v === 'number' && Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '未公开/未返回'; }

function cleanChars(text) { return Array.from(String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')); }

function assessTranscript(segments) {
  return segments.map(seg => {
    const chars = cleanChars(seg.text);
    const dur = Math.max(0.01, seg.end - seg.start);
    const rate = chars.length / (dur / 60);
    const warnings = [];
    if (typeof seg.avg_logprob === 'number' && seg.avg_logprob < -0.45) warnings.push('声学置信度偏低');
    if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob > 0.3) warnings.push('模型判定可能不是清晰语音');
    if (typeof seg.compression_ratio === 'number' && seg.compression_ratio > 2.4) warnings.push('文本重复压缩比异常');
    if (dur >= 10 && rate < 40 && chars.length > 0) warnings.push('时段很长但识别出的字很少');
    const compact = chars.join('');
    if (compact.length >= 8 && /(.{1,4})\1{2,}/u.test(compact)) warnings.push('出现异常重复模式');
    return { ...seg, chars: chars.length, char_rate_per_minute: +rate.toFixed(1), reliability: warnings.length ? 'low' : 'normal', warnings };
  });
}

function derive(audio, transcription) {
  const lines = transcription.segments;
  const reliable = lines.filter(x => x.reliability !== 'low');
  const low = lines.filter(x => x.reliability === 'low').map(x => x.index);
  const spokenChars = reliable.reduce((sum, x) => sum + (x.chars ?? cleanChars(x.text).length), 0);
  const segSeconds = reliable.reduce((a, x) => a + Math.max(0, x.end - x.start), 0);
  const dur = transcription.duration_seconds || audio.duration_seconds || 0;
  const hasReliable = reliable.length > 0;
  return {
    spoken_chars_approx: spokenChars,
    overall_chars_per_minute: hasReliable && dur > 0 ? +(spokenChars / (dur / 60)).toFixed(1) : null,
    speech_segment_seconds_sum: +segSeconds.toFixed(1),
    speech_active_chars_per_minute: hasReliable && segSeconds > 0 ? +(spokenChars / (segSeconds / 60)).toFixed(1) : null,
    low_confidence_segment_indices: low,
    reliable_segment_count: reliable.length,
    note: hasReliable ? '字数与语速仅统计通过可靠性筛查的段落，是粗略估算；段落时长包含停顿/气口，不是声学音素对齐。' + (low.length ? ' 另有 ' + low.length + ' 段低置信输出未计入、不可作为原话引用。' : '') : '没有通过可靠性筛查的转写，不估算口播字数或语速。'
  };
}

export function renderReport(report) {
  const m = report.meta, a = report.audio, t = report.transcription, d = report.derived;
  const out = [];
  out.push('# 抖音视频实测分析报告');
  out.push('');
  out.push('> 以下内容由本地连接器根据真实视频文件计算。元数据来自抖音公开分享页；文字为 ASR 自动识别，可能有同音字、专有名词、英文或节拍口令误识别；声音指标是信号测量，不等同于人工听感、情绪判断或音乐识别。');
  out.push('');
  out.push('## 一、视频与公开数据');
  out.push('- 视频 ID：' + m.video_id);
  out.push('- 标题/文案：' + m.title);
  out.push('- 作者：' + (m.author.nickname || '未知') + (m.author.douyin_id ? '（抖音号 ' + m.author.douyin_id + '）' : ''));
  out.push('- 发布时间：' + (m.published_at || '未知'));
  out.push('- 时长：' + (m.duration_seconds != null ? m.duration_seconds + ' 秒（' + formatTime(m.duration_seconds) + '）' : '未知') + (m.resolution ? '；画面分辨率 ' + m.resolution : ''));
  const s = m.public_stats;
  out.push('- 公开互动数据（抓取时点）：点赞 ' + fmtInt(s.likes) + '；评论 ' + fmtInt(s.comments) + '；分享 ' + fmtInt(s.shares) + '；收藏 ' + fmtInt(s.favorites) + '；播放 ' + fmtInt(s.plays));
  if (s.plays == null) out.push('  - 说明：抖音公开页未给出播放量，因此记为未公开，不估算。');
  if (m.hashtags?.length) out.push('- 话题标签：' + m.hashtags.map(x => '#' + x).join(' '));
  if (m.music) out.push('- 页面标注的音乐：' + m.music.title + (m.music.author ? ' — ' + m.music.author : '') + (m.music.duration_seconds != null ? '；曲目时长信息 ' + m.music.duration_seconds + ' 秒' : '') + '（这是页面标注，不是听歌识曲结论）');
  out.push('');
  out.push('## 二、声音/音频特征（对视频实际音轨测量）');
  out.push('- 数字混音整体 RMS：' + a.overall_rms_dbfs + ' dBFS；采样峰值：' + a.peak_dbfs + ' dBFS；削波样本：' + a.clipped_samples + ' 个');
  out.push('- 活跃帧响度分布（20 ms RMS 的第 10/50/95 百分位）：' + a.active_frame_rms_dbfs_p10 + ' / ' + a.active_frame_rms_dbfs_p50 + ' / ' + a.active_frame_rms_dbfs_p95 + ' dBFS；动态范围（P95−P10）：' + a.active_dynamic_range_db + ' dB');
  out.push('- 低于 ' + a.silence_threshold_dbfs + ' dBFS 的静音帧占比：' + (a.silent_ratio * 100).toFixed(1) + '%（约 ' + a.silent_seconds + ' 秒）；≥0.25 秒的静音间隙：' + a.pause_count_ge_0_25s + ' 处；最长连续静音：' + a.longest_silent_gap_seconds + ' 秒');
  out.push('- 频谱质心均值：' + a.spectral_centroid_hz_mean + ' Hz；过零率均值：' + a.zero_crossing_rate + '（仅作音色偏亮/高频占比的粗略信号描述）');
  out.push('- 解读边界：这是人声、音乐、音效混合后的整条音轨，不能把响度直接当作说话音量，也不能仅凭这些数值确定说话人情绪、性别、年龄、BGM 名称或分离出每个音源。' + a.notes);
  out.push('');
  const allSegs = t.segments || [];
  const reliable = allSegs.filter(x => x.reliability !== 'low');
  const low = allSegs.filter(x => x.reliability === 'low');
  out.push('## 三、语音/人声内容（ASR 逐段转写）');
  out.push('- 模型：faster-whisper ' + t.model + '（本地 CPU）；识别语种：' + t.language + '（语言置信度 ' + (t.language_probability != null ? (t.language_probability * 100).toFixed(1) + '%' : '未知') + '）；ASR 原始输出 ' + allSegs.length + ' 段，其中通过可靠性筛查 ' + reliable.length + ' 段、低置信 ' + low.length + ' 段。语言置信度不等于逐字准确率。');
  if (reliable.length) out.push('- 可靠段落字数（去标点空格）：约 ' + d.spoken_chars_approx + ' 字；按全片时长约 ' + d.overall_chars_per_minute + ' 字/分钟；按可靠段落时长估算约 ' + d.speech_active_chars_per_minute + ' 字/分钟。' + d.note);
  else out.push('- ' + d.note);
  out.push('- 以下是视频实际音轨的自动识别结果，未做内容改写。它可能包含口播、对白，也可能误识别背景歌曲/吟唱/气口；ASR 无法可靠区分说话与歌唱。引用原话前应回看对应时间片段。');
  out.push('');
  if (reliable.length) { out.push('### 通过可靠性筛查的带时间戳转写'); for (const seg of reliable) out.push('[' + formatTime(seg.start) + '–' + formatTime(seg.end) + '] ' + seg.text); }
  else if (allSegs.length) out.push('（未获得可靠的口播转写：ASR 只给出低置信/疑似误识别片段，常见于背景歌曲、吟唱、音乐盖过说话或没有清晰口播。不能把这些片段当作视频说过的话。）');
  else out.push('（未识别到语音。可能是纯音乐/无人声，或 ASR 未能检出。）');
  if (low.length) {
    out.push(''); out.push('### 低置信或疑似误识别片段（禁止引用为原话）');
    for (const seg of low) out.push('[' + formatTime(seg.start) + '–' + formatTime(seg.end) + '] ' + seg.text + '  ← ' + seg.warnings.join('；'));
  }
  out.push('');
  out.push('## 四、给豆包的使用提示');
  out.push('- 回答“说了什么/某动作怎么讲”时，只把通过可靠性筛查的转写当作可引用线索，先引用对应时间戳原文再解释；低置信列表的内容不得当作原话，若用户要求核对那些片段，要直说当前 ASR 不可靠并建议回看，禁止猜测补全。');
  out.push('- 即使是通过筛查的段落也只是机器转写：同音字、英文、数字、节拍口令仍可能误识别；回答时要保留这一不确定性，不能声称看到了画面口型或人工逐帧核实。');
  out.push('- 回答“数据”时区分公开互动数据、页面标注和本地测量；播放量未公开、评论内容未抓取、观看/完播等创作者后台数据不可得。');
  out.push('- 回答“声音”时区分可测的响度/静音/语速与不可靠的听感结论；此报告未做说话人分离、情绪识别、听歌识曲，也未分析画面动作。');
  return out.join('\n');
}

export async function analyzeDouyin(input, { forceRefresh = false } = {}, onProgress = () => {}) {
  await fsp.mkdir(REPORTS, { recursive: true });
  const started = Date.now();
  const { meta, downloadCandidates } = await resolveMetadata(input, onProgress);
  const id = meta.video_id;
  const model = process.env.DOUYIN_WHISPER_MODEL || DEFAULT_MODEL;
  const reportPath = path.join(REPORTS, id + '.report.json');
  if (!forceRefresh) {
    try {
      const cached = JSON.parse(await fsp.readFile(reportPath, 'utf8'));
      if (cached?.schema_version === 2 && cached?.meta?.video_id === id && cached?.transcription?.model === model && Array.isArray(cached?.transcription?.segments)) {
        onProgress('cached', '命中已完成的实测报告缓存');
        return { report: cached, markdown: renderReport(cached), cached: true };
      }
    } catch {}
  }
  logLine('[job]', 'metadata resolved', id, 'duration', meta.duration_seconds);
  const dl = await downloadVideo(meta, downloadCandidates, onProgress, { force: forceRefresh });
  const wav = await extractAudio(dl.file, id, onProgress, { force: forceRefresh });
  onProgress('audio_stats', '正在计算声音特征');
  const audio = await audioStats(wav, id, forceRefresh);
  onProgress('transcribe', '正在准备本地语音转写模型：' + model);
  const titleHint = String(meta.title || '').replace(/[\r\n`]+/g, ' ').slice(0, 180);
  const prompt = String(process.env.DOUYIN_WHISPER_PROMPT || ('以下是抖音博主' + (meta.author?.nickname || '') + '发布的视频《' + titleHint + '》中的普通话口播，请用简体中文准确转写，保留英文术语、数字和节拍口令。')).slice(0, 600);
  const tr = await transcribe(wav, id, model, onProgress, forceRefresh, prompt);
  const transcription = { ...tr.meta, raw_segments: tr.lines.length, segments: assessTranscript(tr.lines) };
  const derived = derive(audio, transcription);
  const report = { schema_version: 2, generated_at: new Date().toISOString(), elapsed_seconds: +((Date.now() - started) / 1000).toFixed(1), meta, audio, transcription, derived };
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  const markdown = renderReport(report);
  await fsp.writeFile(path.join(REPORTS, id + '.report.md'), markdown, 'utf8');
  logLine('[job]', 'complete', id, 'elapsed_s', report.elapsed_seconds, 'segments', transcription.segments.length);
  return { report, markdown, cached: false };
}
