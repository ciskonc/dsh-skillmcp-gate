#!/usr/bin/env node
// 测试纪律静态检查（方案 4.2-2 / 4.2-7 / 5.6-SC4，挂 L0 每次提交）。
// 行级规则（force-click 等 6 条）只扫 test/ 下测试用例源码；
// R7（缺席断言哨兵，SC4）额外扫 scripts/e2e-*.mjs 基础设施脚本。
// 规则依据：docs/working/20261130_测试流程方案_v0.2.md §4.2、§5.6。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = join(repoRoot, 'test');
const SCRIPTS_DIR = join(repoRoot, 'scripts');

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

// R7（SC4 哨兵）：「缺席断言」（X 不在清单/已移除/not.toContain）必须配「前置含断言」
// （includes/toContain/清单非空检查），否则缺席断言在清单整体丢失时恒真（假绿）。
// 文件级弱哨兵：整个文件无任何前置含断言即违规；同文件多处缺席断言共用一处前置属
// 边界情形，由人工变异（阶段 2 MUT 记录）兜底。
const ABSENT_RE = /已从[^，。；]{0,30}移除|不在清单|not\.toContain\(|not\.includes\(/;
const PRESENCE_RE = /\.includes\(|\.toContain\(|\.toMatch\(/;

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
// R7 额外覆盖 scripts/e2e-*.mjs（行级规则不覆盖基础设施脚本：其中的固定等待
// 属环境启动/页面加载 setup，不是用例断言方式）
let r7Files;
try {
  r7Files = listFiles(SCRIPTS_DIR).filter((f) => /e2e-.*\.mjs$/.test(f));
} catch {
  r7Files = [];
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
  // R7（含 test/ 与 e2e 脚本）
  if (ABSENT_RE.test(text) && !PRESENCE_RE.test(text)) {
    violations++;
    console.error(`::error file=${rel}::[absent-assert-no-precondition]（方案 5.6-SC4）存在缺席断言但全文件无前置「含」断言 —— 清单整体丢失时该断言恒真（假绿）`);
  }
}
for (const file of r7Files) {
  const rel = relative(repoRoot, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  if (ABSENT_RE.test(text) && !PRESENCE_RE.test(text)) {
    violations++;
    console.error(`::error file=${rel}::[absent-assert-no-precondition]（方案 5.6-SC4）存在缺席断言但全文件无前置「含」断言 —— 清单整体丢失时该断言恒真（假绿）`);
  }
}

if (violations > 0) {
  console.error(`check-test-discipline: ${violations} 处违规，共 ${files.length + r7Files.length} 个扫描文件`);
  process.exit(1);
}
console.log(`check-test-discipline: 通过（test ${files.length} + e2e 脚本 ${r7Files.length} 个文件，0 违规）`);
