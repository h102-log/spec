#!/usr/bin/env node
// speclite sync — specs/*.md 에서 두 가지 생성물을 다시 만든다. LLM 을 쓰지 않는다.
//   1) .claude/rules/speclite/<스펙>.md : 경로 한정 규칙. 그 스펙이 닿은 파일을 Claude 가
//      읽거나 고치는 순간, 그때의 결정과 남은 것이 컨텍스트에 들어온다.
//   2) specs/INDEX.md : 사람이 보는 원장 — 남은 것 전부, 열린 스펙, 전체 목록.
// 정본은 스펙 파일이다. 생성물은 지우고 다시 만들어도 같다.
// 사용: node sync.mjs <프로젝트 루트>   |   node sync.mjs --selftest
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MARK = '<!-- speclite 생성물 — 직접 고치지 않는다. 고칠 곳은 스펙 파일이다. -->';
const RULE_DIR = '.claude/rules/speclite';
const slash = (p) => p.replace(/\\/g, '/');

function parseSpec(root, file) {
  const lines = fs.readFileSync(path.join(root, 'specs', file), 'utf8').split(/\r?\n/);
  const spec = { file, rel: `specs/${file}`, title: file, superseded: false, touched: [], decisions: [], open: [], openAc: 0 };
  let section = '';
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^# /.test(line) && spec.title === file) spec.title = line.slice(2).trim();
    else if (/^## /.test(line)) section = line.slice(3).trim();
    else if (/^대체됨:/.test(line)) spec.superseded = true;
    else if (/^닿는 곳:/.test(line)) {
      spec.touched = line.slice(line.indexOf(':') + 1).split(',').map((s) => slash(s.replace(/`/g, '').trim())).filter(Boolean);
    } else if (/^- \[ \] R\d+/.test(line)) spec.open.push(line.replace(/^- \[ \] /, ''));
    else if (/^- \[ \] A\d+/.test(line)) spec.openAc += 1;
    else if (section === '결정' && /^- /.test(line)) spec.decisions.push(line.slice(2));
  }
  // 남은 것의 근거(파일:줄)에서 실제로 있는 파일만 경로로 쓴다 — 버전 번호·코드값 오탐을 막는다.
  const evidence = new Set();
  for (const item of spec.open) {
    for (const m of item.matchAll(/([\w가-힣.@/\\-]+\.[A-Za-z0-9]+)(?::\d+)?/g)) {
      const p = slash(m[1]).replace(/^\.\//, '');
      if (fs.existsSync(path.join(root, p)) && fs.statSync(path.join(root, p)).isFile()) evidence.add(p);
    }
  }
  spec.paths = [...new Set([...spec.touched, ...evidence])].sort();
  return spec;
}

// 규칙의 paths 는 glob 이다. '[' 는 대괄호식으로 읽히므로 문서대로 이스케이프한다.
const yamlPath = (p) => `  - '${p.replace(/\[/g, '\\[').replace(/'/g, "''")}'`;

function ruleText(spec) {
  const out = ['---', 'paths:', ...spec.paths.map(yamlPath), '---', MARK, `# 이 파일에는 전에 정한 것이 있다 — ${spec.title}`, '', `출처: ${spec.rel}`];
  if (spec.decisions.length) out.push('', '그때의 결정', ...spec.decisions.map((d) => `- ${d}`));
  if (spec.open.length) out.push('', '아직 남은 것', ...spec.open.map((r) => `- ${r}`));
  out.push('',
    '지금 하려는 일이 위 결정을 뒤집으면, 고치기 전에 그때 무엇을 왜 정했는지 알리고 뒤집을지 묻는다.',
    '위 남은 것에 걸리면, 지금 어떤 상태인지 알리고 이번에 어떻게 할지 묻는다.',
    '`(답)`·`(변경)`은 사람이 정한 것이고 `(가정)`은 묻지 않고 정했던 것이다 — 알릴 때 그 차이를 함께 말한다.',
    '읽기만 하거나 위 항목과 무관한 수정이면 언급하지 않는다.', '');
  return out.join('\n');
}

function indexText(specs) {
  const live = specs.filter((s) => !s.superseded);
  const open = live.flatMap((s) => s.open.map((r) => `- ${r} — ${s.rel}`));
  const wip = live.filter((s) => s.openAc > 0);
  const out = [MARK, '# 스펙 원장', '', `## 남은 것 (${open.length}건)`, ...(open.length ? open : ['- 없음']), '',
    `## 열려 있는 스펙 (${wip.length}건)`, ...(wip.length ? wip.map((s) => `- ${s.title} · 완료 조건 ${s.openAc}개 남음 — ${s.rel}`) : ['- 없음']), '',
    `## 전체 (최신순 ${live.length}건 · 대체됨 ${specs.length - live.length}건 제외)`,
    ...live.map((s) => `- ${s.title} · 결정 ${s.decisions.length} · 남은 것 ${s.open.length}${s.touched.length ? ` · 닿는 곳: ${s.touched.join(', ')}` : ''} — ${s.rel}`), ''];
  return out.join('\n');
}

function writeIfChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

export function sync(root) {
  const specDir = path.join(root, 'specs');
  if (!fs.existsSync(specDir)) return { specs: 0, rules: 0, removed: 0, open: 0 };
  const files = fs.readdirSync(specDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md').sort().reverse();
  const specs = files.map((f) => parseSpec(root, f));
  const ruleDir = path.join(root, RULE_DIR);
  const keep = new Set();
  for (const s of specs) {
    if (s.superseded || !s.paths.length || (!s.decisions.length && !s.open.length)) continue;
    keep.add(s.file);
    writeIfChanged(path.join(ruleDir, s.file), ruleText(s));
  }
  let removed = 0; // 생성 표식이 있는 파일만 지운다 — 사람이 둔 규칙은 건드리지 않는다.
  if (fs.existsSync(ruleDir)) {
    for (const f of fs.readdirSync(ruleDir)) {
      const p = path.join(ruleDir, f);
      if (!keep.has(f) && f.endsWith('.md') && fs.readFileSync(p, 'utf8').includes(MARK)) { fs.unlinkSync(p); removed += 1; }
    }
  }
  writeIfChanged(path.join(specDir, 'INDEX.md'), indexText(specs));
  return { specs: specs.length, rules: keep.size, removed, open: specs.filter((s) => !s.superseded).reduce((n, s) => n + s.open.length, 0) };
}

function selftest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'speclite-'));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  put('src/order/list.py', ''); put('src/app/[id]/page.tsx', ''); put('db/guard.py', '');
  put('specs/2026-11-20-order-list.md', '# 주문 목록\n대체됨: → specs/2026-12-01-order-search.md\n\n## 결정\n- D1 정렬은 주문일 내림차순이다 (답)\n\n## 완료 조건\n- [x] A1 빈 목록 → t.py::a\n닿는 곳: src/order/list.py\n');
  put('specs/2026-12-01-order-search.md', '# 주문 검색\n잇는 스펙: specs/2026-11-20-order-list.md (대체)\n\n## 결정\n- D1 검색은 부분 일치다 (답)\n- D2 정렬은 관련도순이다 (변경) — "최신순은 쓸모없다"\n\n## 완료 조건\n- [x] A1 빈 검색어 → t.py::b\n- [ ] A2 결과 없음\n\n## 남은 것\n- [ ] R1 (미검증) 운영 데이터 정렬 속도 — src/order/list.py:40 1만 건 미측정\n- [x] R2 (보류) 닫힌 항목 → 기각: 재현 안 됨\n닿는 곳: src/order/list.py, src/app/[id]/page.tsx\n');
  put('specs/2026-12-02-db-guard.md', '# DB 가드 정책 조사\n\n## 남은 것\n- [ ] R1 (보류) 조회 차단 여부 미결 — db/guard.py:12 조회 갈래가 둘, 버전 1.0.18 과 무관\n');
  put('.claude/rules/speclite/2026-11-20-order-list.md', `${MARK}\nstale`);
  put('.claude/rules/speclite/mine.md', '사람이 둔 규칙');
  const r1 = sync(root);
  const rule = fs.readFileSync(path.join(root, RULE_DIR, '2026-12-01-order-search.md'), 'utf8');
  const guard = fs.readFileSync(path.join(root, RULE_DIR, '2026-12-02-db-guard.md'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'specs/INDEX.md'), 'utf8');
  const before = fs.statSync(path.join(root, 'specs/INDEX.md')).mtimeMs;
  const r2 = sync(root);
  const checks = [
    ['스펙 3개·규칙 2개·열린 항목 2건', r1.specs === 3 && r1.rules === 2 && r1.open === 2],
    ['대체된 스펙의 낡은 규칙만 지운다', r1.removed === 1 && fs.existsSync(path.join(root, RULE_DIR, 'mine.md'))],
    ['닿는 곳이 paths 가 된다', rule.includes("  - 'src/order/list.py'")],
    ['대괄호 경로를 이스케이프한다', rule.includes("  - 'src/app/\\[id]/page.tsx'")],
    ['결정과 열린 남은 것만 싣는다', rule.includes('D2 정렬은 관련도순이다 (변경)') && rule.includes('R1 (미검증)') && !rule.includes('R2')],
    ['근거의 실제 파일만 경로로 쓴다', guard.includes("  - 'db/guard.py'") && !guard.includes('1.0.18\'')],
    ['원장에 남은 것 2건·열린 스펙 1건', index.includes('## 남은 것 (2건)') && index.includes('## 열려 있는 스펙 (1건)') && index.includes('대체됨 1건 제외')],
    ['다시 돌려도 바뀌지 않는다', r2.removed === 0 && fs.statSync(path.join(root, 'specs/INDEX.md')).mtimeMs === before],
    ['specs/ 가 없으면 아무것도 하지 않는다', sync(path.join(root, 'none')).specs === 0],
  ];
  fs.rmSync(root, { recursive: true, force: true });
  for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  const failed = checks.filter(([, ok]) => !ok).length;
  console.log(failed ? `selftest: ${failed}건 실패` : `selftest: ${checks.length}/${checks.length} 통과`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === '--selftest') selftest();
else {
  const r = sync(path.resolve(process.argv[2] || '.'));
  console.log(`speclite sync: 스펙 ${r.specs} · 규칙 ${r.rules}${r.removed ? ` (낡은 규칙 ${r.removed} 삭제)` : ''} · 남은 것 ${r.open}`);
}
