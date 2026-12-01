#!/usr/bin/env node
// speclite sync — specs/*.md 에서 두 가지 생성물을 다시 만든다. LLM 을 쓰지 않는다.
//   1) .claude/rules/speclite/<스펙>.md : 경로 한정 규칙. 그 스펙이 닿은 파일을 Claude 가
//      읽거나 고치는 순간, 그때의 결정과 남은 것이 컨텍스트에 들어온다.
//   2) specs/INDEX.md : 사람이 보는 원장 — 남은 것 전부, 열린 스펙, 전체 목록.
// 정본은 스펙 파일이다. 생성물은 지우고 다시 만들어도 같다.
// 조용히 안 뜨게 될 것(묶이지 않은 스펙 · 닿는 곳의 없는 경로 · 읽지 않은 줄 · 덮어쓰지 않은 파일)은 막지 않고 출력으로 알리기만 한다.
// 사용: node sync.mjs <프로젝트 루트>   |   node sync.mjs --selftest
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MARK = '<!-- speclite 생성물 — 직접 고치지 않는다. 고칠 곳은 스펙 파일이다. -->';
const RULE_DIR = '.claude/rules/speclite';
const slash = (p) => p.replace(/\\/g, '/');
const isFile = (root, rel) => { try { return fs.statSync(path.join(root, rel)).isFile(); } catch { return false; } };

// 루트 기준 상대 경로로 다듬는다('./a' 는 규칙에서 걸리지 않는다). 규칙은 루트 아래만 본다 — '../' 로 벗어나면 버린다.
// 루트 아래를 가리키는 절대 경로는 상대 경로로 바꾸고, 그 밖의 절대 경로는 앞의 '/' 를 떼어 루트에서 시작해 적은 것('/src/a.py')으로 읽는다.
function toRel(root, p) {
  let q = slash(p.trim());
  if (path.isAbsolute(q)) { const r = slash(path.relative(root, q)); q = r.startsWith('..') ? q.replace(/^\/+/, '') : r; }
  q = path.posix.normalize(q).replace(/\/$/, '');
  return q === '.' || q === '..' || q.startsWith('../') ? '' : q;
}

// 남은 것의 근거(파일:줄)에서 실제로 있는 파일만 경로로 쓴다 — 버전 번호·코드값 오탐을 막는다.
// 경로 글자에 괄호류를 넣어 src/app/[id]/page.tsx 가 '/page.tsx' 로 잘리지 않게 하고,
// 앞뒤에 붙은 괄호와 조사(`없음(src/a.py:7)`, `list.py에서`)는 벗겨 가며 있는 파일을 찾는다.
function evidencePaths(root, text) {
  const hit = new Set();
  const peel = (s) => s.replace(/^[([{]+/, '').replace(/[)\]}.]+$/, '');
  const find = (c) => {
    for (let i = 0; i < 8 && c; i += 1) {
      const rel = toRel(root, c);
      if (rel && isFile(root, rel)) return rel;
      if (!/[가-힣]$/.test(c)) return '';
      c = peel(c.slice(0, -1));
    }
    return '';
  };
  for (const m of text.matchAll(/([\w가-힣.@/\\()[\]{}+~-]+)(:\d+|#L\d+)?/g)) {
    if (!m[2] && !/[./\\]/.test(m[1])) continue; // 줄 번호도 구분자도 없는 낱말은 경로로 보지 않는다
    const cands = [m[1], peel(m[1]), ...[...m[1].matchAll(/\(/g)].map((x) => peel(m[1].slice(x.index + 1)))];
    for (const c of cands) { const rel = find(c); if (rel) { hit.add(rel); break; } }
  }
  return hit;
}

// 표식처럼 보이는데 꼴이 달라 표식으로 읽히지 않는 줄. 고쳐 읽지 않는다(형식은 하나다) — 조용히 지나치지 않고 줄 번호로 알린다.
function nearMiss(line, section) {
  if (/^#{2,6}\s*(요구|결정)/.test(line)) return !/^## +(요구|결정)$/.test(line); // '## 결정 사항', '### 결정'
  if (/^\s*[-*+]\s*\[\s?\]/.test(line)) return !/^- \[ \] [RA]\d+/.test(line); // 열린 체크박스인데 '- [ ] R1'·'- [ ] A1' 꼴이 아니다
  if (/^\s*[-*+]\s*\**D\d+\s/.test(line)) return !(section === '결정' && /^- /.test(line)); // D 번호 줄이 '## 결정' 밖에 있다
  // 백틱으로 감싼 `닿는 곳:`·`대체됨:`은 표식을 말하는 문장이다 — 후보로 보지 않는다.
  if (/^\s*[-*+]?\s*\**닿는\s*곳\**\s*:/.test(line)) return !/^닿는 곳:/.test(line);
  if (/^\s*[-*+]?\s*\**대체됨\**\s*:/.test(line)) return !(!section && /^대체됨:/.test(line)); // 첫 '## ' 뒤에 왔다
  return false;
}

function parseSpec(root, file) {
  const lines = fs.readFileSync(path.join(root, 'specs', file), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const spec = { file, rel: `specs/${file}`, title: file, superseded: '', touched: [], decisions: [], open: [], openAc: 0, unread: [] };
  let section = '';
  let tail = null; // 바로 앞 항목이 든 목록. 들여 쓴 다음 줄을 그 항목에 잇는다 — 한 항목은 세 줄까지 쓸 수 있다.
  for (const [n, raw] of lines.entries()) {
    const line = raw.trimEnd();
    const heading = /^## /.test(line);
    if (section === '요구' && !heading) continue; // 요구는 사용자가 쓴 원문이다 — 그 안의 줄을 표식으로 읽지 않는다.
    if (nearMiss(line, section)) spec.unread.push(n + 1); // 알리기만 한다 — 그 줄을 어떻게 읽는지는 아래 그대로다.
    if (tail && /^\s+\S/.test(line) && !/^\s+- \[[ xX]\] /.test(line)) { tail[tail.length - 1] += ` ${line.trim().replace(/^- /, '')}`; continue; }
    tail = null;
    if (heading) section = line.slice(3).trim();
    else if (/^# /.test(line) && spec.title === file) spec.title = line.slice(2).trim();
    else if (!section && /^대체됨:/.test(line)) spec.superseded = line.slice(line.indexOf(':') + 1).trim() || '→';
    else if (/^닿는 곳:/.test(line)) { // 줄이 여럿이면 합친다 — 이어서 한 세션이 한 줄을 더 붙여도 앞 줄의 경로가 남는다.
      spec.touched = [...new Set([...spec.touched, ...line.slice(line.indexOf(':') + 1).split(',').map((s) => toRel(root, s.replace(/`/g, ''))).filter(Boolean)])];
    } else if (/^- \[ \] R\d+/.test(line)) { spec.open.push(line.replace(/^- \[ \] /, '')); tail = spec.open; }
    else if (/^- \[ \] A\d+/.test(line)) spec.openAc += 1;
    else if (section === '결정' && /^- /.test(line)) { spec.decisions.push(line.slice(2)); tail = spec.decisions; }
  }
  const evidence = spec.open.flatMap((item) => [...evidencePaths(root, item)]);
  spec.paths = [...new Set([...spec.touched, ...evidence])].sort();
  return spec;
}

// 규칙의 paths 는 gitignore 식 glob 이다(문서 + Claude Code 2.1.333 실측).
//   '['          대괄호식으로 읽힌다 → 문서대로 '\[' 로 이스케이프한다.
//   '{' '}' ','  중괄호 전개·쉼표 분리에 먹혀 글자 그대로 쓸 길이 없다 → 한 글자 와일드카드 '?' 로 바꾼다.
//   '/' 없는 이름  어느 깊이에서나 걸린다(README.md 가 모든 README.md 에) → 앞에 '/' 를 붙여 루트에 고정한다.
const globOf = (p) => (p.includes('/') ? p : `/${p}`).replace(/\[/g, '\\[').replace(/[{},]/g, '?');
const yamlPath = (p) => `  - '${globOf(p).replace(/'/g, "''")}'`;

function ruleText(spec) {
  const decisions = spec.superseded ? [] : spec.decisions; // 대체된 스펙은 결정을 내리고 남은 것만 싣는다.
  const out = ['---', 'paths:', ...spec.paths.map(yamlPath), '---', MARK, `# 이 파일에는 전에 정한 것이 있다 — ${spec.title}`, '', `출처: ${spec.rel}`];
  if (spec.superseded) out.push(`대체됨: ${spec.superseded} — 결정은 그쪽을 따른다. 아래 남은 것은 아직 닫히지 않았다.`);
  if (decisions.length) out.push('', '그때의 결정', ...decisions.map((d) => `- ${d}`));
  if (spec.open.length) out.push('', '아직 남은 것', ...spec.open.map((r) => `- ${r}`));
  out.push('');
  if (decisions.length) out.push('지금 하려는 일이 위 결정을 뒤집으면, 고치기 전에 그때 무엇을 왜 정했는지 알리고 뒤집을지 묻는다.');
  if (spec.open.length) out.push('위 남은 것에 걸리면, 지금 어떤 상태인지 알리고 이번에 어떻게 할지 묻는다.');
  out.push('이 규칙이 수정 뒤에야 떴다면(읽지 않고 바로 고친 경우), 방금 바꾼 것이 위 항목에 걸리는지 보고 걸리면 알린 뒤 그대로 둘지 묻는다.');
  if (decisions.length) out.push('`(답)`·`(변경)`은 사람이 정한 것이고 `(가정)`은 묻지 않고 정했던 것이다 — 알릴 때 그 차이를 함께 말한다.');
  out.push('읽기만 하거나 위 항목과 무관한 수정이면 언급하지 않는다.', '');
  return out.join('\n');
}

function indexText(specs) {
  const live = specs.filter((s) => !s.superseded);
  // 대체는 결정을 내릴 뿐 남은 것을 닫지 않는다 — 대체된 스펙의 열린 항목도 닫힐 때까지 싣는다.
  const open = specs.flatMap((s) => s.open.map((r) => `- ${r} — ${s.rel}${s.superseded ? ' (대체된 스펙)' : ''}`));
  const wip = live.filter((s) => s.openAc > 0);
  const out = [MARK, '# 스펙 원장', '', `## 남은 것 (${open.length}건)`, ...(open.length ? open : ['- 없음']), '',
    `## 열려 있는 스펙 (${wip.length}건)`, ...(wip.length ? wip.map((s) => `- ${s.title} · 완료 조건 ${s.openAc}개 남음 — ${s.rel}`) : ['- 없음']), '',
    `## 전체 (최신순 ${live.length}건 · 대체됨 ${specs.length - live.length}건 제외)`,
    ...live.map((s) => `- ${s.title} · 결정 ${s.decisions.length} · 남은 것 ${s.open.length}${s.touched.length ? ` · 닿는 곳: ${s.touched.join(', ')}` : ''} — ${s.rel}`), ''];
  return out.join('\n');
}

// 내용이 같으면 쓰지 않는다(멱등). 생성 표식이 없는 파일은 사람이 둔 것이다 — 덮어쓰지 않고 null 을 돌려 알리게 한다.
function writeIfChanged(file, text) {
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file, 'utf8');
    if (old === text) return false;
    if (old.trim() && !old.includes(MARK)) return null;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

export function sync(root) {
  const specDir = path.join(root, 'specs');
  if (!fs.existsSync(specDir)) return { specs: 0, rules: 0, removed: 0, open: 0, unbound: [], missing: [], unread: [], kept: [] };
  // specs/ 바로 아래의 파일만 읽는다 — '.md' 로 끝나는 디렉터리에 멈추지 않는다.
  const files = fs.readdirSync(specDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md' && isFile(root, `specs/${f}`)).sort().reverse();
  const specs = files.map((f) => parseSpec(root, f));
  const ruleDir = path.join(root, RULE_DIR);
  const live = (s) => (s.superseded ? 0 : s.decisions.length); // 규칙에 실을 결정 수. 대체된 스펙은 결정을 내린다.
  const keep = new Set();
  const kept = []; // 같은 이름으로 사람이 둔 파일 — 쓰지 않고 알린다.
  for (const s of specs) {
    if (!s.paths.length || (!live(s) && !s.open.length)) continue;
    if (writeIfChanged(path.join(ruleDir, s.file), ruleText(s)) === null) kept.push(`${RULE_DIR}/${s.file}`);
    else keep.add(s.file);
  }
  let removed = 0; // 생성 표식이 있는 파일만 지운다 — 사람이 둔 규칙은 건드리지 않는다.
  if (fs.existsSync(ruleDir)) {
    for (const f of fs.readdirSync(ruleDir)) {
      const p = path.join(ruleDir, f);
      if (!keep.has(f) && f.endsWith('.md') && isFile(root, `${RULE_DIR}/${f}`) && fs.readFileSync(p, 'utf8').includes(MARK)) { fs.unlinkSync(p); removed += 1; }
    }
  }
  if (writeIfChanged(path.join(specDir, 'INDEX.md'), indexText(specs)) === null) kept.push('specs/INDEX.md');
  // 아래 셋은 조용히 안 뜨게 되는 경우다. 막지 않고 알리기만 한다.
  // unbound: 실을 것은 있는데 경로를 하나도 못 찾은 스펙. 결정만 있는 스펙은 끝난 것만 본다 — 진행 중이면 닿는 곳이 아직 없는 것이 정상이다.
  const unbound = specs.filter((s) => !s.paths.length && (s.open.length || (live(s) && !s.openAc))).map((s) => s.rel);
  // missing: 닿는 곳이 가리키는 경로가 지금은 없다(옮김·이름 바꿈·오타). glob 으로 적은 것은 보지 않는다.
  const missing = specs.filter((s) => live(s) || s.open.length)
    .flatMap((s) => s.touched.filter((p) => !/[*?]/.test(p) && !fs.existsSync(path.join(root, p))).map((p) => `${s.rel} → ${p}`));
  // unread: 표식처럼 보이지만 표식으로 읽지 않은 줄(파일:줄 번호).
  const unread = specs.filter((s) => s.unread.length).map((s) => `${s.rel}:${s.unread.join(',')}`);
  return { specs: specs.length, rules: keep.size, removed, open: specs.reduce((n, s) => n + s.open.length, 0), unbound, missing, unread, kept };
}

function fixtures(base) {
  const putIn = (dir) => (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const pathsOf = (rule) => rule.split('---')[1];

  // 1) 기본 흐름
  const root = path.join(base, 'basic');
  const put = putIn(root);
  put('src/order/list.py', ''); put('src/app/[id]/page.tsx', ''); put('db/guard.py', '');
  put('specs/2026-11-20-order-list.md', '# 주문 목록\n대체됨: → specs/2026-12-01-order-search.md\n\n## 결정\n- D1 정렬은 주문일 내림차순이다 (답)\n\n## 완료 조건\n- [x] A1 빈 목록 → t.py::a\n닿는 곳: src/order/list.py\n');
  put('specs/2026-12-01-order-search.md', '# 주문 검색\n잇는 스펙: specs/2026-11-20-order-list.md (대체)\n\n## 결정\n- D1 검색은 부분 일치다 (답)\n- D2 정렬은 관련도순이다 (변경) — "최신순은 쓸모없다"\n\n## 완료 조건\n- [x] A1 빈 검색어 → t.py::b\n- [ ] A2 결과 없음\n\n## 남은 것\n- [ ] R1 (미검증) 운영 데이터 정렬 속도 — src/order/list.py:40 1만 건 미측정\n- [x] R2 (보류) 닫힌 항목 → 기각: 재현 안 됨\n닿는 곳: src/order/list.py, src/app/[id]/page.tsx\n');
  put('specs/2026-12-02-db-guard.md', '# DB 가드 정책 조사\n\n## 남은 것\n- [ ] R1 (보류) 조회 차단 여부 미결 — db/guard.py:12 조회 갈래가 둘, 버전 1.0.18 과 무관\n');
  put('.claude/rules/speclite/2026-11-20-order-list.md', `${MARK}\nstale`);
  put('.claude/rules/speclite/mine.md', '사람이 둔 규칙');
  const r1 = sync(root);
  const rule = read(root, `${RULE_DIR}/2026-12-01-order-search.md`);
  const guard = read(root, `${RULE_DIR}/2026-12-02-db-guard.md`);
  const index = read(root, 'specs/INDEX.md');
  const before = fs.statSync(path.join(root, 'specs/INDEX.md')).mtimeMs;
  const r2 = sync(root);

  // 2) 경로와 표식의 가장자리 — 규칙이 엉뚱한 파일에 뜨거나 조용히 안 뜨던 경우들
  const edge = path.join(base, 'edge');
  const putE = putIn(edge);
  for (const f of ['README.md', 'page.tsx', 'Dockerfile', '.env', 'src/a.py', 'src/b.py', 'src/app/[id]/page.tsx', 'src/app/(shop)/cart.tsx', 'src/{tpl}/x.py']) putE(f, '');
  putIn(base)('outside.py', '');
  putE('specs/2026-12-01-root.md', '\uFEFF# 루트 파일\n\n## 결정\n- D1 진입점은 README 다 (답)\n닿는 곳: README.md, ./src/a.py, src/{tpl}/x.py\n');
  putE('specs/2026-12-02-evidence.md', '# 근거 경로\n\n## 남은 것\n- [ ] R1 (보류) 동적 라우트 미검증(src/app/[id]/page.tsx:12)에서 파라미터를 안 본다\n- [ ] R2 (보류) 이미지 고정 안 됨 — Dockerfile:3 과 .env:1 의 키\n- [ ] R3 (보류) 장바구니 — src/app/(shop)/cart.tsx에서 합계가 틀린다\n- [ ] R4 (보류) 바깥 파일 — ../outside.py:1 과 버전 1.0.18\n');
  putE('specs/2026-12-03-multiline.md', '# 여러 줄\n\n## 결정\n- D1 정렬은 관련도순이다 (변경)\n  근거: "최신순은 쓸모없다" · 버린 대안: 최신순\n\n## 남은 것\n- [ ] R1 (미검증) 운영 데이터 정렬 속도\n  src/b.py:40 1만 건 미측정\n');
  putE('specs/2026-12-04-old.md', '# 옛 스펙\n대체됨: → specs/2026-12-05-new.md\n\n## 결정\n- D1 옛 결정이다 (답)\n\n## 남은 것\n- [ ] R1 (보류) 널 처리 없음 — src/a.py:7 빈 입력에서 죽는다\n닿는 곳: src/a.py\n');
  putE('specs/2026-12-06-typo.md', '# 경로 오타\n\n## 남은 것\n- [ ] R1 (보류) 정렬이 느리다 — src/lst.py:40 없는 파일을 가리킨다\n');
  putE('specs/2026-12-05-new.md','# 새 스펙\n잇는 스펙: specs/2026-12-04-old.md (대체)\n\n## 요구\n아래 목록대로 해 줘\n대체됨: 표시는 빨간색으로\n- [ ] R9 요구에 붙여 넣은 체크리스트\n- [ ] A9 이것도 요구의 일부\n\n## 결정\n- D1 새 결정이다 (답)\n닿는 곳: src/a.py\n');
  const r3 = sync(edge);
  const rootRule = read(edge, `${RULE_DIR}/2026-12-01-root.md`);
  const evPaths = pathsOf(read(edge, `${RULE_DIR}/2026-12-02-evidence.md`));
  const multi = read(edge, `${RULE_DIR}/2026-12-03-multiline.md`);
  const oldRule = read(edge, `${RULE_DIR}/2026-12-04-old.md`);
  const index2 = read(edge, 'specs/INDEX.md');

  // 3) 조용히 빠지던 것 — 표식이 어긋난 줄, 여러 줄의 닿는 곳, 없어진 경로, 사람이 둔 같은 이름의 파일
  const drift = path.join(base, 'drift');
  const putD = putIn(drift);
  for (const f of ['src/a.py', 'src/b.py', 'src/c.py']) putD(f, '');
  putD('specs/2026-12-01-resume.md', '# 이어서 한 스펙\n\n## 결정\n- D1 첫 세션의 결정이다 (답)\n\n## 완료 조건\n- [x] A1 첫 조건 → t.py::a\n닿는 곳: src/a.py\n- [x] A2 둘째 조건 → t.py::b\n닿는 곳: src/b.py\n');
  putD('specs/2026-12-02-marks.md', '# 표식이 어긋난 스펙\n\n## 요구\n* [ ] 요구에 붙여 넣은 할 일\n### 결정 메모도 요구의 일부\n\n## 결정 사항\n- D1 절 이름이 달라 빠지는 결정 (답)\n\n## 범위 밖\n- `닿는 곳:` 줄을 말하는 문장은 표식이 아니다\n\n## 남은 것\n* [ ] R1 (보류) 별표 불릿 — src/c.py:1\n- [ ] **R2** (보류) 굵은 번호 — src/c.py:2\n- [ ] R3 (보류) 맞게 쓴 줄 — src/c.py:3\n  - [ ] R4 (보류) 들여 쓴 체크박스 — src/c.py:4\n- [ ] (보류) 번호 없는 줄 — src/c.py:5\n대체됨: → specs/x.md\n- 닿는 곳: src/c.py\n');
  putD('specs/2026-12-03-moved.md', '# 파일을 옮긴 스펙\n\n## 결정\n- D1 옮기기 전에 정한 것이다 (답)\n닿는 곳: src/gone.py, src/a.py, src/**/*.py\n');
  putD('specs/2026-12-04-decision-only.md', '# 결정만 남긴 노트\n\n## 결정\n- D1 닿는 곳을 적지 않은 결정이다 (답)\n');
  putD('specs/2026-12-05-wip.md', '# 진행 중인 스펙\n\n## 결정\n- D1 아직 구현 전이다 (답)\n\n## 완료 조건\n- [ ] A1 조건\n');
  putD('specs/2026-12-06-clash.md', '# 이름이 겹친 스펙\n\n## 결정\n- D1 규칙 이름이 사람이 둔 파일과 겹친다 (답)\n닿는 곳: src/b.py\n');
  putD('specs/INDEX.md', '# 손으로 쓴 색인\n');
  putD(`${RULE_DIR}/2026-12-06-clash.md`, '사람이 둔 같은 이름의 규칙');
  fs.mkdirSync(path.join(drift, 'specs/2026-12-07-dir.md'));
  fs.mkdirSync(path.join(drift, RULE_DIR, 'dir.md'));
  const r4 = sync(drift);
  const resume = pathsOf(read(drift, `${RULE_DIR}/2026-12-01-resume.md`));

  // 4) import 만 했을 때
  const imp = path.join(base, 'imp');
  putIn(imp)('specs/2026-01-01-x.md', '# x\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(import.meta.url)};`], { cwd: imp });

  return [
    ['스펙 3개·규칙 2개·열린 항목 2건', r1.specs === 3 && r1.rules === 2 && r1.open === 2],
    ['대체된 스펙의 낡은 규칙만 지운다', r1.removed === 1 && fs.existsSync(path.join(root, RULE_DIR, 'mine.md'))],
    ['닿는 곳이 paths 가 된다', rule.includes("  - 'src/order/list.py'")],
    ['대괄호 경로를 이스케이프한다', rule.includes("  - 'src/app/\\[id]/page.tsx'")],
    ['결정과 열린 남은 것만 싣는다', rule.includes('D2 정렬은 관련도순이다 (변경)') && rule.includes('R1 (미검증)') && !rule.includes('R2')],
    ['근거의 실제 파일만 경로로 쓴다', guard.includes("  - 'db/guard.py'") && !guard.includes('1.0.18\'')],
    ['원장에 남은 것 2건·열린 스펙 1건', index.includes('## 남은 것 (2건)') && index.includes('## 열려 있는 스펙 (1건)') && index.includes('대체됨 1건 제외')],
    ['다시 돌려도 바뀌지 않는다', r2.removed === 0 && fs.statSync(path.join(root, 'specs/INDEX.md')).mtimeMs === before],
    ['specs/ 가 없으면 아무것도 하지 않는다', sync(path.join(root, 'none')).specs === 0],
    ['루트 파일은 루트에 고정하고 ./ 는 뗀다', rootRule.includes("  - '/README.md'") && rootRule.includes("  - 'src/a.py'") && !pathsOf(rootRule).includes('./')],
    ['중괄호 경로는 ? 로 바꾼다', rootRule.includes("  - 'src/?tpl?/x.py'")],
    ['BOM 이 붙어도 제목을 읽는다', index2.includes('- 루트 파일 · 결정 1')],
    ['근거의 괄호·대괄호 경로와 붙은 조사를 읽는다', evPaths.includes("'src/app/\\[id]/page.tsx'") && evPaths.includes("'src/app/(shop)/cart.tsx'") && !evPaths.includes("'/page.tsx'")],
    ['확장자 없는 파일·점 파일은 줄 번호로 읽고 루트 밖은 버린다', evPaths.includes("'/Dockerfile'") && evPaths.includes("'/.env'") && !evPaths.includes('outside')],
    ['들여 쓴 다음 줄을 항목에 잇는다', multi.includes("  - 'src/b.py'") && multi.includes('(변경) 근거: "최신순은 쓸모없다"') && multi.includes('정렬 속도 src/b.py:40 1만 건 미측정')],
    ['대체된 스펙의 남은 것은 닫힐 때까지 남는다', oldRule.includes('R1 (보류) 널 처리 없음') && !oldRule.includes('옛 결정이다') && index2.includes('specs/2026-12-04-old.md (대체된 스펙)')],
    ['요구 원문 안의 줄은 표식으로 읽지 않는다', r3.specs === 6 && r3.rules === 5 && r3.open === 7 && index2.includes('## 열려 있는 스펙 (0건)') && index2.includes('대체됨 1건 제외')],
    ['경로를 못 찾은 남은 것은 원장에 싣고 따로 알린다', r3.unbound.join() === 'specs/2026-12-06-typo.md' && index2.includes('R1 (보류) 정렬이 느리다') && r1.unbound.length === 0],
    ['닿는 곳이 여러 줄이면 합친다', resume.includes("'src/a.py'") && resume.includes("'src/b.py'")],
    ['표식으로 읽지 않은 줄을 줄 번호로 알린다(요구 안의 줄·표식을 말하는 줄은 뺀다)', r4.unread.join() === 'specs/2026-12-02-marks.md:7,8,14,15,17,18,19,20' && r4.open === 1],
    ['닿는 곳의 없는 경로를 알리고 glob 은 보지 않는다', r4.missing.join() === 'specs/2026-12-03-moved.md → src/gone.py'],
    ['결정만 있고 경로가 없는 스펙을 알리되 진행 중인 것은 빼놓는다', r4.unbound.join() === 'specs/2026-12-04-decision-only.md'],
    ['생성 표식이 없는 파일은 덮어쓰지 않고 알린다', r4.kept.join() === `${RULE_DIR}/2026-12-06-clash.md,specs/INDEX.md` && read(drift, 'specs/INDEX.md') === '# 손으로 쓴 색인\n' && read(drift, `${RULE_DIR}/2026-12-06-clash.md`) === '사람이 둔 같은 이름의 규칙'],
    ['.md 로 끝나는 디렉터리가 있어도 멈추지 않는다', r4.specs === 6 && r4.rules === 3],
    ['import 만으로는 아무것도 쓰지 않는다', !fs.existsSync(path.join(imp, 'specs/INDEX.md'))],
  ];
}

function selftest() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'speclite-'));
  let checks; // 픽스처가 도중에 멈춰도 실패로 세고 임시 디렉터리를 치운다.
  try { checks = fixtures(base); } catch (e) { checks = [[`픽스처를 돌리다 멈췄다 — ${e.message}`, false]]; } finally { fs.rmSync(base, { recursive: true, force: true }); }
  for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  const failed = checks.filter(([, ok]) => !ok).length;
  console.log(failed ? `selftest: ${failed}건 실패` : `selftest: ${checks.length}/${checks.length} 통과`);
  process.exit(failed ? 1 : 0);
}

// 직접 실행했을 때만 움직인다 — sync 를 import 해 쓰는 쪽에서 cwd 를 건드리지 않는다.
const isMain = (() => { try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain && process.argv[2] === '--selftest') selftest();
else if (isMain) {
  const root = path.resolve(process.argv[2] || '.');
  if (!fs.existsSync(path.join(root, 'specs'))) console.log(`speclite sync: ${slash(root)}/specs 가 없다 — 만든 것 없음. 프로젝트 루트를 인자로 준다.`);
  else {
    const r = sync(root);
    console.log(`speclite sync: 스펙 ${r.specs} · 규칙 ${r.rules}${r.removed ? ` (낡은 규칙 ${r.removed} 삭제)` : ''} · 남은 것 ${r.open}`);
    if (r.unbound.length) console.log(`  파일에 묶이지 않은 결정·남은 것이 있다(규칙이 없어 파일을 열어도 뜨지 않는다) — 닿는 곳이나 근거에 실제 경로가 있는지 본다: ${r.unbound.join(', ')}`);
    if (r.missing.length) console.log(`  닿는 곳이 가리키는 경로가 없다(그 경로로는 더 뜨지 않는다) — 옮겼으면 닿는 곳을 지금 경로로 고친다: ${r.missing.join(', ')}`);
    if (r.unread.length) console.log(`  표식처럼 보이지만 표식으로 읽지 않은 줄이 있다(파일:줄) — 스펙 형식에 맞춘다: ${r.unread.join(' · ')}`);
    if (r.kept.length) console.log(`  생성 표식이 없는 파일은 덮어쓰지 않았다 — 사람이 둔 것이면 옮기거나 지우고 다시 돌린다: ${r.kept.join(', ')}`);
  }
}
