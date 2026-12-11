#!/usr/bin/env node
/**
 * build-function.js — 打包 Re-ID 云函数（裁剪 ORT，供 installDependency:false 部署）
 *
 * 为什么不用平台的 `installDependency: true`：
 *   onnxruntime-node 在 linux/x64 下会连 CUDA provider 一起装（解压后 ~844MB），
 *   其中 libonnxruntime_providers_cuda.so 就 663MB。
 *   我们只用 CPU EP，把这几个文件删掉后整个函数包只有 ~40MB，可以直接上传。
 *   实测这个包在 CloudBase Nodejs20.19 上冷启动 33ms、内存 12MB、YOLOX 前向 133–267ms。
 *
 * 用法：
 *   node deploy/reid/scripts/build-function.js            # 构建全部
 *   node deploy/reid/scripts/build-function.js reidIdentify
 *
 * 说明：node_modules 与 lib/ 都是生成物（.gitignore 已忽略），不进仓库。
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const CF = path.join(ROOT, 'cloudfunctions');

const TARGETS = {
  reidIdentify: {
    deps: ['wx-server-sdk@~2.6.3', 'onnxruntime-node@1.20.1', 'jpeg-js@^0.4.4'],
    trimOrt: true,
  },
  reidAdmin: {
    deps: ['wx-server-sdk@~2.6.3'],
    trimOrt: false,
  },
};

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function dirSize(p) {
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) total += fs.statSync(f).size;
    }
  };
  if (fs.existsSync(p)) walk(p);
  return total;
}

/** 只保留 linux-x64 的 CPU 版 ORT，删掉 CUDA/TensorRT provider 与其它平台 */
function trimOrt(fnDir) {
  const ortDir = path.join(fnDir, 'node_modules', 'onnxruntime-node');
  if (!fs.existsSync(ortDir)) return false;

  const bin = path.join(ortDir, 'bin', 'napi-v3');
  const removed = [];

  const dropFiles = [
    path.join(bin, 'linux', 'x64', 'libonnxruntime_providers_cuda.so'),
    path.join(bin, 'linux', 'x64', 'libonnxruntime_providers_tensorrt.so'),
  ];
  for (const f of dropFiles) {
    if (fs.existsSync(f)) { fs.rmSync(f); removed.push(path.relative(ortDir, f)); }
  }
  for (const d of ['darwin', 'win32', path.join('linux', 'arm64')]) {
    const full = path.join(bin, d);
    if (fs.existsSync(full)) { rmrf(full); removed.push(path.relative(ortDir, full)); }
  }
  return removed;
}

function buildOne(name) {
  const spec = TARGETS[name];
  const fnDir = path.join(CF, name);
  if (!fs.existsSync(fnDir)) {
    console.error(`[build-fn] 目录不存在: ${fnDir}`);
    process.exit(1);
  }

  // 同步公共库（唯一真源在 cloudfunctions/common/reid）
  execSync(`node ${path.join(ROOT, 'deploy', 'reid', 'scripts', 'sync-reid-common.js')}`, { stdio: 'inherit' });

  rmrf(path.join(fnDir, 'node_modules'));
  console.log(`[build-fn] ${name}: 安装依赖 ${spec.deps.join(' ')}`);
  execSync(`npm install --no-audit --no-fund --loglevel=error ${spec.deps.join(' ')}`, {
    cwd: fnDir,
    stdio: 'inherit',
  });

  // npm 会顺手写 dependencies，这里不改 package.json（仓库里保持人工声明的样子）

  if (spec.trimOrt) {
    const removed = trimOrt(fnDir) || [];
    console.log(`[build-fn] ${name}: 裁剪 ORT → ${removed.length} 项 (${removed.join(', ')})`);
  }

  const size = dirSize(fnDir);
  console.log(`[build-fn] ${name}: 函数包 ${(size / 1048576).toFixed(1)}MB`);
  return size;
}

function main() {
  const only = process.argv[2];
  const names = only ? [only] : Object.keys(TARGETS);
  const results = {};
  for (const n of names) {
    if (!TARGETS[n]) {
      console.error(`未知函数: ${n}（可选 ${Object.keys(TARGETS).join(', ')}）`);
      process.exit(2);
    }
    results[n] = buildOne(n);
  }
  console.log('');
  console.log('构建完成：');
  for (const [n, size] of Object.entries(results)) {
    console.log(`  ${n}: ${(size / 1048576).toFixed(1)}MB`);
  }
  console.log('');
  console.log('部署（installDependency 必须为 false，因为依赖已打进去）：');
  for (const n of Object.keys(results)) {
    console.log(`  tcb fn deploy ${n} --force --install-dependency false -e <envId>`);
  }
}

main();
