# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 이 리포가 무엇인가

Claude Code 플러그인 `speclite` 하나를 담은 리포다(`speclite/`). 스킬 4개(마크다운 프롬프트)와 생성 스크립트 1개가 전부이고, 훅·빌드·린트·`package.json`·외부 의존성이 없다. 문서·주석·커밋 메시지는 한국어로 쓴다.

스킬과 README 가 말하는 `specs/`, `.claude/rules/speclite/`, `CLAUDE.md`는 모두 **플러그인을 쓰는 프로젝트** 쪽 경로다. 이 리포에는 `specs/`가 없고, 이 파일은 플러그인을 개발할 때의 안내다.

## 명령

```bash
node speclite/scripts/sync.mjs --selftest      # 유일한 테스트. 27항목, 하나라도 틀리면 exit 1
node speclite/scripts/sync.mjs <프로젝트 루트>   # 그 프로젝트의 specs/ 에서 규칙과 원장을 다시 만든다
claude --plugin-dir ./speclite                 # 플러그인을 한 세션에만 붙여 써 보기
```

- Node ESM 이고 내장 모듈만 쓴다. 설치 단계가 없다.
- 항목 하나만 골라 돌리는 방법은 없다. selftest 는 임시 디렉터리에 픽스처 다섯 벌(`basic`·`edge`·`drift`·`imp`·`brief`)을 만들어 `sync`를 돌리고 `checks` 배열을 한꺼번에 판정한다.
- 한 경우만 보려면 임시 디렉터리에 `specs/<날짜-슬러그>.md`와 근거가 가리킬 빈 파일을 만들고 두 번째 명령을 돌린 뒤, 생긴 `.claude/rules/speclite/*.md`와 `specs/INDEX.md`를 읽는다.
- 생성기의 동작을 고치면 그 경우를 selftest 의 픽스처와 `checks`에 더한다. 항목 수는 README 의 설치 절(`27항목`)에도 적혀 있다.

## 구조

```
specs/YYYY-MM-DD-슬러그.md        정본. spec·note 스킬의 지시에 따라 모델이 쓴다
   │  scripts/sync.mjs            LLM 없음. 정규식으로 읽고 다시 만든다
   ├─▶ .claude/rules/speclite/<같은 이름>.md   `paths` 프런트매터가 붙은 경로 한정 규칙. 결론만 싣는다
   ├─▶ .claude/rules/speclite/guide.md         규칙을 다루는 법 한 벌. `paths`는 모든 규칙의 합집합
   └─▶ specs/INDEX.md                          사람이 보는 원장
```

Claude Code 는 `paths`가 붙은 규칙을 그 파일을 읽거나 고치는 순간에만 컨텍스트에 넣는다. 스펙에 적은 결정과 남은 것이 다음 세션에서 "먼저 짚어지는" 것은 전부 이 장치에 얹혀 있다.

### 스펙 형식은 세 곳이 함께 갖는 계약이다

`skills/spec/SKILL.md`의 템플릿과 `skills/note/SKILL.md`가 모델에게 쓰게 하는 줄을 `sync.mjs`의 `parseSpec`이 읽는다. 한쪽을 바꾸면 다른 쪽과 README 의 «스펙 파일 관리»를 같이 바꾼다. `parseSpec`이 표식으로 읽는 것:

| 줄 | 읽는 방식 |
|---|---|
| `# 제목` | 첫 번째 것만 |
| `대체됨:` | 첫 `## ` 앞에서만. 규칙에서 결정을 내리고 원장의 «전체»에서 뺀다. 열린 남은 것은 계속 싣는다. 가리키는 `.md`가 없으면 «끊긴 것» |
| `## 요구` 절 | 통째로 건너뛴다 — 사용자 원문 안의 체크박스를 표식으로 읽지 않으려는 것이다 |
| `## 결정` 절의 `- ` 줄 | 결정 |
| `- [ ] R<n>` | 열린 남은 것(어느 절이든). `[x]`는 읽지 않으므로 닫힌 것이다 |
| `- [ ] A<n>` | 열린 완료 조건 수 → 원장의 «열려 있는 스펙» |
| `- [x] A<n> … → 파일::이름` | 닫힌 완료 조건이 가리키는 테스트 파일(루트 기준, 여럿이면 `, `로 나눈다). 없으면 «끊긴 것». `→ 수동:`은 보지 않는다 |
| `닿는 곳: a, b` | 쉼표로 나눈 경로. 규칙을 내는 스펙에서 없는 경로는 «끊긴 것» |
| 들여 쓴 다음 줄 | 바로 앞 결정·남은 것·닫힌 완료 조건 항목에 이어 붙인다 |

40줄 상한·질문 3개·항목 3줄 같은 숫자는 스킬 본문에만 있고 생성기는 강제하지 않는다.

### 규칙이 생기는 조건과 paths

- `paths` = `닿는 곳` + 열린 남은 것의 근거 문장에서 찾은 경로(`evidencePaths`). 근거는 자유 문장이라 **실제로 있는 파일**일 때만 경로로 인정한다(버전 번호·코드값 오탐을 막는다).
- 규칙은 `paths`가 있고, 결정(대체되지 않은 스펙)이나 열린 남은 것이 하나라도 있을 때만 생긴다. 남은 것은 있는데 `paths`가 비면 `unbound`로 출력에 알리기만 한다.
- `globOf`의 인코딩(루트 파일 앞 `/`, `\[`, `{`·`}`·`,` → `?`)은 추측이 아니라 Claude Code 2.1.333 에서 잰 결과다(README «실측으로 확인한 것»). 다시 재지 않고 바꾸지 않는다.

### 끊긴 것

- `brokenOf`가 스펙마다 낸다 — 없는 `닿는 곳`, 닫힌 완료 조건의 없는 테스트 파일, `대체됨:`이 가리키는 없는 스펙. 무엇을 어느 스펙에서 보는지는 README 의 «끊긴 것» 표와 같다.
- 가리키는 곳이 분명할 때만 판정한다(와일드카드·`→ 수동:`·경로가 아닌 사유는 건너뛴다). 잘못 잡은 알림이 쌓이면 원장의 그 절이 읽히지 않는다. 판정을 넓히면 `drift` 픽스처에 잡으면 안 되는 경우도 함께 더한다.
- 출력과 `INDEX.md`에만 싣는다. `ruleText`와 규칙의 `paths`는 그대로다 — 없어진 경로도 `paths`에 남고, 종료 코드도 0 이다.
- 출력의 안내 문장(«옮긴 것이면 … 알린다»)은 스킬이 `sync`를 돌린 모델이 읽는 프롬프트다. `spec` §3의 6번·§5 와 README 가 같은 말을 한다.

### 생성물이 지키는 것

- `MARK` 주석이 생성물 표식이다. `sync`는 규칙 디렉터리에서 `MARK`가 든 파일만 지운다 — 사람이 둔 규칙은 건드리지 않는다.
- 멱등이다. `writeIfChanged`는 내용이 같으면 쓰지 않고, selftest 가 수정 시각으로 이를 확인한다.
- `sync`는 export 된다. import 만으로는 아무것도 쓰지 않아야 한다(`isMain`).
- `ruleText`·`guideText`가 내는 문장은 나중 세션의 컨텍스트에 그대로 들어가는 프롬프트다. 문안을 바꾸는 것은 동작을 바꾸는 것이다.
- 규칙은 목차다. `decisionHead`는 결정을 태그까지만, `openHead`는 남은 것을 항목과 근거의 첫 `파일:줄`까지만 남긴다. 근거·버린 대안·증상은 스펙에만 있다. 규칙은 파일을 열 때마다, 압축 뒤에는 다시 들어오므로 실린 글자가 되풀이되는 비용이다(README «왜 이 모양인가»의 마지막 행).
- 모양을 알아보지 못한 줄은 자르지 않는다. 자르는 조건을 넓히면 `brief` 픽스처에 잘리면 안 되는 경우도 함께 더한다.
- `guide.md`는 규칙이 하나라도 있는 동안만 두고, 반환값의 `rules` 수에는 넣지 않는다. `paths`가 모든 규칙의 합집합이라 어느 규칙이 뜨든 함께 뜬다는 데 기댄다(세션에서 재지 않았다).

### 스킬

- `spec`·`note`·`recall`은 `disable-model-invocation: true`라 사용자가 `/speclite:…`로 부를 때만 로드된다. `tdd`만 모델이 스스로 부를 수 있고, 그래서 그 `description`은 항상 컨텍스트에 실린다.
- `tdd` 본문은 specgate 에서 실측한 문안을 그대로 가져온 것이다(참조 경로 한 구절만 다르다). 다듬어 쓰지 않는다.
- `${CLAUDE_PLUGIN_ROOT}`·`${CLAUDE_PROJECT_DIR}`는 스킬 본문과 `allowed-tools`에 적힌 자리에서 치환되는 것에 기댄다. Bash 도구의 환경 변수로는 없다. 본문의 sync 호출은 `allowed-tools`의 `Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/sync.mjs" *)` 패턴에 맞게 적는다.

## 고치기 전에 알아 둘 것

- README 의 «왜 이 모양인가» 표가 각 선택의 실측 근거다. 훅·게이트·점검표·절차 강제는 재 보고 뺀 것이고 `tasks.md`도 일부러 두지 않았다. 그런 것을 더하는 변경은 그 표부터 읽는다.
- README 는 «실측으로 확인한 것»과 «아직 확인하지 못한 것»을 나눠 적는다. 재지 않은 것을 확인한 쪽에 적지 않는다. 플러그인으로 설치해 스킬을 끝까지 돌려 보는 것과 Windows 는 아직 미확인 쪽에 있다.
- README 가 가리키는 `specgate`, `vibe-coding-lab`, `exp2/`, `REPORT`~`REPORT4`, `STATUS`, `FIELD-GUIDE`, GIMS 는 이 리포에 없다.
- 버전은 `speclite/.claude-plugin/plugin.json`의 `version` 한 곳에만 있다.
