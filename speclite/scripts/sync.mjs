#!/usr/bin/env node
// speclite sync — specs/*.md 에서 두 가지 생성물을 다시 만든다. LLM 을 쓰지 않는다.
//   1) .claude/rules/speclite/<스펙>.md : 경로 한정 규칙. 그 스펙이 닿은 파일을 Claude 가
//      읽거나 고치는 순간, 그때의 결정과 남은 것의 결론이 컨텍스트에 들어온다. 근거는 스펙에 남는다.
//      같은 폴더의 guide.md 는 그 규칙들을 다루는 법 한 벌이다 — 규칙마다 되풀이하지 않는다.
//   2) specs/INDEX.md : 사람이 보는 원장 — 남은 것 전부, 열린 스펙, 끊긴 것, 전체 목록.
// 정본은 스펙 파일이다. 생성물은 지우고 다시 만들어도 같다.
// 사용: node sync.mjs <프로젝트 루트>   |   node sync.mjs --selftest
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MARK = '<!-- speclite 생성물 — 직접 고치지 않는다. 고칠 곳은 스펙 파일이다. -->';
const RULE_DIR = '.claude/rules/speclite';
const GUIDE = 'guide.md';
const slash = (p) => p.replace(/\\/g, '/');
const isFile = (root, rel) => { try { return fs.statSync(path.join(root, rel)).isFile(); } catch { return false; } };

// 루트 기준 상대 경로로 다듬는다('./a' 는 규칙에서 걸리지 않는다). 루트 밖을 가리키면 버린다 — 규칙은 루트 아래만 본다.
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

// 닫힌 완료 조건(`A1 … → 파일::이름, 파일::이름`)이 가리키는 테스트 파일. 가리킴마다 후보를 낸다 — 적힌 그대로, 그리고 괄호·따옴표를 벗긴 것.
// `→ 수동:` 과 경로 모양이 아닌 글은 가리킴으로 보지 않는다.
function testRefs(item) {
  const at = item.lastIndexOf('→');
  const ref = at < 0 ? '' : item.slice(at + 1).replace(/`/g, '').trim();
  if (!ref || /^수동/.test(ref)) return [];
  const peel = (s) => s.replace(/^[([{'"]+/, '').replace(/[)\]}.'"]+$/, '');
  return ref.split(/,\s+/).map((seg, i) => {
    if (seg.includes('::')) { const f = seg.split('::')[0].trim(); return [f, peel(f), peel(f.split(/\s+/).pop())]; } // 첫 '::' 앞이 파일이다(a.py::Class::method → a.py)
    const first = seg.trim().split(/\s+/)[0];
    return i === 0 && first.includes('/') ? [first, peel(first)] : []; // '::' 없이 쓴 것은 첫 낱말이 경로 모양일 때만 본다
  });
}

// 끊긴 것 — 스펙이 가리키는데 지금은 없는 것. 규칙이 조용히 안 뜨거나, 완료 조건을 지키던 테스트가 사라진 자리다.
// 가리키는 곳이 분명할 때만 판정한다(와일드카드·수동 확인·경로가 아닌 글은 건너뛴다). 막지 않고 알리기만 한다.
function brokenOf(root, spec) {
  const out = new Set();
  const live = !spec.superseded;
  // 닿는 곳: 규칙을 낼 스펙만 본다. 낼 것이 없는 스펙의 옛 경로는 없어져도 잃는 것이 없다.
  if (spec.open.length || (live && spec.decisions.length)) {
    for (const p of spec.touched) if (!/[*?]/.test(p) && !fs.existsSync(path.join(root, p))) out.add(`닿는 곳 ${p} 가 없다`);
  }
  // 닫힌 완료 조건의 테스트 파일: 대체된 스펙의 조건은 더 지킬 것이 아니라 보지 않는다.
  for (const item of live ? spec.done : []) {
    for (const cands of testRefs(item)) {
      const rels = cands.map((c) => toRel(root, c)).filter(Boolean);
      if (rels.length && !rels.some((r) => isFile(root, r))) out.add(`${item.match(/^A\d+/)[0]} 의 테스트 파일 ${rels[0]} 가 없다`);
    }
  }
  // 대체됨이 가리키는 스펙: 옛 결정은 내려갔는데 따를 결정이 없게 된다. `대체됨: 기능 삭제` 같은 사유는 판정하지 않는다.
  const next = spec.superseded.replace(/`/g, '').split(/\s+/).map((t) => t.replace(/^[([]+|[)\].,]+$/g, '')).find((t) => /\.md$/i.test(t));
  const nextRel = next ? toRel(root, next) : '';
  if (nextRel && !isFile(root, nextRel) && !isFile(root, `specs/${nextRel}`)) out.add(`대체됨이 가리키는 ${nextRel} 가 없다`);
  return [...out];
}

function parseSpec(root, file) {
  const lines = fs.readFileSync(path.join(root, 'specs', file), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const spec = { file, rel: `specs/${file}`, title: file, superseded: '', touched: [], decisions: [], open: [], done: [], openAc: 0 };
  let section = '';
  let tail = null; // 바로 앞 항목이 든 목록. 들여 쓴 다음 줄을 그 항목에 잇는다 — 한 항목은 세 줄까지 쓸 수 있다.
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (tail && /^\s+\S/.test(line) && !/^\s+- \[[ xX]\] /.test(line)) { tail[tail.length - 1] += ` ${line.trim().replace(/^- /, '')}`; continue; }
    tail = null;
    if (/^## /.test(line)) section = line.slice(3).trim();
    else if (section === '요구') continue; // 요구는 사용자가 쓴 원문이다 — 그 안의 줄을 표식으로 읽지 않는다.
    else if (/^# /.test(line) && spec.title === file) spec.title = line.slice(2).trim();
    else if (!section && /^대체됨:/.test(line)) spec.superseded = line.slice(line.indexOf(':') + 1).trim() || '→';
    else if (/^닿는 곳:/.test(line)) {
      spec.touched = [...new Set(line.slice(line.indexOf(':') + 1).split(',').map((s) => toRel(root, s.replace(/`/g, ''))).filter(Boolean))];
    } else if (/^- \[ \] R\d+/.test(line)) { spec.open.push(line.replace(/^- \[ \] /, '')); tail = spec.open; }
    else if (/^- \[ \] A\d+/.test(line)) spec.openAc += 1;
    else if (/^- \[[xX]\] A\d+/.test(line)) { spec.done.push(line.replace(/^- \[[xX]\] /, '')); tail = spec.done; } // 닫힌 완료 조건 — 가리키는 테스트 파일만 본다
    else if (section === '결정' && /^- /.test(line)) { spec.decisions.push(line.slice(2)); tail = spec.decisions; }
  }
  const evidence = spec.open.flatMap((item) => [...evidencePaths(root, item)]);
  spec.paths = [...new Set([...spec.touched, ...evidence])].sort();
  spec.broken = brokenOf(root, spec);
  return spec;
}

// 규칙의 paths 는 gitignore 식 glob 이다(문서 + Claude Code 2.1.333 실측).
//   '['          대괄호식으로 읽힌다 → 문서대로 '\[' 로 이스케이프한다.
//   '{' '}' ','  중괄호 전개·쉼표 분리에 먹혀 글자 그대로 쓸 길이 없다 → 한 글자 와일드카드 '?' 로 바꾼다.
//   '/' 없는 이름  어느 깊이에서나 걸린다(README.md 가 모든 README.md 에) → 앞에 '/' 를 붙여 루트에 고정한다.
const globOf = (p) => (p.includes('/') ? p : `/${p}`).replace(/\[/g, '\\[').replace(/[{},]/g, '?');
const yamlPath = (p) => `  - '${globOf(p).replace(/'/g, "''")}'`;

// 규칙은 목차다 — 결론만 싣고 근거·버린 대안·증상은 출처 스펙에 둔다. 규칙은 파일을 열 때마다, 압축 뒤에는 다시 들어오므로
// 실린 글자가 곧 되풀이되는 비용이다. 모양을 알아보지 못한 줄은 자르지 않는다 — 결정 문장이 잘리는 것보다 긴 줄이 낫다.
//
// 결정 `D1 <결정 문장> (태그) — 근거: …`: 태그까지만 남기고 `(가정 · 대안: …)` 의 대안도 뗀다.
// 태그는 앞이 공백이고 답·변경·가정으로 시작하는 괄호 묶음이며, 그 뒤가 줄 끝이거나 ` —`·` 근거:`·` · 버린 대안:` 일 때만 태그로 본다
// (`D6(가정)에 대한 답이다 (답)` 의 앞 괄호는 태그가 아니다).
function decisionHead(item) {
  for (const m of item.matchAll(/\s\((?=답|변경|가정)/g)) {
    const open = m.index + 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < item.length && close < 0; i += 1) {
      if (item[i] === '(') depth += 1;
      else if (item[i] === ')' && (depth -= 1) === 0) close = i;
    }
    if (close < 0 || !/^(\s+(—|근거:|·\s+버린 대안:)|\s*$)/.test(item.slice(close + 1))) continue;
    return `${item.slice(0, open)}(${item.slice(open + 1, close).split(/\s+·\s+대안:/)[0].trim()})`;
  }
  return item;
}

// 남은 것 `R1 (태그) <항목> — <파일:줄> <한 줄>`: 항목과 근거의 첫 `파일:줄` 까지만 남긴다 — 어디 일인지는 보이게 둔다.
function openHead(item) {
  const cuts = [...item.matchAll(/ — (\S+)/g)];
  const at = cuts.find((m) => /[/\\]|\.\w+(:\d+|#L\d+)?$|:\d+$|#L\d+$/.test(m[1]));
  if (at) return `${item.slice(0, at.index)} — ${at[1]}`;
  return cuts.length ? item.slice(0, cuts[0].index) : item;
}

function ruleText(spec) {
  const decisions = spec.superseded ? [] : spec.decisions; // 대체된 스펙은 결정을 내리고 남은 것만 싣는다.
  const out = ['---', 'paths:', ...spec.paths.map(yamlPath), '---', MARK, `# 이 파일에는 전에 정한 것이 있다 — ${spec.title}`, '', `출처: ${spec.rel}`];
  if (spec.superseded) out.push(`대체됨: ${spec.superseded} — 결정은 그쪽을 따른다. 아래 남은 것은 아직 닫히지 않았다.`);
  if (decisions.length) out.push('', '그때의 결정', ...decisions.map((d) => `- ${decisionHead(d)}`));
  if (spec.open.length) out.push('', '아직 남은 것', ...spec.open.map((r) => `- ${openHead(r)}`));
  // 다루는 법 전부는 guide.md 에 있다. 이 한 줄은 그것 없이 이 규칙만 읽혀도 묻고 고치게 하려는 것이다.
  out.push('', '위는 결론만이다. 뒤집거나 걸리면 고치기 전에 출처에서 근거를 읽고 사용자에게 묻는다. 무관하면 언급하지 않는다.', '');
  return out.join('\n');
}

// 규칙을 다루는 법 한 벌. paths 가 모든 규칙의 합집합이라 어느 규칙이 뜨든 함께 뜨고, 규칙이 몇 개 뜨든 한 번만 실린다.
// 이 문장들도 나중 세션의 컨텍스트에 그대로 들어가는 프롬프트다.
function guideText(paths) {
  return ['---', 'paths:', ...paths.map(yamlPath), '---', MARK, '# speclite 규칙을 다루는 법', '',
    '`이 파일에는 전에 정한 것이 있다`로 시작하는 규칙은 스펙의 목차다. 결정과 남은 것의 결론만 싣고, 근거·버린 대안·증상은 규칙의 `출처:` 스펙에 있다.', '',
    '지금 하려는 일이 그 결정을 뒤집으면, 고치기 전에 출처를 읽고 그때 무엇을 왜 정했는지 알린 뒤 뒤집을지 묻는다.',
    '남은 것에 걸리면, 출처에서 지금 어떤 상태인지 보고 알린 뒤 이번에 어떻게 할지 묻는다.',
    '규칙이 수정 뒤에야 떴다면(읽지 않고 바로 고친 경우), 방금 바꾼 것이 그 항목에 걸리는지 보고 걸리면 알린 뒤 그대로 둘지 묻는다.',
    '`(답)`·`(변경)`은 사람이 정한 것이고 `(가정)`은 묻지 않고 정했던 것이다 — 알릴 때 그 차이를 함께 말한다.',
    '읽기만 하거나 그 항목과 무관한 수정이면 언급하지 않고 출처도 열지 않는다.', ''].join('\n');
}

function indexText(specs) {
  const live = specs.filter((s) => !s.superseded);
  // 대체는 결정을 내릴 뿐 남은 것을 닫지 않는다 — 대체된 스펙의 열린 항목도 닫힐 때까지 싣는다.
  const open = specs.flatMap((s) => s.open.map((r) => `- ${r} — ${s.rel}${s.superseded ? ' (대체된 스펙)' : ''}`));
  const wip = live.filter((s) => s.openAc > 0);
  const broken = specs.flatMap((s) => s.broken.map((b) => `- ${b} — ${s.rel}`));
  const out = [MARK, '# 스펙 원장', '', `## 남은 것 (${open.length}건)`, ...(open.length ? open : ['- 없음']), '',
    `## 열려 있는 스펙 (${wip.length}건)`, ...(wip.length ? wip.map((s) => `- ${s.title} · 완료 조건 ${s.openAc}개 남음 — ${s.rel}`) : ['- 없음']), '',
    `## 끊긴 것 (${broken.length}건)`, ...(broken.length ? broken : ['- 없음']), '',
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
  if (!fs.existsSync(specDir)) return { specs: 0, rules: 0, removed: 0, open: 0, unbound: [], broken: [] };
  const files = fs.readdirSync(specDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md').sort().reverse();
  const specs = files.map((f) => parseSpec(root, f));
  const ruleDir = path.join(root, RULE_DIR);
  const keep = new Set();
  for (const s of specs) {
    const decisions = s.superseded ? 0 : s.decisions.length;
    if (!s.paths.length || (!decisions && !s.open.length)) continue;
    keep.add(s.file);
    writeIfChanged(path.join(ruleDir, s.file), ruleText(s));
  }
  const rules = keep.size;
  if (rules) { // 다루는 법은 규칙이 있는 동안만 둔다. 규칙이 다 없어지면 아래에서 함께 지워진다.
    writeIfChanged(path.join(ruleDir, GUIDE), guideText([...new Set(specs.filter((s) => keep.has(s.file)).flatMap((s) => s.paths))].sort()));
    keep.add(GUIDE);
  }
  let removed = 0; // 생성 표식이 있는 파일만 지운다 — 사람이 둔 규칙은 건드리지 않는다.
  if (fs.existsSync(ruleDir)) {
    for (const f of fs.readdirSync(ruleDir)) {
      const p = path.join(ruleDir, f);
      if (!keep.has(f) && f.endsWith('.md') && fs.readFileSync(p, 'utf8').includes(MARK)) { fs.unlinkSync(p); removed += 1; }
    }
  }
  writeIfChanged(path.join(specDir, 'INDEX.md'), indexText(specs));
  // 남은 것은 있는데 경로를 하나도 못 찾은 스펙 — 원장에만 있고 파일을 열어도 뜨지 않는다. 막지 않고 알리기만 한다.
  const unbound = specs.filter((s) => s.open.length && !s.paths.length).map((s) => s.rel);
  const broken = specs.flatMap((s) => s.broken.map((b) => `${b} — ${s.rel}`)); // 원장의 «끊긴 것»과 같은 줄
  return { specs: specs.length, rules, removed, open: specs.reduce((n, s) => n + s.open.length, 0), unbound, broken };
}

function selftest() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'speclite-'));
  const putIn = (dir) => (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const pathsOf = (rule) => rule.split('---')[1];

  // 1) 기본 흐름
  const root = path.join(base, 'basic');
  const put = putIn(root);
  put('src/order/list.py', ''); put('src/app/[id]/page.tsx', ''); put('db/guard.py', ''); put('t.py', '');
  put('specs/2026-11-20-order-list.md', '# 주문 목록\n대체됨: → specs/2026-12-01-order-search.md\n\n## 결정\n- D1 정렬은 주문일 내림차순이다 (답)\n\n## 완료 조건\n- [x] A1 빈 목록 → t.py::a\n닿는 곳: src/order/list.py\n');
  put('specs/2026-12-01-order-search.md', '# 주문 검색\n잇는 스펙: specs/2026-11-20-order-list.md (대체)\n\n## 결정\n- D1 검색은 부분 일치다 (답)\n- D2 정렬은 관련도순이다 (변경) — "최신순은 쓸모없다"\n\n## 완료 조건\n- [x] A1 빈 검색어 → t.py::b\n- [ ] A2 결과 없음\n\n## 남은 것\n- [ ] R1 (미검증) 운영 데이터 정렬 속도 — src/order/list.py:40 1만 건 미측정\n- [x] R2 (보류) 닫힌 항목 → 기각: 재현 안 됨\n닿는 곳: src/order/list.py, src/app/[id]/page.tsx\n');
  put('specs/2026-12-02-db-guard.md', '# DB 가드 정책 조사\n\n## 남은 것\n- [ ] R1 (보류) 조회 차단 여부 미결 — db/guard.py:12 조회 갈래가 둘, 버전 1.0.18 과 무관\n');
  put('.claude/rules/speclite/2026-11-20-order-list.md', `${MARK}\nstale`);
  put('.claude/rules/speclite/mine.md', '사람이 둔 규칙');
  const r1 = sync(root);
  const rule = read(root, `${RULE_DIR}/2026-12-01-order-search.md`);
  const guard = read(root, `${RULE_DIR}/2026-12-02-db-guard.md`);
  const index = read(root, 'specs/INDEX.md');
  const howto = read(root, `${RULE_DIR}/${GUIDE}`);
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

  // 3) 끊긴 것 — 스펙이 가리키는데 지금은 없는 것. 가리키는 곳이 분명하지 않은 것은 잡지 않는다.
  const drift = path.join(base, 'drift');
  const putD = putIn(drift);
  for (const f of ['src/pay.py', 'src/lib/x.py', 'tests/test_ok.py', 'tests/my test.py']) putD(f, '');
  putD('specs/2026-12-01-moved.md', '# 결제 재시도\n\n## 결정\n- D1 재시도는 3회다 (변경)\n\n## 완료 조건\n- [x] A1 3회 실패 시 중단 → tests/test_ok.py::TestRetry::test_stop\n- [x] A2 간격은 지수로 늘린다 → tests/test_gone.py::test_a, tests/test_ok.py::test_b\n- [x] A3 화면 문구 → 수동: tests/none.py::test_x 를 손으로 돌려 봄\n- [x] A4 타임아웃이면 다시 건다\n  → tests/test_wrapped_gone.py::test_c\n- [x] A5 공백 경로 → `tests/my test.py::test_d`\n- [ ] A6 아직 못 한 것 → tests/test_later.py::test_e\n- [x] A7 부하 → 통합 환경에서 확인\n닿는 곳: src/pay.py, src/pay_old.py, src/lib, src/gen/*.py\n');
  putD('specs/2026-11-03-renamed.md', '# 결제 초안\n대체됨: → 2026-12-01-moved.md\n\n## 결정\n- D1 초안의 결정이다 (가정)\n\n## 남은 것\n- [ ] R1 (보류) 금액 반올림 — src/pay.py:3 원 단위 미정\n닿는 곳: src/gone2.py\n');
  putD('specs/2026-11-02-dropped.md', '# 쿠폰\n대체됨: 기능 삭제\n\n## 결정\n- D1 쿠폰은 한 번만 쓴다 (답)\n닿는 곳: src/gone.py\n');
  putD('specs/2026-11-01-retired.md', '# 옛 결제\n대체됨: → specs/2026-12-09-nowhere.md\n\n## 결정\n- D1 옛 결정이다 (답)\n\n## 완료 조건\n- [x] A1 옛 조건 → tests/test_gone2.py::t\n닿는 곳: src/gone.py\n');
  const r4 = sync(drift);
  const lost = r4.broken.join('\n');
  const movedRule = read(drift, `${RULE_DIR}/2026-12-01-moved.md`);
  const index4 = read(drift, 'specs/INDEX.md');

  // 4) import 만 했을 때
  const imp = path.join(base, 'imp');
  putIn(imp)('specs/2026-01-01-x.md', '# x\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(import.meta.url)};`], { cwd: imp });

  // 5) 결론만 싣기 — 태그 뒤의 근거와 괄호 속 대안은 떼고, 모양을 알아보지 못한 줄은 그대로 둔다
  const brief = path.join(base, 'brief');
  const putB = putIn(brief);
  putB('src/a.py', '');
  putB('specs/2026-12-01-cut.md', '# 자르기\n\n## 결정\n- D1 앞 스펙의 D6(가정)에 대한 답이다 (답) — 근거: 사용자가 고름 · 버린 대안: 그대로 둠\n- D2 주기는 1초다 (가정 · 대안: 2초(느림), 10초) — 근거: 실측\n- D3 값은 둘이다 (1초는 답, 5초는 가정 · 대안: 2초)\n- D4 처음 값 (가정)은 버리고 2초로 한다 (변경) — 근거: 실측\n- D5 품종은 아홉이다 (답) · 버린 대안: 다섯\n\n## 남은 것\n- [ ] R1 (미결) 자리는 시작값이다 — src/a.py:7 배율을 뺀 나머지다\n- [ ] R2 (미검증) 화면을 보지 않았다 — 사용자가 본다. src/a.py:9 에서 그린다\n닿는 곳: src/a.py\n');
  sync(brief);
  const cut = read(brief, `${RULE_DIR}/2026-12-01-cut.md`);
  const howtoB = fs.existsSync(path.join(brief, RULE_DIR, GUIDE));
  putB('specs/2026-12-01-cut.md', '# 자르기\n');
  const r5 = sync(brief);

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
    ['루트 파일은 루트에 고정하고 ./ 는 뗀다', rootRule.includes("  - '/README.md'") && rootRule.includes("  - 'src/a.py'") && !pathsOf(rootRule).includes('./')],
    ['중괄호 경로는 ? 로 바꾼다', rootRule.includes("  - 'src/?tpl?/x.py'")],
    ['BOM 이 붙어도 제목을 읽는다', index2.includes('- 루트 파일 · 결정 1')],
    ['근거의 괄호·대괄호 경로와 붙은 조사를 읽는다', evPaths.includes("'src/app/\\[id]/page.tsx'") && evPaths.includes("'src/app/(shop)/cart.tsx'") && !evPaths.includes("'/page.tsx'")],
    ['확장자 없는 파일·점 파일은 줄 번호로 읽고 루트 밖은 버린다', evPaths.includes("'/Dockerfile'") && evPaths.includes("'/.env'") && !evPaths.includes('outside')],
    ['들여 쓴 다음 줄을 항목에 잇는다', multi.includes("  - 'src/b.py'") && multi.includes('- D1 정렬은 관련도순이다 (변경)\n') && !multi.includes('최신순') && multi.includes('정렬 속도 src/b.py:40 1만 건 미측정')],
    ['대체된 스펙의 남은 것은 닫힐 때까지 남는다', oldRule.includes('R1 (보류) 널 처리 없음') && !oldRule.includes('옛 결정이다') && index2.includes('specs/2026-12-04-old.md (대체된 스펙)')],
    ['요구 원문 안의 줄은 표식으로 읽지 않는다', r3.specs === 6 && r3.rules === 5 && r3.open === 7 && index2.includes('## 열려 있는 스펙 (0건)') && index2.includes('대체됨 1건 제외')],
    ['경로를 못 찾은 남은 것은 원장에 싣고 따로 알린다', r3.unbound.join() === 'specs/2026-12-06-typo.md' && index2.includes('R1 (보류) 정렬이 느리다') && r1.unbound.length === 0],
    ['멀쩡한 프로젝트에는 끊긴 것이 없다', r1.broken.length === 0 && r3.broken.length === 0 && index.includes('## 끊긴 것 (0건)\n- 없음')],
    ['없어진 닿는 곳을 알린다 — 디렉터리·와일드카드와 규칙을 내지 않는 스펙은 빼고', lost.includes('닿는 곳 src/pay_old.py 가 없다 — specs/2026-12-01-moved.md') && lost.includes('닿는 곳 src/gone2.py 가 없다 — specs/2026-11-03-renamed.md') && !/src\/(lib|gen|gone\.py|pay\.py)/.test(lost)],
    ['닫힌 완료 조건의 테스트 파일이 없으면 알린다 — 수동 확인·열린 조건·대체된 스펙은 빼고', lost.includes('A2 의 테스트 파일 tests/test_gone.py 가 없다') && lost.includes('A4 의 테스트 파일 tests/test_wrapped_gone.py 가 없다') && !/test_ok|none\.py|my test|test_later|test_gone2|A[13567] /.test(lost)],
    ['대체됨이 가리키는 스펙이 없으면 알린다 — 사유만 적은 것과 파일 이름만 적은 것은 빼고', lost.includes('대체됨이 가리키는 specs/2026-12-09-nowhere.md 가 없다 — specs/2026-11-01-retired.md') && lost.split('대체됨이 가리키는').length === 2],
    ['끊긴 것은 원장에 싣고 규칙 문안은 그대로 둔다', r4.broken.length === 5 && index4.includes('## 끊긴 것 (5건)') && r4.broken.every((b) => index4.includes(`- ${b}`)) && !movedRule.includes('끊긴') && movedRule.includes("  - 'src/pay_old.py'")],
    ['import 만으로는 아무것도 쓰지 않는다', !fs.existsSync(path.join(imp, 'specs/INDEX.md'))],
    ['규칙에는 결론만 싣는다 — 근거·버린 대안·증상은 출처에 둔다', rule.includes('- D2 정렬은 관련도순이다 (변경)\n') && !rule.includes('최신순은 쓸모없다') && rule.includes('- R1 (미검증) 운영 데이터 정렬 속도 — src/order/list.py:40\n') && !rule.includes('1만 건 미측정') && cut.includes('- R1 (미결) 자리는 시작값이다 — src/a.py:7\n') && cut.includes('- R2 (미검증) 화면을 보지 않았다\n')],
    ['태그만 남기고, 태그가 아닌 괄호와 알아보지 못한 줄은 자르지 않는다', cut.includes('- D1 앞 스펙의 D6(가정)에 대한 답이다 (답)\n') && cut.includes('- D2 주기는 1초다 (가정)\n') && cut.includes('- D3 값은 둘이다 (1초는 답, 5초는 가정 · 대안: 2초)\n') && cut.includes('- D4 처음 값 (가정)은 버리고 2초로 한다 (변경)\n') && cut.includes('- D5 품종은 아홉이다 (답)\n')],
    ['다루는 법은 규칙이 있는 동안만 한 벌 둔다 — paths 는 모든 규칙의 합집합이고 규칙 수에는 넣지 않는다', howto.includes("  - 'src/order/list.py'") && howto.includes("  - 'db/guard.py'") && howto.includes('그 차이를 함께 말한다') && !rule.includes('그 차이를 함께 말한다') && rule.includes('출처에서 근거를 읽고 사용자에게 묻는다') && howtoB && r5.rules === 0 && r5.removed === 2 && !fs.existsSync(path.join(brief, RULE_DIR, GUIDE))],
  ];
  fs.rmSync(base, { recursive: true, force: true });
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
    console.log(`speclite sync: 스펙 ${r.specs} · 규칙 ${r.rules}${r.removed ? ` (낡은 규칙 ${r.removed} 삭제)` : ''} · 남은 것 ${r.open}${r.broken.length ? ` · 끊긴 것 ${r.broken.length}` : ''}`);
    if (r.unbound.length) console.log(`  파일에 묶이지 않은 남은 것이 있다(원장에만 실린다) — 근거에 실제 경로가 있는지 본다: ${r.unbound.join(', ')}`);
    if (r.broken.length) console.log(`  끊긴 것이 있다(원장에도 실린다) — 옮긴 것이면 스펙의 그 경로만 새 경로로 고치고, 아니면 고치지 말고 사용자에게 알린다:\n${r.broken.map((b) => `    ${b}`).join('\n')}`);
  }
}
