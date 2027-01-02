---
title: API
description: 요청 한 번으로 파일을 변환하고, DAG 파이프라인, 웹훅, 프리셋, 유틸리티 도구, 웹페이지 캡처를 호출하는 API 개요입니다.
---

전체 API 문서는 운영 중인 서비스의 [`/ko/api-docs`](https://convert.aquilaxk.site/ko/api-docs)에서 볼 수 있습니다. [`/ko/api-docs/quickstart`](https://convert.aquilaxk.site/ko/api-docs/quickstart)부터 읽으세요. 주제별 페이지는 `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, `errors`입니다. 이름 지정 작업 파이프라인은 [`/ko/job-builder`](https://convert.aquilaxk.site/ko/job-builder)에서 시각적으로 구성해 실행할 수 있습니다.

OpenAPI 3.1 스키마는 `GET /api/v1/openapi.json`(별칭 `GET /api/openapi.json`)에서 내려받습니다. 공식 언어 SDK 7종, 무의존 CLI(`filefairy-cli`), `filefairy-mcp` 서버는 [SDK, CLI 및 MCP](/ko/getting-started/sdks-and-mcp/) 문서를 참고하세요.

## 파일을 동기 방식으로 변환하기

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

API 키는 `x-api-key` 헤더로도 보낼 수 있습니다. JSON 응답에는 `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`이 담기며, 결과가 작으면 `dataUri`도 포함합니다.

`Accept: application/octet-stream` 또는 `?raw=true`를 보내면 대용량 결과를 힙 메모리에 쌓지 않고 변환된 바이트로 바로 스트리밍합니다.

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

`Prefer: respond-async` 헤더를 보내면 요청을 작업 큐로 넘기고 작업 위치와 함께 HTTP `202`를 돌려줍니다. 일일 크레딧 한도와 유료 요금제 없이 무료로 사용할 수 있습니다(`PRICING_ENABLED=false`, 정책 결정 660, [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md) 참고). 비로그인 호출자는 파일당 1 GB(로그인 시 10 GB)까지 올릴 수 있으며 버스트·동시성(25개)·타임아웃(비동기 60분 / 동기 90초)·크기 안전 한도는 유지합니다.

## 공개 v1 엔드포인트

`/api/v1/*`와 `/api/keys/*` 아래에 있습니다.

- **동기 변환**: `POST /api/v1/convert` (`multipart/form-data`, `file`, `targetFormat`, 선택 `options`, `Idempotency-Key`, 스트리밍 `?raw=true`, `Prefer: respond-async`).
  - `layout`(PDF → TXT): `true`로 지정하면 물리적 페이지 배치를 유지해 표의 행이 한 줄로 남습니다. 기본값은 읽기 순서대로 텍스트를 추출합니다.
  - `imageDpi`(72-1200)와 `jpegQuality`(1-100)(오피스 → PDF): 압축 프로필을 지정합니다. 기본값은 내장 JPEG 스트림, 문서 개요, 링크를 그대로 유지합니다.
  - `engine: "chrome"`(`html`, `htm`, `xhtml` → `pdf`): 최신 CSS Grid·Flexbox 레이아웃이 필요할 때 외부 통신이 차단된 오프라인 Chromium 렌더링을 선택합니다.
  - `customFonts`: 업로드한 글꼴 `storageKey` 목록을 전달하면 LibreOffice 변환 작업 전용 글꼴 번들로 배치합니다.
  - `pdfa`(`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) 또는 `pdfStandard`: veraPDF로 검증된 PDF/A 출력을 요청합니다(기본 수준 PDF/A-2b). veraPDF가 없으면 `503`, 검증 실패 시 `failedRules`와 `profile`을 담아 `422`를 돌려줍니다.
  - **구조화 OCR**: PP-OCRv5 모바일 ONNX 모델과 Tesseract로 `pdf -> json`(OCR JSON v1.0), `hOCR`, `ALTO`, 검색 가능한 PDF를 생성합니다. 응답 헤더에 `X-Ocr-Engine`과 `X-Ocr-Confidence`를 담습니다.
- **작업 카탈로그**: `GET /api/v1/operations`는 40개 DAG 그래프 작업의 가용성과 무료 과금 메타데이터(`PRICING_ENABLED=false`에서 `baseWeight: 0`)를 돌려줍니다. `operation`, `input_format`, `output_format`, `engine`, `include=options_schema,engine_versions` 쿼리를 지원하며 `DEPLOYMENT_REGION` 설정 시 `X-FileFairy-Region` 불일치를 실패 차단으로 거부합니다.
- **작업과 DAG 파이프라인**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/retry`, `POST /api/v1/jobs/:id/nodes/:nodeId/cancel`, `POST /api/v1/jobs/:id/nodes/:nodeId/retry`. 단일 변환, 순차 `tasks`, 다중 노드 `graph` DAG를 지원하며 `ignore_error`, `waiting_reason`, Redis pub/sub 완료 대기, 동시성·공정성 제어, HMAC-SHA256 웹훅을 제공합니다. `optimize`는 PDF·PNG·JPEG·WebP·AVIF·GIF·SVG를 지원하고 `metadata.write`는 XMP 패킷을 무손실로 병합합니다.
- **세부 v2 스코프와 사용량**: API 키는 `scopeVersion: 2` 최소 권한 스코프(`credentials`, `webhooks`, `presets`, `signed_urls`, `watched_sources` 읽기·쓰기와 `convert:read`, `convert:write`, `storage:download`, 관리자 `*`)를 지원합니다. 사용 상태는 `GET /api/keys/usage`에서 조회합니다(`PRICING_ENABLED=false`에서는 `unlimited: true`).
- **프리셋과 감시 소스**: `/api/v1/presets`(`POST`, `GET`, `GET/:id`, `PATCH/:id`, `DELETE/:id`)로 옵션 템플릿을, `/api/v1/watched-sources`(`POST/:id/poll` 포함)로 자동 폴링 소스를 관리합니다.
- **BYOS 스토리지 자격 증명과 서명 URL**: `/api/v1/storage/credentials`(`POST`, `GET`, `DELETE/:id`)로 사용자 스토리지 자격 증명을 관리하고 `/api/v1/signed-urls`(`GET`, `POST`, `GET/:id`, `DELETE/:id`, `GET`·`HEAD /api/v1/signed-urls/:id/run`)로 사전 승인 변환 링크를 발급·실행합니다.
- **샌드박스 해시**: `/api/v1/sandbox/hashes`(`GET`, `POST`, `DELETE/:hash`)로 허용된 샌드박스 테스트 파일 해시(최대 5 MiB, 시간당 60회)를 관리합니다.
- **웹훅과 DLQ**: `/api/v1/webhooks`(`POST`, `GET`, `GET/:id`, `PATCH/:id`, `DELETE/:id`, `POST/:id/test`, `GET/:id/deliveries`, `POST /api/v1/webhooks/secrets/rotate`, CLI `filefairy webhooks secrets rotate` 지원)로 구독을 관리합니다. 전송 이력은 `GET /api/webhooks/deliveries`, 실패 재처리는 `/api/webhooks/dlq`(`GET`, `DELETE`, `GET/:id`, `POST/:id/replay`, `DELETE/:id`)에서 처리합니다.
- **tus 1.0.0 업로드**: `OPTIONS`·`POST /api/v1/uploads`, `HEAD`·`PATCH`·`DELETE /api/v1/uploads/:id`.
- **직접 멀티파트 업로드**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, `DELETE /api/v1/uploads/direct/:id`.
- **압축 파일 검사**: `POST /api/v1/archives/inspect`는 압축을 풀지 않고 엔트리 목록과 암호화 여부를 돌려줍니다.
- **OCR 언어**: `GET /api/v1/ocr/languages`는 설치된 언어 팩과 스크립트 메타데이터를 돌려줍니다.

## 웹 앱 엔드포인트

- `POST /api/convert`, `POST /api/convert/batch`(ZIP 묶음): 브라우저 동기 변환입니다.
- `GET /api/formats`: 포맷 레지스트리 조회입니다. 선택 쿼리 파라미터는 `category`, `source`, `target`, `engine`이며, `formats`, `engines`, `capture`와 조건부 `pairs`를 돌려줍니다.
- `/api/tools/*`: 유틸리티 라우트 31개(웹 UI 도구 24개 + 백엔드 PDF 엔드포인트 7개)입니다. PDF 편집(병합, 분할, 회전, 추출, 삭제, 순서 변경, 암호화, 해제, 워터마크, 서명, 마스킹, 메타데이터, 쪽 번호, 복구, 선형화, 평탄화, 서명 검증, 자르기, N-up), 이미지 편집(크기 조정, 자르기, 무손실 EXIF 제거, 썸네일, 워터마크), 오디오·동영상 자르기 및 패키징(`media-package`), 압축 생성(압축률, ZIP/7z 암호, `tar.zst`/`tar.xz`)과 선택 추출을 다룹니다.
- `POST /api/capture/jobs`: 릴레이 전용 네트워크 네임스페이스와 Landlock 격리 안에서 공개 웹페이지를 PDF, PNG, JPG로 캡처합니다.
- `POST /api/fetch-url`: JSON 본문 `{"url": "https://example.com/asset.png"}`로 원격 URL 파일을 가져옵니다.
- `POST /api/queue/jobs`: 웹 작업을 큐에 등록합니다. `GET /api/queue/jobs/:id`(`?stream=true`는 Server-Sent Events)로 상태를 조회하고, `DELETE /api/queue/jobs/:id`로 취소합니다. `GET /api/queue/stats`는 웹 서비스의 루프백 포트에서만 큐 지표를 반환합니다.
- `POST /api/storage/multipart`: `action` 값(`initiate`, `chunk`, `complete`, `abort`)으로 분할 업로드를 수행합니다. 저장된 파일은 `GET /api/storage/file/[...key]`로 내려받습니다.
- `GET /api/health`: `redis`와 `storage` 점검 결과에 따라 `{"status": "healthy" | "unhealthy"}`(`DEPLOYMENT_REGION` 설정 시 `region` 포함)와 HTTP `200` 또는 `503`을 돌려줍니다. 네이티브 도구 10종(`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`, `pandoc`)은 보조 구성 요소로 점검합니다. 상세 `components`는 관리자 와일드카드(`*`) API 키가 필요하며, 프로덕션에서는 외부 프록시 전달 헤더가 없는 루프백 호출자에게만 허용합니다(그 외 `403`). 생존·변환 점검용 `GET /api/health/live`와 `GET /api/health/conversion`도 제공합니다.
