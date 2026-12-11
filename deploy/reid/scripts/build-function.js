#!/usr/bin/env node
/**
 * build-function.js — 打包 Re-ID 云函数（裁剪 ORT，供 installDependency:false 部署）
 *
 * 为什么不用平台的 `installDependency: true`：
 *   onnxruntime-node 在 linux/x64 下会连 CUDA provider 一起装（解压后 ~844MB），
 *   其中 libonnxruntime_providers_cuda.so 就 663MB。
 *   我们只用 CPU EP，删掉后整个函数包只有 ~40MB，可直接上传。
 *   实测该包在 CloudBase Nodejs20.19 上冷启动 33ms、内存 12MB、YOLOX 前向 133–267ms。
 *
 * 为什么不在函数目录里 `npm install`：
 *   每次都要重新下载 844MB 的 ORT 包，慢到不可接受（实测 >10 分钟）。
 *   这里改成「一次装到共享 staging，裁剪后复制到各函数」：
 *     - ORT 直接复用 deploy/reid-worker/node_modules（那里已裁剪过）
 *     - wx-server-sdk / jpeg-js 走一次小的 staging 安装
 *
 * 用法：
 *   node deploy/reid/scripts/build-function.js            # 构建全部
 *   node deploy/reid/scripts/build-function.js reidIdentify
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const CF = path.join(ROOT, 'cloudfunctions');
const WORKER_NM = path.join(ROOT, 'deploy', 'reid-worker', 'node_modules');
const STAGING = path.join(ROOT, 'deploy', 'reid', '.staging');

const TARGETS = {
  reidIdentify: {
    // 从 worker 的 node_modules 直接复用（已裁剪 ORT）
    reuse: ['onnxruntime-node', 'onnxruntime-common', 'jpeg-js'],
    // 需要额外 staging 安装的
    install: ['wx-server-sdk@~2.6.3'],
  },
  reidAdmin: {
    reuse: [],
    install: ['wx-server-sdk@~2.6.3'],
  },
};

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isSymbolicLink()) {
      try { fs.unlinkSync(d); } catch (err) { /* ignore */ }
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else if (e.isFile()) fs.copyFileSync(s, d);
  }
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

/** 只保留 linux-x64 的 CPU 版 ORT */
function trimOrtInPlace(nmDir) {
  const ortDir = path.join(nmDir, 'onnxruntime-node');
  if (!fs.existsSync(ortDir)) return 0;
  const bin = path.join(ortDir, 'bin', 'napi-v3');
  let freed = 0;
  const before = dirSize(ortDir);
  for (const f of ['libonnxruntime_providers_cuda.so', 'libonnxruntime_providers_tensorrt.so']) {
    const p = path.join(bin, 'linux', 'x64', f);
    if (fs.existsSync(p)) { fs.rmSync(p); }
  }
  for (const d of ['darwin', 'win32', path.join('linux', 'arm64')]) {
    rmrf(path.join(bin, d));
  }
  freed = before - dirSize(ortDir);
  return freed;
}

function ensureWorkerOrtTrimmed() {
  if (!fs.existsSync(path.join(WORKER_NM, 'onnxruntime-node'))) {
    throw new Error('deploy/reid-worker/node_modules 里没有 onnxruntime-node，请先在 deploy/reid-worker 下 npm install');
  }
  const freed = trimOrtInPlace(WORKER_NM);
  if (freed > 0) console.log(`[build-fn] 裁剪 worker 里的 ORT，释放 ${(freed / 1048576).toFixed(0)}MB`);
}

function ensureStaging(pkgs) {
  const key = pkgs.join('_').replace(/[^a-z0-9_.-]/gi, '').slice(0, 80);
  const dir = path.join(STAGING, key);
  const marker = path.join(dir, '.installed');
  if (fs.existsSync(marker)) return path.join(dir, 'node_modules');

  rmrf(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'staging', private: true }, null, 2));
  console.log(`[build-fn] staging 安装: ${pkgs.join(' ')}`);
  execSync(`npm install --no-audit --no-fund --loglevel=error ${pkgs.join(' ')}`, {
    cwd: dir,
    stdio: 'inherit',
  });
  fs.writeFileSync(marker, new Date().toISOString());
  return path.join(dir, 'node_modules');
}

function buildOne(name) {
  const spec = TARGETS[name];
  const fnDir = path.join(CF, name);
  if (!fs.existsSync(fnDir)) throw new Error(`目录不存在: ${fnDir}`);

  execSync(`node ${path.join(ROOT, 'deploy', 'reid', 'scripts', 'sync-reid-common.js')}`, { stdio: 'inherit' });

  const nm = path.join(fnDir, 'node_modules');
  rmrf(nm);
  fs.mkdirSync(nm, { recursive: true });

  if (spec.reuse && spec.reuse.length) {
    ensureWorkerOrtTrimmed();
    for (const pkg of spec.reuse) {
      const src = path.join(WORKER_NM, pkg);
      if (!fs.existsSync(src)) throw new Error(`worker node_modules 缺少 ${pkg}`);
      copyDir(src, path.join(nm, pkg));
      // 依赖的传递依赖（onnxruntime-node 依赖 onnxruntime-common）
      const pkgJson = path.join(src, 'package.json');
      if (fs.existsSync(pkgJson)) {
        const meta = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
        for (const dep of Object.keys(meta.dependencies || {})) {
          const depSrc = path.join(WORKER_NM, dep);
          if (fs.existsSync(depSrc) && !fs.existsSync(path.join(nm, dep))) {
            copyDir(depSrc, path.join(nm, dep));
          }
        }
      }
    }
  }

  if (spec.install && spec.install.length) {
    const stagedNm = ensureStaging(spec.install);
    for (const e of fs.readdirSync(stagedNm, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const s = path.join(stagedNm, e.name);
      const d = path.join(nm, e.name);
      if (fs.existsSync(d)) continue;
      if (e.isDirectory()) copyDir(s, d);
      else if (e.isFile()) fs.copyFileSync(s, d);
    }
  }

  // 兜底：再裁一次（万一 copy 进来的 ORT 没裁）
  trimOrtInPlace(nm);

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
  for (const [n, size] of Object.entries(results)) console.log(`  ${n}: ${(size / 1048576).toFixed(1)}MB`);
  console.log('');
  console.log('部署（installDependency 必须 false，依赖已打进包）：');
  for (const n of Object.keys(results)) {
    console.log(`  tcb fn deploy ${n} --force --install-dependency false -e <envId>`);
  }
}

main();
