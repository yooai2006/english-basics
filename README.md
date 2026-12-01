# 영어 왕초보 콘텐츠

Node.js 22에서 실행합니다.

| 명령 | 결과 |
| --- | --- |
| `npm run check` | 모든 강의를 검사하고 오류와 상태별 항목 수를 출력합니다. |
| `npm run hash -- L01-W01` | 현재 항목 내용의 SHA-256을 출력합니다. |
| `npm run export` | 처음부터 연속으로 승인된 강의만 `dist/content.json`에 저장합니다. 검사 오류가 있거나 내보낼 강의가 없으면 이전 결과를 지우고 종료 코드 1을 반환합니다. |
| `npm run db:migrate` | 개발용 로컬 D1에 `migrations/` 마이그레이션을 적용합니다. |
| `npm run dev` | 콘텐츠 내보내기 → 로컬 D1 마이그레이션 → 로컬 API(`127.0.0.1:8787`)와 Vite(`127.0.0.1:5173`)를 순서대로 실행합니다. |
| `npm run test:unit` | Wrangler 없이 실행할 수 있는 콘텐츠·복습·학습·화면 로직 테스트를 실행합니다. |
| `npm test` | 로컬 D1 API 테스트(`test/api.test.ts`)를 포함해 모든 테스트를 실행합니다. |
| `npm run typecheck` | `shared/`, `worker/`, `src/`, `test/` 전체의 TypeScript 타입을 검사합니다. |
| `npm run build` | 콘텐츠 내보내기와 타입 검사에 성공하면 정적 파일을 `build/`에 만듭니다. |

## 강의 작성

`content/lessons/01.json`을 형식의 예시로 사용합니다. 파일명과 강의 번호(`number`)를 맞추고 1강부터 순서대로 추가합니다. `functionWords`에는 그 강의에서 새로 설명하는 기능어를 하나씩 적습니다.

- `patterns`, `words`, `sentences`, `explanations`의 ID는 각각 `L01-P01`, `L01-W01`, `L01-S01`, `L01-E01` 꼴로 한 번 정하면 유지합니다.
- 강의마다 단어 15개, 문장 8개, 문장당 설명 1개가 필요합니다. 문장은 같은 강의의 `patternId`를, 설명은 `sentenceId`를 참조합니다.
- 배열 문제는 첫 단어를 `arrangement.firstWord`에 고정하고, 나머지를 `arrangement.tiles`에 뒤섞어 적습니다. 타일은 문장부호 없이 적고, 정답 문장은 마침표로 끝냅니다. 어순이 하나인지와 문장의 자연스러움은 AI 검수에서 확인합니다.
- 확인 자료는 `sources`에 ID, 제목, HTTPS URL, 확인 날짜를 기록합니다. 1강의 `L01-R-W01`과 `L01-R-G01`처럼 강의별 자료 ID를 붙입니다. 날짜는 `YYYY-MM-DD`로 씁니다.

## 검수와 승인

1. 초안의 상태는 `draft`입니다.
2. 다른 AI가 검수하면 `reviewed`로 기록합니다. `review`에 두 모델, 검수 날짜, 확인한 자료 ID, 수정 기록과 해시를 넣습니다. 변경 사항이 없으면 `changes`는 빈 배열로 둡니다. 해시는 검수 당시 항목을 기준으로 구하며, 상태와 검수 기록은 계산에서 제외됩니다.
3. AI 2의 검수와 `npm run check`를 모두 통과하면 `approved`(AI 검수 통과)로 바꿉니다. 프로그램이 자동으로 바꾸지는 않습니다. 항목 내용이 바뀌면 다시 검수한 뒤 해시를 갱신합니다.

## 로컬 실행과 Wrangler 준비

- Wrangler는 이 프로젝트의 `package.json`에 추가하지 않고, 상위 폴더의 `node_modules`에 **4.170 이상** 버전을 설치해 사용합니다.
- `npm run dev`는 콘텐츠 내보내기와 로컬 D1 마이그레이션을 먼저 실행한 뒤 API(`127.0.0.1:8787`)와 Vite(`127.0.0.1:5173`)를 함께 띄웁니다. 두 포트 중 하나라도 이미 사용 중이면 다른 포트로 바꾸지 않고 오류로 종료하며, 한쪽이 종료되거나 `Ctrl+C`를 누르면 둘 다 종료합니다.
- 로컬 개발 시 Vite가 `/api` 요청을 `http://127.0.0.1:8787`로 전달합니다. 브라우저에서 `http://127.0.0.1:5173`을 열면 로컬 D1에 기록을 저장하며 학습할 수 있습니다.
- 모든 Wrangler 명령은 `--local`과 `WRANGLER_SEND_METRICS=false`를 사용하며 `--remote`나 배포 명령은 포함하지 않습니다.

## 개발용과 실제 서비스용 시작 파일 차이

| 용도 | 시작 파일 | 설정 파일 | 동작 차이 |
| --- | --- | --- | --- |
| 실제 서비스 | `worker/index.ts` | `wrangler.jsonc` | `Cf-Access-Jwt-Assertion` 헤더의 Cloudflare Access JWT(`RS256`)를 `TEAM_DOMAIN`과 `POLICY_AUD` 환경 값으로 검증합니다. 환경 값이 없거나 형식이 다르면 네트워크를 쓰지 않고 401을 반환합니다. 개발용 코드를 불러오지 않으며 `build/` 정적 파일과 `/api/*` Worker 우선 실행 설정을 포함합니다. |
| 개발용 | `worker/dev.ts` | `wrangler.dev.jsonc` | 요청 주소가 `localhost` 또는 `127.0.0.1`일 때만 고정 사용자(`dev-user`)로 동작하며 그 외 주소는 403으로 거부합니다. 허용 출처는 `http://127.0.0.1:5173`, `http://localhost:5173`만 허용하고 정적 파일 설정은 포함하지 않습니다. |

실제 서비스 환경 값 이름:
- `TEAM_DOMAIN`: `https://<팀 이름>.cloudflareaccess.com` (경로·포트·끝 슬래시 없음)
- `POLICY_AUD`: 소문자 16진수 64자리 Access 애플리케이션 AUD
- 배포용 로컬 설정은 git에서 제외된 `wrangler.local.jsonc`에 두고 저장소에 커밋하지 않습니다.
