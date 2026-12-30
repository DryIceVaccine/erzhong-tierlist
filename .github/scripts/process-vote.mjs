import fs from 'node:fs';
import crypto from 'node:crypto';

const token = process.env.GH_TOKEN;
const repoFull = process.env.REPO;
const issueNumber = Number(process.env.ISSUE_NUMBER);
if (!token || !repoFull || !issueNumber) {
  console.error('missing env');
  process.exit(1);
}
const [owner, repo] = repoFull.split('/');
const API = 'https://api.github.com';
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'erzhong-tierlist-vote-bot'
};
async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { ...headers, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) }
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}
async function comment(body) {
  await api(`/repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body })
  });
}
async function closeIssue() {
  await api(`/repos/${owner}/${repo}/issues/${issueNumber}`, {
    method: 'PATCH',
    body: JSON.stringify({ state: 'closed' })
  });
}

function computeS(st) {
  const narrative = st.outline * st.k + st.writing + st.wit;
  const q = narrative + st.character + st.philosophy;
  const p = st.pFlags.length;
  return q + st.b - p;
}
function extractJson(body) {
  const text = String(body || '');
  const fence = text.match(/```json\s*([\s\S]*?)```/i);
  const raw = fence ? fence[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('正文里没有找到 JSON 对象');
  return JSON.parse(raw.slice(start, end + 1));
}
function validChapterId(id, validIds) {
  return typeof id === 'string' && validIds.has(id);
}
function cleanState(st) {
  if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
  const num = (v, lo, hi, step) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    if (v < lo || v > hi) return null;
    if (step && Math.abs(v / step - Math.round(v / step)) > 1e-6) return null;
    return Math.round(v * 100) / 100;
  };
  const outline = num(st.outline, 0, 5, 0.5);
  const writing = num(st.writing, 0, 5, 0.5);
  const wit = num(st.wit, 0, 3, 0.5);
  const character = num(st.character, 0, 5, 0.5);
  const philosophy = num(st.philosophy, 0, 5, 0.5);
  const k = num(st.k, 0.1, 1, 0.1);
  const b = num(st.b, 0, 3, 1);
  if ([outline, writing, wit, character, philosophy, k, b].some(v => v === null)) return null;
  const pFlags = Array.isArray(st.pFlags)
    ? [...new Set(st.pFlags.filter(x => x === 'lore' || x === 'consume' || x === 'harm'))]
    : [];
  return { outline, writing, wit, character, philosophy, k, b, pFlags, track: st.track === 'act' ? 'act' : 'text', rated: true };
}

async function main() {
  const issueRes = await api(`/repos/${owner}/${repo}/issues/${issueNumber}`);
  if (!issueRes.ok) throw new Error('读取 Issue 失败: ' + issueRes.status);
  const issue = issueRes.data;

  // 只处理真正的新建/编辑事件内容；校验标题
  if (!String(issue.title || '').startsWith('[评分提交]')) {
    console.log('title prefix changed, skip');
    return;
  }

  // 允许机器人/维护者用的手动清理指令（仅 write 权限者可评论）
  let validIds;
  try {
    const dataText = fs.readFileSync('data.js', 'utf8');
    const jsonText = dataText.slice(dataText.indexOf('{'), dataText.lastIndexOf('}') + 1);
    const data = JSON.parse(jsonText);
    validIds = new Set();
    for (const g of data.groups || []) for (const it of g.items || []) validIds.add(it.id);
  } catch (e) {
    throw new Error('data.js 解析失败: ' + e.message);
  }
  if (validIds.size < 100) throw new Error('data.js 章节数异常');

  const login = issue.user.login;
  const voterKey = login.toLowerCase();
  const isMaintainer = ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(issue.author_association);

  // 管理员可发控制指令：清理某用户 / 重置
  const bodyText = String(issue.body || '');
  if (isMaintainer && /^#remove\s+(\S+)/.exec(bodyText)) {
    const target = RegExp.$1.toLowerCase();
    const cur = await api(`/repos/${owner}/${repo}/contents/votes.json`);
    if (!cur.ok) throw new Error('读取 votes.json 失败');
    const json = JSON.parse(Buffer.from(cur.data.content, 'base64').toString('utf8'));
    if (json.voters && json.voters[target]) {
      delete json.voters[target];
      json.updatedAt = Date.now();
      await api(`/repos/${owner}/${repo}/contents/votes.json`, {
        method: 'PUT',
        body: JSON.stringify({
          message: `vote: remove ${target} (#${issueNumber})`,
          content: Buffer.from(JSON.stringify(json, null, 1)).toString('base64'),
          sha: cur.data.sha,
          branch: 'main'
        })
      });
      await comment(`已移除用户 ${target} 的评分记录。`);
    } else {
      await comment(`未找到用户 ${target} 的评分记录。`);
    }
    await closeIssue();
    return;
  }

  let payload;
  try {
    if (bodyText.length > 60000) throw new Error('正文过长（超过 60000 字符）');
    payload = extractJson(bodyText);
  } catch (e) {
    await comment('❌ 提交格式有误：' + e.message + '。请修改 Issue 正文中的 JSON 区块后保存，会自动重新校验。');
    return;
  }
  if (!payload || typeof payload !== 'object' || !payload.ratings || typeof payload.ratings !== 'object' || Array.isArray(payload.ratings)) {
    await comment('❌ 提交格式有误：缺少 ratings 对象。请保持页面生成的 JSON 原样提交。');
    return;
  }
  const keys = Object.keys(payload.ratings);
  if (keys.length > 600) {
    await comment('❌ 单次提交超过 600 条评分上限。');
    return;
  }
  const cleaned = {};
  let invalid = 0, unknown = 0;
  for (const cid of keys) {
    if (!validChapterId(cid, validIds)) { unknown++; continue; }
    const st = cleanState(payload.ratings[cid]);
    if (!st) { invalid++; continue; }
    cleaned[cid] = st;
  }
  const count = Object.keys(cleaned).length;
  if (!count) {
    await comment(`❌ 没有有效的评分条目（无效 ${invalid}，未知章节 ${unknown}）。请确认章节和滑条范围（五轴 0–5、巧思 0–3、K 0.1–1.0、B 0–3，步进符合要求）。`);
    return;
  }

  // 读取现有 votes.json
  const curRes = await api(`/repos/${owner}/${repo}/contents/votes.json`);
  if (!curRes.ok) throw new Error('读取 votes.json 失败: ' + curRes.status);
  const current = JSON.parse(Buffer.from(curRes.data.content, 'base64').toString('utf8'));
  const voters = current.voters && typeof current.voters === 'object' ? current.voters : {};

  // 反刷分权重
  const flags = [];
  let weight = 1;
  const createdMs = new Date(issue.user.created_at).getTime();
  const ageDays = (Date.now() - createdMs) / 86400000;
  if (ageDays < 3) { weight *= 0.3; flags.push('GitHub 账号 <3 天'); }
  else if (ageDays < 14) { weight *= 0.6; flags.push('GitHub 账号 <14 天'); }

  const scores = Object.values(cleaned).map(computeS);
  const uniqueScores = new Set(scores.map(s => s.toFixed(2)));
  if (scores.length >= 15 && uniqueScores.size <= Math.max(2, Math.floor(scores.length * 0.1))) {
    weight *= 0.5; flags.push('评分高度雷同');
  }
  const fullCount = scores.filter(s => s >= 25.999).length;
  if (scores.length >= 12 && fullCount / scores.length >= 0.6) {
    weight *= 0.5; flags.push('大量满分');
  }
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify(Object.keys(cleaned).sort().map(k => [k, cleaned[k]])))
    .digest('hex').slice(0, 16);
  const dup = Object.keys(voters).some(k => k !== voterKey && voters[k] && voters[k].payloadHash === hash);
  if (dup) { weight *= 0.25; flags.push('与其他用户提交完全相同'); }

  weight = Math.max(0.05, Math.min(1, Math.round(weight * 100) / 100));
  voters[voterKey] = {
    login,
    userId: issue.user.id,
    issue: issueNumber,
    submittedAt: Date.now(),
    weight,
    flags,
    payloadHash: hash,
    ratings: cleaned
  };

  const next = { updatedAt: Date.now(), voters };
  const content = Buffer.from(JSON.stringify(next, null, 1)).toString('base64');
  const put = await api(`/repos/${owner}/${repo}/contents/votes.json`, {
    method: 'PUT',
    body: JSON.stringify({
      message: `vote: ${login} (${count} chapters) #${issueNumber}`,
      content,
      sha: curRes.data.sha,
      branch: 'main'
    })
  });
  if (!put.ok) throw new Error('写入 votes.json 失败: ' + put.status + ' ' + JSON.stringify(put.data));

  const summary = [
    `✅ 已收录 ${count} 条评分${invalid ? `（忽略无效 ${invalid} 条）` : ''}${unknown ? `（忽略未知章节 ${unknown} 条）` : ''}。`,
    `计票权重：${weight}${flags.length ? '（' + flags.join('；') + '）' : ''}。`,
    '同一 GitHub 账号重复提交会覆盖旧票；本 Issue 已自动关闭。'
  ].join('\n');
  await comment(summary);
  await closeIssue();
  console.log('processed', login, count, weight, flags.join('|'));
}
main().catch(async (err) => {
  console.error(err);
  try { await comment('⚠️ 收录失败：' + err.message + '。请稍后编辑本 Issue 重新触发，或联系作者。'); } catch {}
  process.exit(1);
});
