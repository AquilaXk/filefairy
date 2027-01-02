---
title: SDK, CLI 및 MCP
description: 7개 언어 공식 SDK, 무의존 filefairy-cli, AI 에이전트용 filefairy-mcp 서버, 독립 npm 패키지 안내입니다.
---

FileFairy는 7개 언어 공식 SDK, 무의존 CLI, Model Context Protocol(MCP) 서버, 독립 코덱 패키지 3종을 제공합니다. 모든 클라이언트와 패키지는 Apache License 2.0으로 배포합니다.

## 공식 SDK와 CLI

[sdk/](https://github.com/AquilaXk/filefairy/tree/main/sdk) 아래에 공식 언어 SDK 7종과 `filefairy-cli`까지 총 8개 클라이언트가 있습니다.

| 클라이언트 | 디렉터리 | 패키지 | 런타임 |
| --- | --- | --- | --- |
| TypeScript / JavaScript | `sdk/typescript` | `filefairy-sdk` (npm) | Node.js 20+ |
| Python | `sdk/python` | `filefairy-sdk` (PyPI) | Python 3.11+ |
| Go | `sdk/go` | `github.com/AquilaXk/filefairy/sdk/go` | Go 1.22+ (무의존) |
| PHP | `sdk/php` | `filefairy/sdk` (Packagist) | PHP 8.1+ (무의존) |
| Java | `sdk/java` | `io.filefairy:filefairy-sdk` (Maven) | Java 11+ (무의존) |
| Ruby | `sdk/ruby` | `filefairy-sdk` (RubyGems) | Ruby 2.6+ (무의존) |
| .NET (C#) | `sdk/dotnet` | `FileFairy.Sdk` (NuGet) | .NET 8.0+ (무의존) |
| CLI | `sdk/cli` | `filefairy-cli` (npm) | Node.js 20+ (무의존) |

### 공통 보안 및 워크플로 규칙

8개 클라이언트 모두 같은 보안 규칙을 적용합니다.

- **빈 API 키 거부**: 클라이언트를 생성할 때 빈 API 키를 즉시 차단합니다.
- **동일 출처 인증 격리**: 결과를 내려받을 때 설정한 API 출처에만 `Authorization` 헤더를 보냅니다. 외부 스토리지 URL에는 API 키를 전달하지 않습니다.
- **제한된 직접 멀티파트 업로드**: 최대 10,000개 파트, 연속 고유 파트 번호, 온디맨드 사전 서명 페이지네이션, 만료 전 URL 갱신을 강제합니다.
- **제한된 tus 1.0.0 업로드**: 모든 청크 응답에서 `Upload-Offset`이 앞으로 진행하는지 검증합니다.
- **서명 URL 및 웹훅 검증**: 로컬 HMAC-SHA256 `signUrl` 서명과 타임스탬프 재전송 방어가 포함된 상수 시간 `verifyWebhookSignature` 검증을 제공합니다.
- **백오프, 사용량, 웹훅 교체, DLQ 헬퍼**: `Retry-After`를 반영한 지수 백오프, 사용 상태 조회(`getUsage` / `filefairy usage`), CLI 웹훅 비밀키 교체(`filefairy webhooks secrets rotate`), 웹훅 데드레터 큐 관리(`listDlqEntries`, `getDlqEntry`, `replayDlqEntry`, `deleteDlqEntry`, `clearDlq`, `filefairy dlq`)를 지원합니다.

## MCP 서버 (`filefairy-mcp`)

[`packages/filefairy-mcp`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-mcp)은 Node.js 20 이상에서 실행하는 무의존 MCP 서버입니다. ESM과 CommonJS 진입점, TypeScript 타입 선언을 함께 제공합니다.

### 전송 방식

- **stdio JSON-RPC(기본값)**: 환경 변수에 `FILEFAIRY_API_KEY`를 넣고 MCP 클라이언트에서 바로 실행하세요.

```json
{
  "mcpServers": {
    "filefairy": {
      "command": "npx",
      "args": ["-y", "filefairy-mcp"],
      "env": {
        "FILEFAIRY_API_KEY": "YOUR_API_KEY"
      }
    }
  }
}
```

- **Streamable HTTP(`POST`·`DELETE /mcp`)**: 기본값으로 루프백(`127.0.0.1:3001/mcp`)에서 HTTP 서버를 실행합니다.

```bash
FILEFAIRY_API_KEY="YOUR_API_KEY" npx -y filefairy-mcp \
  --transport http \
  --host 127.0.0.1 \
  --port 3001 \
  --allowed-origins https://app.example.com
```

HTTP 전송 보안 규칙은 다음과 같습니다.

- `initialize` 호출이 무작위 `Mcp-Session-Id` UUID를 발급합니다. 이후 요청에는 유효한 `Mcp-Session-Id`가 필요합니다(누락·형식 오류 시 `400`, 알 수 없거나 종료된 세션은 `404`).
- `DELETE /mcp`는 활성 세션을 `204`로 종료합니다. `GET /mcp`는 `405`를 돌려줍니다.
- `Origin` 검증으로 DNS 리바인딩 공격을 `403`으로 차단합니다. 루프백(`localhost`, `127.0.0.1`, `[::1]`) 또는 `--allowed-origins`에 지정한 출처만 허용합니다.
- JSON 요청 본문 크기는 1 MiB로 제한합니다(초과 시 `413`). 요청마다 `Authorization: Bearer` 또는 `X-API-Key` 헤더를 보낼 수도 있습니다.

### 제공 MCP 도구

| 도구 | 역할 |
| --- | --- |
| `list_formats` | 지원 포맷, 카테고리, 엔진 목록을 조회합니다(`category`, `source`, `target`, `engine` 필터 지원). |
| `convert_file` | 로컬 파일을 동기 변환 엔드포인트로 업로드하고 선택적으로 `outputPath`에 결과를 저장합니다. |
| `create_job` | 로컬 파일을 올려 비동기 변환 작업, `tasks` 파이프라인, `graph` DAG를 큐에 넣습니다. |
| `get_job` | 작업의 현재 상태와 결과 메타데이터를 조회합니다. |
| `wait_for_job` | 작업이 종료되거나 제한 시간에 도달할 때까지 롱폴링으로 대기합니다. |
| `list_jobs` | `status`, `limit`, `tag`, `cursor` 조건으로 작업 목록을 조회합니다. |
| `cancel_job` | 진행 중인 작업을 취소하거나 완료된 작업 기록을 삭제합니다. |
| `download_result` | `jobId` 또는 `downloadUrl`로 완료된 결과를 파일로 저장하거나 base64 리소스로 받습니다. |

## 독립 npm 패키지

[packages/](https://github.com/AquilaXk/filefairy/tree/main/packages)에는 `filefairy-mcp`와 함께 재사용 가능한 코덱 라이브러리 3종이 있습니다. 모두 Node.js 20 이상을 요구하며 ESM·CommonJS 진입점과 TypeScript 선언을 제공합니다.

- **[`filefairy-archive`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-archive)**: ACE 1.0/2.0(`.ace`), ALZ(`.alz`), SEA ARC(`.arc`), Classic HFS(`.hfs`, `.img`, `.dmg`), RZIP(`.rz`), 비압축 RAR 4.x(`.rar`)용 실패 차단 인프로세스 리더입니다. 경로 탐색 차단, 압축 폭탄 한도, CRC 검증을 강제합니다.
- **[`filefairy-format-signatures`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-format-signatures)**: 무의존 매직 바이트 MIME 판별기, 컨테이너 시그니처 매처(ZIP/OOXML/ODF/EPUB/HWPX, ISO BMFF, RIFF, EBML, OLE2/CFBF, PDF, JPEG XL, DjVu, DGN, PalmDB, 실행 파일), 확장자 위조 감지기입니다.
- **[`filefairy-subtitles`](https://github.com/AquilaXk/filefairy/tree/main/packages/filefairy-subtitles)**: SubRip(`.srt`), WebVTT(`.vtt`), Advanced SubStation Alpha(`.ass`), SubStation Alpha(`.ssa`), MicroDVD(`.sub`)용 무의존 파서, 헤더 판별기, 큐 카운터입니다.
