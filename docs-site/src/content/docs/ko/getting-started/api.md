---
title: API
description: 요청 한 번으로 파일을 변환하고, 작업과 파이프라인을 큐에 넣고, 큰 파일을 올립니다. 엔드포인트 개요와 서비스의 API 문서 링크입니다.
---

API 문서는 운영 중인 서비스의 [`/api-docs`](https://convert.aquilaxk.site/api-docs)에서 볼 수 있습니다. [`/api-docs/quickstart`](https://convert.aquilaxk.site/api-docs/quickstart)부터 읽으면 됩니다. 주제별 페이지는 `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, `errors`입니다. 이름 지정 작업 파이프라인은 [`/job-builder`](https://convert.aquilaxk.site/job-builder)에서 직접 조합해 실행할 수 있습니다.

OpenAPI 3.1 문서는 `GET /api/v1/openapi.json`(별칭 `GET /api/openapi.json`)입니다. TypeScript·Python 클라이언트와 무의존 CLI(`sdk/cli`, `filefairy-cli`)는 [sdk/](https://github.com/AquilaXk/filefairy/tree/main/sdk)에 있습니다.

## 파일을 동기 방식으로 변환하기

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $EASYCONVERT_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

API 키는 `x-api-key` 헤더로도 보낼 수 있습니다. 응답은 `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`이 담긴 JSON입니다. 결과가 작으면 `dataUri`도 들어 있습니다. `Accept: application/octet-stream`(또는 `?raw=true`)을 보내면 변환된 바이트를 바로 받습니다.

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $EASYCONVERT_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

계정이 없는 호출자에게는 하루 한도가 있습니다(정책 결정 16, [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)).

## 공개 v1 엔드포인트

`/api/v1/*` 아래에 있습니다.

- **동기 변환**: `POST /api/v1/convert` (`multipart/form-data`, `file`, `targetFormat`, 선택 `options`, 선택 `Idempotency-Key` 헤더).
  - `layout` (PDF → TXT): `true`이면 페이지 배치를 유지해서 표의 행이 한 줄로 남습니다. 기본값은 읽기 순서대로 열 단위로 텍스트를 뽑습니다.
  - `imageDpi` (72-1200)와 `jpegQuality` (1-100) (오피스 → PDF): 압축 프로필을 고릅니다. 기본값은 내장 JPEG 스트림, 문서 개요, 링크를 그대로 둡니다.
  - `pdfa` (`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) 또는 `pdfStandard`: PDF/A 출력을 요청합니다. 수준을 정하지 않으면(`{}` 또는 `"pdfa"`) PDF/A-2b로 응답합니다. veraPDF가 없으면 `503`입니다. 검증에 실패하면 실패한 규칙 ID(`failedRules`)와 요청한 `profile`을 담아 `422`로 응답합니다.
- **작업과 파이프라인**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`. 단일 변환, 순차 `tasks` 파이프라인, 다중 노드 `graph` DAG를 지원합니다. 2단계 쿼터 예약, 서버 측 완료 대기(`wait`), 선택적 HMAC-SHA256 웹훅 콜백을 제공합니다.
- **tus 1.0.0 업로드**: `OPTIONS`·`POST /api/v1/uploads`, `HEAD`·`PATCH`·`DELETE /api/v1/uploads/:id`.
- **직접 멀티파트 업로드**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, `DELETE /api/v1/uploads/direct/:id`.
- **압축 파일 검사**: `POST /api/v1/archives/inspect`는 압축을 풀지 않고 엔트리 목록과 암호화 여부를 알려 줍니다.
- **OCR 언어**: `GET /api/v1/ocr/languages`는 설치된 언어 팩과 스크립트 메타데이터를 돌려줍니다.

## 웹 앱 엔드포인트

- `POST /api/convert`, `POST /api/convert/batch`(ZIP 묶음): 동기 변환입니다.
- `GET /api/formats`: 포맷 레지스트리 조회입니다. 선택 쿼리 파라미터는 `category`, `search`입니다.
- `POST /api/fetch-url`: 원격 URL 가져오기입니다. 본문은 `{"url": "https://example.com/asset.png"}`입니다.
- `POST /api/queue/jobs`에 `{"filename": "model.step", "targetFormat": "stl", "storageKey": "...", "fileSize": 1048576, "options": {}}`를 보내면 작업을 제출합니다. `GET /api/queue/jobs/:id`로 상태를 조회하고(`?stream=true`는 Server-Sent Events), `DELETE /api/queue/jobs/:id`로 취소합니다. `GET /api/queue/stats`는 큐 지표를 보여 줍니다(웹 서비스의 루프백 포트에서만 되며, 프록시는 이 경로를 넘기지 않습니다).
- `POST /api/storage/multipart`의 `action` 값은 아래와 같습니다.
  - `initiate`: JSON 본문 `{"filename": "archive.zip", "mimeType": "application/zip", "totalSize": 104857600}`(선택 `partSize`, 작업 전달 때는 `contentType`과 `fileSize`)을 보내면 `uploadId`, `key`, `partSize`, `totalParts`, `expiresAt`을 돌려줍니다.
  - `chunk`: `?action=chunk&uploadId=...&partNumber=1`에 `application/octet-stream` 본문과 `Content-Length`를 보냅니다.
  - `complete`: `{"uploadId": "...", "parts": [{"partNumber": 1, "etag": "..."}]}`를 보냅니다.
  - `abort`: `{"uploadId": "..."}`를 보냅니다.
  - `GET /api/storage/file/[...key]`로 저장된 파일을 내려받습니다.
- `GET /api/health`: `redis`(설정한 경우)와 `storage` 점검 결과에 따라 `{"status": "healthy" | "unhealthy"}`와 HTTP `200` 또는 `503`을 돌려줍니다. 네이티브 도구(`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`)는 보조 구성 요소로 점검합니다. 와일드카드(`*`) 스코프 API 키로 요청하면 `components`도 함께 옵니다.
