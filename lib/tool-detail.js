/**
 * 工具详情折叠：把一次工具调用折成气泡里的一句话（带目标名，绝不带参数值）。
 * 文案对齐 dsh-pet 的俏皮风格：每种工具 3 句备选，每次调用随机抽一句。
 *
 * 复合命令一律不猜，返回 null 让调用方回落档位随机句。
 */

/** 按外部键查表，只认自有属性（防 constructor/__proto__ 命中原型链）。 */
function own(table, key) {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** 取参数里第一个非空字符串值（用作目标名）。 */
function firstStr(args) {
  if (!args || typeof args !== 'object') return null;
  for (const v of Object.values(args)) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

/** 路径压缩：只留文件名（两段），太长整体截断。 */
function compactTarget(target) {
  if (!target) return '';
  const clean = target.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  const short = parts.length >= 2 ? parts.slice(-2).join('/') : clean;
  const points = Array.from(short);
  return points.length > 24 ? points.slice(0, 24).join('') + '…' : short;
}

/** 命令行第一个词（跳过解释器前缀）。 */
function commandName(command) {
  const tokens = String(command ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const skip = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh', 'node', 'python', 'python3', 'npx']);
  for (const t of tokens) {
    const base = t.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
    if (skip.has(base)) continue;
    return base;
  }
  return tokens[0] ?? '';
}

/** 复合命令（&、&&、||、|、;、换行）→ 不猜。 */
const COMPOUND = /[&|;]|\n/;

/** 工具 → 备选文案池（{target} 为目标名；每次调用随机抽一句）。没列的走兜底。 */
const TOOL_COPY = {
  read: ['翻翻 {target} 看看嘛', '{target} 里面写了啥呢', '我先瞅瞅 {target} 哈'],
  read_image: ['瞧瞧 {target} 长啥样', '让我看看 {target} 呗', '{target} 是张什么图呢'],
  write: ['写点东西到 {target}', '{target} 马上写出来', '给 {target} 添点料'],
  edit: ['{target} 得改改啦', '我来动动 {target} 哦', '{target} 这里要修一下'],
  str_replace_editor: ['{target} 得改改啦', '我来动动 {target} 哦', '{target} 这里要修一下'],
  glob: ['{target} 都躲哪儿了呢', '找找 {target} 在不在', '{target} 藏在哪个角落呀'],
  grep: ['{target} 藏哪儿了呢', '搜搜 {target} 在哪', '哪儿有 {target} 呀'],
  present: ['给你看 {target} 哦', '{target} 拿来给你瞧瞧', '喏，{target} 在这儿'],
  skill: ['学个新本事 {target}', '{target} 这招得记住', '把 {target} 学起来'],
  subagent: ['叫人搭把手：{target}', '让帮手去看看 {target}', '{target} 交给帮手啦'],
  subagent_fork: ['叫人搭把手：{target}', '让帮手去看看 {target}', '{target} 交给帮手啦'],
  web_search: ['我去查查 {target}', '{target} 得搜搜才知道', '上网问问 {target} 吧'],
  web_fetch: ['读读网页 {target}', '把 {target} 抓来看看', '{target} 讲了啥呢'],
  todo_write: ['理理任务清单', '清单该更新啦', '捋捋要干的活'],
  ask_user_question: ['等你选一个', '抛个小问题给你', '轮到你来决定啦'],
  create_goal: ['立个新目标', '定个大目标', '目标记下来'],
  get_goal: ['看看目标到哪了', '瞅瞅目标进度', '目标进展如何呢'],
  update_goal: ['目标更新一下', '把目标改改', '目标有变动'],
  schedule_create: ['定个小提醒', '记个日程', '安排上提醒'],
  schedule_list: ['看看日程安排', '翻翻提醒清单', '日程瞅一眼'],
  pwsh: null, // 按命令名细化
};

/** 命令名 → 备选文案池。 */
const COMMAND_COPY = {
  git: ['整理 git 仓库', '打理打理 git', 'git 归置一下'],
  npm: ['跑跑 npm', 'npm 干点活', '用 npm 装扮一下'],
  pnpm: ['跑跑 pnpm', 'pnpm 干点活', '用 pnpm 装扮一下'],
  node: ['跑跑 node', '让 node 动起来', 'node 试试看'],
  cargo: ['编译 Rust', 'Rust 编译一下', '让 cargo 干活'],
  curl: ['抓点数据', '去网上取点东西', 'curl 拉点回来'],
  ls: ['看看目录', '目录里有啥呀', '瞅瞅这里面'],
  dir: ['看看目录', '目录里有啥呀', '瞅瞅这里面'],
  cd: ['换个目录', '挪个地方', '走去别处看看'],
  cat: ['读读文件', '文件里写的啥', '瞅瞅内容'],
  ping: ['探探网络', '网络通不通呢', 'ping 一下试试'],
};

/** 从池里随机抽一句。 */
function pick(pool) {
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 命令兜底：带命令名。 */
function pwshDetail(args) {
  const command = firstStr(args);
  if (!command) return null;
  if (COMPOUND.test(command)) return null;
  const name = commandName(command);
  if (!name) return null;
  const pool = own(COMMAND_COPY, name);
  return pool ? pick(pool) : `跑跑 ${name}`;
}

/**
 * 折叠一次工具调用。
 * @param {{name?: unknown, arguments?: unknown}} data - tool/call 的 data。
 * @returns {string|null} 气泡文案；null = 不展示（无目标或不可猜）。
 */
export function toolDetailFromEvent(data) {
  const name = String(data?.name ?? '');
  let args = null;
  if (typeof data?.arguments === 'string') {
    try {
      args = JSON.parse(data.arguments);
    } catch {
      args = null;
    }
  } else if (data?.arguments && typeof data?.arguments === 'object') {
    args = data.arguments;
  }
  if (name === 'pwsh') return pwshDetail(args);
  const pool = own(TOOL_COPY, name);
  if (pool === null) return null;
  const target = compactTarget(firstStr(args));
  if (!pool) return target ? `忙活 ${target}` : null;
  const line = pick(pool);
  return target ? line.replaceAll('{target}', target) : line.replaceAll('{target}', '').replace(/\s+/g, ' ').trim();
}
