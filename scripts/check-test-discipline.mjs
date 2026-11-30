#!/usr/bin/env node
// 测试纪律静态检查（方案 4.2-2 / 4.2-7，挂 L0 每次提交）。
// 扫描 test/ 下所有测试源码，出现违禁模式即失败退出。
// 规则依据：docs/working/20261130_测试流程方案_v0.2.md §4.2。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = join(repoRoot, 'test');

// [名称, 正则, 规则出处, 说明]
const RULES = [
  ['force-click', /\bforce\s*:\s*true\b/, '4.2-2',
    '禁止 force: true —— 它绕过命中检查，被遮挡也会「点中」'],
  ['dispatch-event', /\.dispatchEvent\s*\(/, '4.2-2',
    '禁止 dispatchEvent() —— 合成事件不代表用户点击'],
  ['in-page-click', /element\.click\s*\(\)/, '4.2-2',
    '禁止在页面脚本里直接调 element.click()'],
  ['evaluate-click', /evaluate[\s\S]{0,200}?\.click\s*\(/, '4.2-2',
    'evaluate 块内出现 .click()，疑似绕过命中检查（如确为非交互用途请重命名或挪出 evaluate）'],
  ['fixed-wait', /waitForTimeout\s*\(/, '4.2-7',
    '禁止固定等待 —— 断言最终稳定态，靠断言自动重试'],
  ['class-selector', /locator\(\s*['"`]\.[A-Za-z]/, '4.2-1',
    '禁止内部样式类选择器 —— 用 role/可见文字/data-* 锚点'],
];

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else if (/\.(ts|mts|cts|js|mjs|cjs|tsx|jsx)$/.test(name)) out.push(p);
  }
  return out;
}

let files;
try {
  files = listFiles(TEST_DIR);
} catch {
  console.log('check-test-discipline: test/ 不存在，暂无测试源码，跳过（0 违规）');
  process.exit(0);
}

let violations = 0;
for (const file of files) {
  const rel = relative(repoRoot, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  for (const [name, re, rule, why] of RULES) {
    lines.forEach((line, i) => {
      if (re.test(line)) {
        violations++;
        console.error(`::error file=${rel},line=${i + 1}::[${name}]（方案 ${rule}）${why}\n  ${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
}

if (violations > 0) {
  console.error(`check-test-discipline: ${violations} 处违规，共 ${files.length} 个测试文件`);
  process.exit(1);
}
console.log(`check-test-discipline: 通过（${files.length} 个测试文件，0 违规）`);
