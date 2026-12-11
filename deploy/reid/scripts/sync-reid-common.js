#!/usr/bin/env node
/**
 * 把 cloudfunctions/common/reid/ 复制到各 Re-ID 云函数的 lib/ 目录。
 *
 * 为什么需要：微信云函数各自独立打包，不能 require 上级目录。
 * cloudfunctions/common/reid/ 是唯一真源，lib/ 是生成物（已 gitignore）。
 *
 * 用法：
 *   node deploy/reid/scripts/sync-reid-common.js
 *   node deploy/reid/scripts/sync-reid-common.js --check   # 只检查是否漂移，不写
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'cloudfunctions', 'common', 'reid');

/**
 * 每个函数需要哪些公共文件。
 * reidAdmin 刻意不复制 onnx/image/engine：后台不加载 ORT，函数包保持 2MB 级。
 */
const TARGETS = {
  reidIdentify: ['config.js', 'response.js', 'image.js', 'detector.js', 'onnx.js', 'score.js', 'engine.js', 'db.js'],
  reidAdmin: ['config.js', 'response.js', 'db.js'],
};

/**
 * 额外的「纯拷贝」目标：Worker 也要跑同一份检测/预处理/引擎代码，
 * 否则线上与离线会出现两套实现漂移。这里不带 db.js（Worker 用 @cloudbase/node-sdk）。
 */
const PURE_TARGETS = {
  'deploy/reid-worker/lib/reid': ['config.js', 'response.js', 'image.js', 'detector.js', 'onnx.js', 'score.js', 'engine.js'],
};

const CHECK = process.argv.includes('--check');

function main() {
  if (!fs.existsSync(SRC)) {
    console.error(`[sync-reid] 源目录不存在: ${SRC}`);
    process.exit(1);
  }
  const all = fs.readdirSync(SRC).filter(f => f.endsWith('.js'));

  let copied = 0;
  let drifted = [];
  for (const [fn, files] of Object.entries(TARGETS)) {
    const fnDir = path.join(ROOT, 'cloudfunctions', fn);
    if (!fs.existsSync(fnDir)) {
      console.warn(`[sync-reid] 跳过不存在的函数目录: ${fn}`);
      continue;
    }
    const libDir = path.join(fnDir, 'lib');
    if (!CHECK) fs.mkdirSync(libDir, { recursive: true });

    for (const f of files) {
      if (!all.includes(f)) {
        console.error(`[sync-reid] ${fn} 需要的文件不存在于真源: ${f}`);
        process.exit(1);
      }
      const dst = path.join(libDir, f);
      const srcText = fs.readFileSync(path.join(SRC, f), 'utf8');
      if (CHECK) {
        if (!fs.existsSync(dst) || fs.readFileSync(dst, 'utf8') !== srcText) drifted.push(`${fn}/lib/${f}`);
        continue;
      }
      fs.writeFileSync(dst, srcText);
      copied++;
    }
    if (!CHECK) console.log(`[sync-reid] ${fn}/lib <- ${files.length} 个文件`);
  }

  // 纯拷贝目标（Worker）
  for (const [relDir, files] of Object.entries(PURE_TARGETS)) {
    const dir = path.join(ROOT, relDir);
    if (!CHECK) fs.mkdirSync(dir, { recursive: true });
    for (const f of files) {
      if (!all.includes(f)) {
        console.error(`[sync-reid] ${relDir} 需要的文件不存在于真源: ${f}`);
        process.exit(1);
      }
      const dst = path.join(dir, f);
      const srcText = fs.readFileSync(path.join(SRC, f), 'utf8');
      if (CHECK) {
        if (!fs.existsSync(dst) || fs.readFileSync(dst, 'utf8') !== srcText) drifted.push(`${relDir}/${f}`);
        continue;
      }
      fs.writeFileSync(dst, srcText);
      copied++;
    }
    if (!CHECK) console.log(`[sync-reid] ${relDir} <- ${files.length} 个文件`);
  }

  if (CHECK) {
    if (drifted.length) {
      console.error('[sync-reid] 以下文件与真源不一致，请重新执行同步：');
      for (const d of drifted) console.error('  - ' + d);
      process.exit(1);
    }
    console.log('[sync-reid] 检查通过：所有 lib/ 与真源一致');
    return;
  }
  console.log(`[sync-reid] 完成，共复制 ${copied} 个文件`);
}

main();
