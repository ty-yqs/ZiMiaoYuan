/**
 * 猫探长 - Agent 工具集（只读）
 *
 * 纪律：
 * 1. TOOL_SCHEMAS 的顺序与措辞必须冻结（KV Cache 前缀稳定性），
 *    改动会直接击穿缓存命中率，改完要更新 scripts/selftest.js 的快照。
 * 2. 所有工具只读，写操作留给 HITL 流程（draft* + 人工审核）。
 * 3. 返回值要"小"：只挑模型推理需要的字段，避免工具结果撑爆上下文。
 */

const { AI_COLLECTIONS } = require('./lib/config');

/** 毛色枚举，必须与小程序 config/index.js 一致 */
const CAT_COLORS = [
  '橘猫', '橘白', '奶牛', '三花', '黑猫', '白猫', '灰猫',
  '狸花', '狸白', '玳瑁', '雀猫', '简州猫', '其他',
];

const GENDERS = ['male', 'female', 'unknown'];
const AGES = ['kitten', 'adult', 'elderly', 'unknown'];

/** 工具定义（顺序冻结，勿随意调整） */
const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'searchCats',
      description: '按毛色/性别/年龄段/亲人指数/关键词检索校园猫档案。需要列出或筛选猫咪时使用，返回精简列表。默认包含标记为失踪的猫（会在结果里标 missing），已领养/去喵星的默认不包含。',
      parameters: {
        type: 'object',
        properties: {
          color: { type: 'string', enum: CAT_COLORS, description: '毛色，必须从枚举里选' },
          gender: { type: 'string', enum: GENDERS },
          age: { type: 'string', enum: AGES },
          minAffinity: { type: 'number', description: '最低亲人指数均分(1-5)。用户说"亲人"时可传 4' },
          keyword: { type: 'string', description: '名字或描述中的关键词' },
          includeInactive: { type: 'boolean', description: '是否连已领养/去喵星的猫也查出来，默认 false（失踪的猫始终包含）' },
          limit: { type: 'number', description: '返回条数，默认 8，最大 15' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCatDetail',
      description: '获取单只猫的完整档案：健康状态、亲人指数、特殊状态、与其他猫的关系（伴侣/亲子/兄弟姐妹/朋友/对头等，来自 relationships 表），以及最近一次被发现的时间。',
      parameters: {
        type: 'object',
        properties: { catId: { type: 'string', description: '猫咪档案 ID' } },
        required: ['catId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCatRecords',
      description: '获取某只猫的最近发现记录（照片记录与便利贴），用于回答"最近什么时候见过它"。',
      parameters: {
        type: 'object',
        properties: {
          catId: { type: 'string' },
          limit: { type: 'number', description: '默认 5' },
        },
        required: ['catId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCampusStats',
      description: '获取全校统计：在校猫咪数、绝育率、疫苗率、毛色与性别分布，以及标记为失踪的猫有几只。回答"有多少只""绝育了没"这类整体问题时使用。注意 total 是在校数量，不含已领养、去喵星和失踪。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'getKnowledge',
      description: '检索校园流浪猫照护知识库（TNR 流程、喂养规范、就医指引、常见问题）。回答科普类问题时使用。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '检索关键词' } },
        required: ['query'],
      },
    },
  },
];


/** 正则元字符转义：检索词来自模型，可能带 ( ) . * 等字符 */
function escapeRe(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把一句问法拆成若干检索词
 *
 * 模型经常把整句问话当关键词传进来（"冬天猫会冻死吗"），
 * 而知识库条目标题是"冬天怎么帮流浪猫过冬"——整句做正则会一条都匹配不上。
 * 所以先试整句，再试按空白/标点切出来的片段。
 */
function knowledgeTerms(query) {
  const q = String(query || '').trim().slice(0, 30);
  if (!q) return [];
  const terms = [q];
  q.split(/[\s,，。？?！!、；;：:"'「」（）()]+/).forEach(t => {
    const w = t.trim();
    if (w.length >= 2 && !terms.includes(w)) terms.push(w);
  });
  return terms.slice(0, 5);
}

/** 单次工具返回的最大字符数（超出截断，保护上下文） */
const MAX_RESULT_CHARS = 2000;

function clip(obj) {
  const s = JSON.stringify(obj);
  if (s.length <= MAX_RESULT_CHARS) return obj;
  return { truncated: true, preview: s.slice(0, MAX_RESULT_CHARS) + '…' };
}

/**
 * 关系类型 → 中文标签
 *
 * 与 getCatDetail 云函数保持同一套口径：parent_child 的 catId1 是父母方、catId2 是子女方，
 * 标签要看双方性别；其余是对称关系。
 *
 * @param {object} rel relationships 记录
 * @param {object} byId catId → 猫档案（含性别）
 * @returns {string}
 */
function relationLabel(rel, byId) {
  const g1 = (byId[rel.catId1] || {}).gender || 'unknown';
  const g2 = (byId[rel.catId2] || {}).gender || 'unknown';

  switch (rel.type) {
    case 'parent_child':
      if (g1 === 'female' && g2 === 'female') return '母女';
      if (g1 === 'male' && g2 === 'male') return '父子';
      if (g1 === 'female' && g2 === 'male') return '母子';
      if (g1 === 'male' && g2 === 'female') return '父女';
      return '亲子';
    case 'sibling':
      if (g1 === 'male' && g2 === 'male') return '兄弟';
      if (g1 === 'female' && g2 === 'female') return '姐妹';
      if ((g1 === 'male' && g2 === 'female') || (g1 === 'female' && g2 === 'male')) return '兄妹';
      return '兄弟姐妹';
    case 'mate': return '伴侣';
    case 'ex_mate': return '前伴侣';
    case 'friend': return '好朋友';
    case 'rival': return '对头';
    default: return '关联';
  }
}

/**
 * 工具执行器
 * @param {object} cloud wx-server-sdk 实例
 */
function createExecutor(cloud) {
  const db = cloud.database();
  const _ = db.command;

  const cats = () => db.collection('cats');
  const records = () => db.collection('records');

  async function searchCats(args = {}) {
    const where = { status: 'approved' };

    if (!args.includeInactive) {
      where.adopted = _.neq(true);
      where.passedAway = _.neq(true);
      // 注意：失踪的猫**不排除**。它们是"找猫"场景里最该被查到的档案，
      // 排除掉会让用户问"有没有见过某某"时查无此猫。
    }
    if (args.color && CAT_COLORS.includes(args.color)) where.color = args.color;
    if (args.gender && GENDERS.includes(args.gender)) where.gender = args.gender;
    if (args.age && AGES.includes(args.age)) where.age = args.age;
    if (typeof args.minAffinity === 'number') where.ratingAvg = _.gte(args.minAffinity);

    const limit = Math.min(Number(args.limit) || 8, 15);
    const FIELD = {
      cat_name: true, color: true, gender: true, age: true,
      ratingAvg: true, 'health.sterilized': true, missing: true,
    };

    // 关键词需要 (名字 OR 描述)，云数据库用 _.or 时要把公共条件复制进每个分支
    if (args.keyword) {
      const re = db.RegExp({ regexp: String(args.keyword).slice(0, 20), options: 'i' });
      const res = await cats()
        .where(_.or([
          { ...where, cat_name: re },
          { ...where, description: re },
        ]))
        .field(FIELD)
        .limit(limit)
        .get();
      return formatCats(res.data);
    }

    // 多取一条只为判断"还有没有更多"，不要把这个技巧暴露给模型
    const res = await cats()
      .where(where)
      .field(FIELD)
      .limit(limit + 1)
      .get();
    const rows = res.data || [];
    return formatCats(rows.slice(0, limit), rows.length > limit);
  }

  /**
   * @param {Array} rows 结果
   * @param {boolean} [hasMore] 是否还有未返回的结果
   */
  function formatCats(rows = [], hasMore = false) {
    return {
      count: rows.length,
      hasMore,
      cats: rows.map(c => ({
        catId: c._id,
        name: c.cat_name || '未命名',
        color: c.color || '未知',
        gender: c.gender || 'unknown',
        age: c.age || 'unknown',
        affinity: typeof c.ratingAvg === 'number' ? Number(c.ratingAvg.toFixed(1)) : null,
        sterilized: !!(c.health && c.health.sterilized),
        // 只在真的失踪时输出这个字段，避免每条都带一个 false 占 token
        ...(c.missing ? { missing: true } : {}),
      })),
    };
  }

  async function getCatDetail(args = {}) {
    if (!args.catId) return { error: '缺少 catId' };
    const catId = String(args.catId);
    const res = await cats().doc(catId).get();
    const c = res.data;
    if (!c) return { error: '档案不存在' };

    const [recRes, relRes] = await Promise.all([
      records()
        .where({ catId, status: 'approved' })
        .orderBy('createTime', 'desc')
        .limit(1)
        .field({ createTime: true, description: true })
        .get(),
      // 关系表查询失败不能拖垮整个档案：拿不到就当没有关系，日志里留痕
      db.collection('relationships')
        .where(_.or([{ catId1: catId }, { catId2: catId }]))
        .orderBy('createTime', 'desc')
        .limit(10)
        .get()
        .catch(err => {
          console.warn('[tools] 关系查询失败，跳过:', err && err.message);
          return { data: [] };
        }),
    ]);

    const last = (recRes.data || [])[0] || null;

    // ---- 关系网：拉对方猫的姓名/毛色/状态，供模型回答"它和谁关系好" ----
    let relationships = [];
    const rels = relRes.data || [];
    if (rels.length) {
      const otherIds = [...new Set(rels.map(r => (r.catId1 === catId ? r.catId2 : r.catId1)))];
      try {
        const otherRes = await cats()
          .where({ _id: _.in(otherIds) })
          .field({ cat_name: true, color: true, gender: true, missing: true, adopted: true, passedAway: true })
          .get();
        const byId = {};
        (otherRes.data || []).forEach(x => { byId[x._id] = x; });
        byId[catId] = c; // 标签要判断双方性别

        relationships = rels.map(rel => {
          const otherId = rel.catId1 === catId ? rel.catId2 : rel.catId1;
          const other = byId[otherId];
          if (!other) return null; // 对方档案已删除
          return {
            type: rel.type,
            label: relationLabel(rel, byId),
            with: other.cat_name || '未命名',
            withId: otherId,
            // parent_child 需要让模型知道"这只猫是父母还是子女"
            ...(rel.type === 'parent_child'
              ? { role: rel.catId1 === catId ? '父母方' : '子女方' }
              : {}),
            ...(other.color ? { color: other.color } : {}),
            // 只在真有特殊状态时输出，避免每条都占 token
            ...(other.missing ? { missing: true } : {}),
            ...(other.adopted ? { adopted: true } : {}),
            ...(other.passedAway ? { passedAway: true } : {}),
            ...(rel.description ? { note: String(rel.description).slice(0, 40) } : {}),
          };
        }).filter(Boolean);
      } catch (err) {
        console.warn('[tools] 关系对方档案查询失败，跳过关系:', err && err.message);
        relationships = [];
      }
    }

    return {
      catId: c._id,
      name: c.cat_name || '未命名',
      color: c.color,
      gender: c.gender,
      age: c.age,
      description: (c.description || '').slice(0, 120),
      health: {
        sterilized: !!(c.health && c.health.sterilized),
        vaccinated: !!(c.health && c.health.vaccinated),
      },
      affinity: typeof c.ratingAvg === 'number' ? Number(c.ratingAvg.toFixed(1)) : null,
      ratingCount: c.ratingCount || 0,
      status: {
        adopted: !!c.adopted,
        passedAway: !!c.passedAway,
        missing: !!c.missing,
      },
      relationships,
      relationshipCount: relationships.length,
      lastSeen: last
        ? { at: last.createTime }
        : null,
    };
  }

  async function getCatRecords(args = {}) {
    if (!args.catId) return { error: '缺少 catId' };
    const res = await records()
      .where({ catId: args.catId, status: 'approved' })
      .orderBy('createTime', 'desc')
      .limit(Math.min(Number(args.limit) || 5, 10))
      .field({ description: true, createTime: true, type: true })
      .get();

    return {
      count: (res.data || []).length,
      records: (res.data || []).map(r => ({
        type: r.type || 'photo',
        note: (r.description || '').slice(0, 80),
        at: r.createTime,
      })),
    };
  }

  async function getCampusStats() {
    const active = {
      status: 'approved',
      adopted: _.neq(true),
      passedAway: _.neq(true),
      missing: _.neq(true),
    };

    const [total, sterilized, vaccinated, allCats, missing] = await Promise.all([
      cats().where(active).count(),
      cats().where({ ...active, 'health.sterilized': true }).count(),
      cats().where({ ...active, 'health.vaccinated': true }).count(),
      cats().where(active).field({ color: true, gender: true }).limit(1000).get(),
      // 失踪的猫不算进"在校"，但数量要能查到——否则和搜索列表对不上
      cats().where({ status: 'approved', missing: true, adopted: _.neq(true), passedAway: _.neq(true) }).count(),
    ]);

    const rows = (allCats.data || []);
    const byColor = {};
    const byGender = {};
    rows.forEach(c => {
      byColor[c.color || '未知'] = (byColor[c.color || '未知'] || 0) + 1;
      byGender[c.gender || 'unknown'] = (byGender[c.gender || 'unknown'] || 0) + 1;
    });

    const totalNum = Number(total.total || 0);
    return {
      total: totalNum,
      sterilized: Number(sterilized.total || 0),
      sterilizedRate: totalNum ? `${Math.round((sterilized.total / totalNum) * 100)}%` : '未知',
      vaccinated: Number(vaccinated.total || 0),
      // 在校统计不含失踪；这个数字单独给，回答"还有几只没找到"时用
      missing: Number(missing.total || 0),
      byColor,
      byGender,
    };
  }

  async function getKnowledge(args = {}) {
    const terms = knowledgeTerms(args.query);
    if (!terms.length) return { found: false, hint: '请提供检索关键词' };

    const format = rows => ({
      found: true,
      items: rows.map(r => ({
        title: r.title || '',
        content: String(r.content || '').slice(0, 300),
      })),
    });

    // 1) 逐个检索词试，命中就返回
    for (const term of terms) {
      const re = db.RegExp({ regexp: escapeRe(term), options: 'i' });
      const res = await db.collection(AI_COLLECTIONS.KNOWLEDGE)
        .where(_.or([{ title: re }, { content: re }]))
        .limit(3)
        .get();
      const rows = res.data || [];
      if (rows.length) return format(rows);
    }

    // 2) 兜底：知识库本来就小（十几条），与其说"查不到"，
    //    不如把目录交给模型自己挑——但要说清楚这是"没精确命中"
    try {
      const all = await db.collection(AI_COLLECTIONS.KNOWLEDGE)
        .field({ title: true, content: true })
        .limit(20)
        .get();
      const rows = all.data || [];
      if (rows.length) {
        return {
          found: false,
          scanned: true,
          items: rows.map(r => ({
            title: r.title || '',
            content: String(r.content || '').slice(0, 200),
          })),
          hint: '没有精确命中。以上是知识库全部条目，挑最相关的一条作答；都不相关就如实说查不到，不要编',
        };
      }
    } catch (e) {
      // 兜底失败就走下面的"查不到"
    }

    return {
      found: false,
      hint: '知识库里暂时没有这部分内容，请如实告诉用户你查不到，不要编造',
    };
  }

  const MAP = {
    searchCats,
    getCatDetail,
    getCatRecords,
    getCampusStats,
    getKnowledge,
  };

  /**
   * 执行一个工具调用
   * @param {string} name
   * @param {object} args
   * @returns {Promise<object>} 永远返回对象，不抛错
   */
  return async function execute(name, args = {}) {
    const fn = MAP[name];
    if (!fn) return { error: `未知工具：${name}` };
    try {
      const out = await fn(args || {});
      return clip(out);
    } catch (err) {
      console.error(`[aiAgent] 工具 ${name} 失败:`, err && err.message);
      return { error: `工具 ${name} 执行失败，请换一种方式查询或如实说明查不到` };
    }
  };
}

module.exports = { TOOL_SCHEMAS, createExecutor, CAT_COLORS, MAX_RESULT_CHARS, knowledgeTerms };
