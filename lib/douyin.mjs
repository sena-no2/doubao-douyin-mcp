import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(PROJECT_ROOT, 'data');
export const RUNTIME_DIR = path.join(PROJECT_ROOT, 'runtime');
export const STATE_DIR = path.join(PROJECT_ROOT, 'state');

const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const UA_DOWNLOAD = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class UserFacingError extends Error {}

export function logLine(...parts) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const line = new Date().toISOString() + ' ' + parts.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join(' ') + '\n';
    fs.appendFileSync(path.join(STATE_DIR, 'server.log'), line, 'utf8');
  } catch {}
}

function pickNumber(...vals) {
  for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

export function extractDouyinInput(text) {
  if (typeof text !== 'string' || !text.trim()) throw new UserFacingError('请提供抖音分享链接、分享口令或视频链接。');
  const input = text.trim();
  if (/^\d{15,25}$/.test(input)) return { kind: 'id', id: input };
  const m = input.match(/https?:\/\/[A-Za-z0-9\-._~:\/?#\[\]@!$&'()*+,;=%]+/);
  if (!m) throw new UserFacingError('没有在输入里找到 http(s) 链接，也没有找到纯数字视频 ID。');
  let candidate = m[0].replace(/[)，。！？、；：\]}>'"]+$/u, '');
  let u;
  try { u = new URL(candidate); } catch { throw new UserFacingError('抖音链接格式无法识别。'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new UserFacingError('只支持 http(s) 抖音链接。');
  const host = u.hostname.toLowerCase();
  const okHosts = ['douyin.com', 'iesdouyin.com', 'amemv.com'];
  if (!okHosts.some(h => host === h || host.endsWith('.' + h))) throw new UserFacingError('为保护本机网络，只接受抖音域名的链接。');
  return { kind: 'url', url: u.toString() };
}

function idFromText(s) {
  if (!s) return null;
  const pats = [
    /\/video\/(\d{15,25})/,
    /\/share\/video\/(\d{15,25})/,
    /[?&](?:modal_id|aweme_id|vid|video_id)=(\d{15,25})/,
    /"aweme_id"\s*:\s*"(\d{15,25})"/,
    /"itemId"\s*:\s*"(\d{15,25})"/
  ];
  for (const re of pats) { const m = String(s).match(re); if (m) return m[1]; }
  return null;
}

export async function resolveMetadata(input, onProgress = () => {}) {
  const parsed = extractDouyinInput(input);
  let videoId = null;
  if (parsed.kind === 'id') videoId = parsed.id;
  else {
    videoId = idFromText(parsed.url);
    if (!videoId) {
      onProgress('resolve', '正在解析抖音短链接');
      let r;
      try {
        r = await fetch(parsed.url, { redirect: 'follow', headers: { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(20000) });
      } catch (e) { throw new UserFacingError('抖音短链接解析失败：' + (e?.message || e)); }
      videoId = idFromText(r.url);
      if (!videoId) {
        const body = await r.text().catch(() => '');
        videoId = idFromText(body);
        if (!videoId && body.includes('_ROUTER_DATA')) {
          const mm = body.match(/window\._ROUTER_DATA\s*=\s*(\{.*?\})(?:;?\s*<\/script>)/s);
          if (mm) { try { const j = JSON.parse(mm[1]); for (const v of Object.values(j.loaderData || {})) { const it = v?.videoInfoRes?.item_list?.[0]; if (it?.aweme_id) { videoId = String(it.aweme_id); break; } } } catch {} }
        }
      }
      if (!videoId) throw new UserFacingError('这个短链接没有解析出视频 ID；它可能已失效、是直播/用户主页，或需要登录。');
    }
  }
  const shareUrl = 'https://www.iesdouyin.com/share/video/' + videoId + '/';
  onProgress('metadata', '正在读取抖音公开页面');
  let res, text;
  try {
    res = await fetch(shareUrl, { headers: { 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    text = await res.text();
  } catch (e) { throw new UserFacingError('读取抖音视频页面失败：' + (e?.message || e)); }
  if (!res.ok) throw new UserFacingError('抖音视频页面返回 HTTP ' + res.status + '。');
  const m = text.match(/window\._ROUTER_DATA\s*=\s*(\{.*?\})(?:;?\s*<\/script>)/s);
  if (!m) throw new UserFacingError('抖音页面里没有找到公开视频数据（可能链接失效、作品受限或页面改版）。');
  let root; try { root = JSON.parse(m[1]); } catch (e) { throw new UserFacingError('抖音页面数据结构变化，无法解析视频信息。'); }
  let videoInfoRes = null;
  for (const v of Object.values(root.loaderData || {})) if (v?.videoInfoRes) { videoInfoRes = v.videoInfoRes; break; }
  if (!videoInfoRes) throw new UserFacingError('抖音页面没有返回视频信息。');
  const item = videoInfoRes.item_list?.[0];
  if (!item) {
    const why = videoInfoRes.filter_list?.map(x => x.detail_msg || x.filter_reason).filter(Boolean).join('；') || '作品可能已删除、设为私密或仅好友可见';
    throw new UserFacingError('无法取得这个视频：' + why);
  }
  const video = item.video || {};
  if (!video.play_addr?.url_list?.length) throw new UserFacingError('该作品没有可下载的视频流（可能是图文作品或受限视频），当前工具只分析普通视频。');
  const stats = item.statistics || {};
  const author = item.author || {};
  const music = item.music || {};
  const ct = pickNumber(item.create_time);
  let publishedAt = null;
  if (ct) publishedAt = new Date((ct + 8 * 3600) * 1000).toISOString().replace('Z', '+08:00');
  const hashtags = Array.isArray(item.text_extra) ? item.text_extra.map(x => x?.hashtag_name).filter(Boolean) : [...String(item.desc || '').matchAll(/#([^\s#]+)/g)].map(x => x[1]);
  const normalized = {
    video_id: String(item.aweme_id || videoId),
    source_url: shareUrl,
    title: String(item.desc || '').trim() || '（无标题）',
    author: { nickname: author.nickname || null, douyin_id: author.unique_id || author.short_id || null, signature: author.signature || null },
    published_at: publishedAt,
    duration_seconds: typeof video.duration === 'number' ? +(video.duration / 1000).toFixed(2) : null,
    resolution: video.width && video.height ? video.width + '×' + video.height : null,
    hashtags,
    music: music.title ? { title: music.title, author: music.author || null, duration_seconds: pickNumber(music.duration) ?? null } : null,
    public_stats: {
      likes: pickNumber(stats.digg_count), comments: pickNumber(stats.comment_count), shares: pickNumber(stats.share_count), favorites: pickNumber(stats.collect_count),
      plays: (typeof stats.play_count === 'number' && stats.play_count > 0) ? stats.play_count : null
    }
  };
  const playUrl = video.play_addr.url_list[0];
  const candidates = [];
  if (playUrl.includes('/playwm/')) candidates.push(playUrl.replace('/playwm/', '/play/'));
  candidates.push(playUrl);
  return { meta: normalized, downloadCandidates: [...new Set(candidates)] };
}

export async function downloadVideo(meta, candidates, onProgress = () => {}, { force = false } = {}) {
  const dir = path.join(DATA_DIR, 'videos');
  await fsp.mkdir(dir, { recursive: true });
  const final = path.join(dir, meta.video_id + '.mp4');
  if (!force) { try { const st = await fsp.stat(final); if (st.size > 200000) { onProgress('download', '复用已缓存视频'); return { file: final, cached: true }; } } catch {} }
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const tmp = final + '.part-' + process.pid + '-' + Date.now();
    try {
      onProgress('download', i === 0 ? '正在下载视频（优先尝试无水印版本）' : '正在改用备用视频地址下载');
      const res = await fetch(candidates[i], { headers: { 'User-Agent': UA_DOWNLOAD, 'Referer': 'https://www.douyin.com/' }, redirect: 'follow', signal: AbortSignal.timeout(15 * 60 * 1000) });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length') || 0);
      const out = fs.createWriteStream(tmp);
      let got = 0, last = Date.now();
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await once(out, 'drain');
        got += chunk.length;
        if (Date.now() - last > 1500) { last = Date.now(); onProgress('download', total ? ('正在下载视频 ' + Math.min(99, Math.round(got * 100 / total)) + '%') : ('已下载 ' + (got / 1048576).toFixed(1) + ' MB')); }
      }
      await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
      if (got < 200000) throw new Error('下载文件过小：' + got + ' 字节');
      const fd = await fsp.open(tmp, 'r'); const head = Buffer.alloc(12); await fd.read(head, 0, 12, 0); await fd.close();
      if (head.indexOf(Buffer.from('ftyp')) < 0) throw new Error('返回内容不是有效的 MP4 视频');
      if (force) { try { await fsp.unlink(final); } catch {} }
      await fsp.rename(tmp, final);
      onProgress('download', '视频下载完成');
      return { file: final, cached: false, bytes: got };
    } catch (e) {
      lastErr = e; try { await fsp.unlink(tmp); } catch {}
    }
  }
  throw new UserFacingError('视频下载失败：' + (lastErr?.message || '未知错误'));
}
