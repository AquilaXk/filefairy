<p align="center">
  <img src="public/filefairy-logo.webp" width="80" alt="FileFairy">
</p>

<h1 align="center">FileFairy</h1>

<p align="center">
  직접 구축해 운영하는 오픈소스 파일 변환 서버입니다. 웹 앱, HTTP API, 공식 SDK, MCP를 함께 제공합니다.
  <br>
  <a href="https://convert.aquilaxk.site/ko"><b>convert.aquilaxk.site에서 바로 쓰기 ↗</b></a> ·
  <a href="#빠른-시작"><b>Docker로 직접 운영하기</b></a>
</p>

<p align="center">
  <a href="https://github.com/AquilaXk/filefairy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AquilaXk/filefairy/actions/workflows/ci.yml/badge.svg?branch=main&style=flat-square"></a>
  <a href="https://github.com/AquilaXk/filefairy/releases"><img alt="Release" src="https://img.shields.io/github/v/release/AquilaXk/filefairy?include_prereleases&style=flat-square"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
  <a href="https://github.com/sponsors/AquilaXk"><img alt="GitHub Sponsors" src="https://img.shields.io/github/sponsors/AquilaXk?style=flat-square&logo=githubsponsors&label=Sponsors"></a>
</p>

<p align="center">
  <a href="https://aquilaxk.github.io/filefairy/ko/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs-site/public/media/workspace-done-dark.webp">
      <img src="docs-site/public/media/workspace-done-light.webp" width="720" alt="변환 5건이 끝나 파일마다 Show 미리보기와 다운로드 버튼이 보이는 FileFairy 웹 앱">
    </picture>
  </a>
  <br>
  <a href="https://aquilaxk.github.io/filefairy/ko/"><b>데모 보기 ↗</b></a>
</p>

<p align="center">
  <a href="#빠른-시작"><b>Docker로 직접 운영하기</b></a> ·
  <a href="https://convert.aquilaxk.site/ko"><b>서비스 바로가기</b></a> ·
  <a href="https://convert.aquilaxk.site/ko/api-docs"><b>API 문서</b></a> ·
  <a href="https://aquilaxk.github.io/filefairy/ko/"><b>프로젝트 페이지</b></a> ·
  <a href="#문서"><b>문서</b></a> ·
  <a href="README.md">English</a> | 한국어
</p>

**13개 카테고리**, **333개 포맷**, **3,152개 변환 쌍**을 지원합니다. <https://convert.aquilaxk.site>에서 일일 크레딧 제한이나 유료 요금제 없이 무료로 바로 쓰거나 Docker Compose로 자체 인프라에 배포할 수 있습니다.

## 주요 기능

- **13개 카테고리 333개 포맷 지원**: 하나의 API로 이미지(카메라 RAW 포함), 문서, 압축 파일, 동영상, 오디오, 자막, 전자책, 스프레드시트, 프레젠테이션, 데이터·표, 벡터, 글꼴, CAD·3D 사이의 `3,152`개 변환 쌍을 지원합니다. 전체 목록은 [지원 포맷 매트릭스](#지원-포맷-매트릭스-13개-카테고리)에 있습니다.
- **유료 요금제 없는 완전 무료 이용**: 기본 설정(`PRICING_ENABLED=false`, 정책 결정 660, [docs/policy-decisions.md](docs/policy-decisions.md) 참고)에서 일일 크레딧 한도와 유료 요금제를 중단했습니다. 비로그인 사용자는 파일당 1 GB까지 올릴 수 있고 로그인 계정은 파일당 10 GB, 동시 작업 25개, 비동기 타임아웃 60분을 지원하며 서비스 남용 방지용 안전 한도는 유지합니다.
- **샌드박스 엔진**: 외부 CLI 도구(LibreOffice, FFmpeg, Poppler, Tesseract, 7-Zip, Calibre, veraPDF, Pandoc, qpdf, dcraw_emu)는 작업마다 Linux 네임스페이스와 Landlock ABI v4+/v6 자식 샌드박스에서 실행합니다. HTML → PDF는 외부 네트워크가 차단된 오프라인 Chromium(`engine: "chrome"`)도 선택할 수 있습니다. `sharp`/libvips는 기본 인프로세스 또는 Linux 프로덕션 컨테이너의 `sharp-sandbox-helper`에서 동작하며 순수 TypeScript 바이너리 코덱(HWP 5.0, BZip2, 글꼴 테이블, 벡터 경로, 팔레트 양자화)은 `cpu-pool`에 격리합니다.
- **다국어·구조화 OCR**: PP-OCRv5 모바일 ONNX 모델로 36개 언어와 `auto` 스크립트 자동 감지를 지원합니다. 검색 가능한 PDF와 구조화 출력(`hOCR`, `ALTO`, `JSON`), 브라우저 Edge OCR을 제공합니다.
- **PDF/A 검증**: 모든 PDF/A 출력은 요청한 준수 수준에 맞춰 veraPDF로 검증합니다.
- **동기 변환과 큐 변환**: `POST /api/v1/convert`는 즉시 응답하거나 `Prefer: respond-async`로 비동기 큐에 넣습니다. `POST /api/v1/jobs`는 단일 변환, `tasks` 파이프라인, `graph` DAG를 Redis 큐에서 실행하며 노드 제어와 HMAC-SHA256 웹훅을 지원합니다.
- **유틸리티 도구·최적화·웹사이트 캡처**: `/api/tools/*` 라우트 31개로 PDF(쪽 번호, 복구, 선형화, 평탄화, 서명 검증, 자르기, N-up 포함)·이미지·오디오·동영상·압축 파일(압축률, ZIP/7z 암호, `tar.zst`/`tar.xz`, 선택 추출)을 편집합니다. PDF·PNG·JPEG·WebP·AVIF·GIF·SVG 최적화와 무손실 XMP 메타데이터 병합을 지원하며 `/api/capture/jobs`로 웹 페이지를 PDF·PNG·JPG로 캡처합니다.
- **대용량 업로드**: tus 1.0.0 이어올리기와 사전 서명 직접 멀티파트 업로드를 지원하며 S3·OCI·로컬 디스크 저장소를 선택할 수 있습니다.
- **엄격한 입력 검증**: 0바이트 파일, 위조된 매직 바이트, 손상된 헤더, 지원하지 않는 변환 쌍은 HTTP 400 또는 422로 거부합니다. 조용한 대체 처리는 없습니다.
- **예약 삭제**: 변환 결과는 첫 완료 다운로드 후 10분 또는 변환 후 1시간이 지나면 삭제합니다. 업로드는 해당 파일을 읽는 마지막 작업이 끝난 뒤 10분 후에 삭제합니다(정책 결정 125, [docs/policy-decisions.md](docs/policy-decisions.md) 색인 참고).
- **다국어 웹 앱·최신 인증·상태 페이지**: 5개 UI 언어(`en`, `ko`, `es`, `de`, `fr`), Google·GitHub OAuth, WebAuthn 패스키, TOTP 2단계 인증, 포맷 쌍 페이지(`/pdf-to-docx`, `/png-to-webp`, `/mp4-to-mp3`), 대화형 [`/job-builder`](https://convert.aquilaxk.site/ko/job-builder), 공개 [`/status`](https://convert.aquilaxk.site/ko/status) 페이지, OpenAPI 3.1 문서를 제공합니다.

## 지원 포맷 매트릭스 (13개 카테고리)

아래 포맷을 읽고 씁니다. `GET /api/formats`로 배포 환경이 지원하는 변환 쌍과 엔진 목록을 조회할 수 있습니다.

<!-- registry-stats:start -->
| Category | Format Count | Supported Extensions |
| :--- | ---: | :--- |
| **Images** (`image`) | 60 | 3FR, AI, ARW, AVIF, BMP, CR2, CR3, CRW, CUR, DCR, DDS, DNG, EPS, ERF, EXR, GIF, HEIC, HEIF, HIF, ICB, ICNS, ICO, IIQ, J2K, JFIF, JIF, JP2, JPE, JPEG, JPF, JPG, JXL, KDC, MOS, MRW, NEF, ORF, PBM, PCD, PCX, PEF, PGM, PNG, PNM, PPM, PSB, PSD, RAF, RAW, RW2, TGA, TIF, TIFF, VDA, VST, WBMP, WEBP, X3F, XCF |
| **Documents** (`document`) | 44 | ABW, DJVU, DOC, DOCM, DOCX, DOT, DOTX, EML, FODT, HOCR, HTM, HTML, HWP, HWPX, LATEX, LOG, LWP, MAN, MARKDOWN, MD, MSG, ODD, ODG, ODT, OTT, OXPS, PAGES, PDB, PDF, PDFA, PUB, RST, RTF, SDW, SXW, TEX, TEXT, TXT, WPD, WPS, XHTML, XML, XPS, ZABW |
| **Archives** (`archive`) | 48 | 7Z, ACE, ALZ, ARC, ARJ, BZ, BZ2, CAB, CPIO, DEB, DMG, EAR, GZ, IMG, ISO, JAR, LHA, LZ, LZH, LZMA, LZO, RAR, RPM, RZ, TAR, TAR.7Z, TAR.BZ, TAR.BZ2, TAR.GZ, TAR.LZO, TAR.XZ, TAR.Z, TAR.ZST, TAZ, TBZ, TBZ2, TGZ, TLZ, TXZ, TZ, TZO, TZST, WAR, XZ, Z, ZIP, ZST, ZSTD |
| **Video** (`video`) | 39 | 3G2, 3GP, 3GPP, ASF, AV1, AVI, CAVS, DIVX, DV, DVR, F4V, FLV, H264, H265, HEVC, M2TS, M2V, M4V, MKV, MOD, MOV, MP4, MPE, MPEG, MPG, MTS, MXF, OGV, QT, RM, RMVB, SWF, TS, VOB, WEBM, WEBP, WMV, WTV, XVID |
| **Audio** (`audio`) | 30 | AAC, AC3, AIF, AIFC, AIFF, ALAC, AMR, APE, AU, CAF, DSS, DTS, FLAC, M4A, M4B, MID, MIDI, MKA, MP3, MPC, OGA, OGG, OPUS, RA, SPX, VOC, WAV, WAVE, WEBA, WMA |
| **Subtitles** (`subtitle`) | 5 | ASS, SRT, SSA, SUB, VTT |
| **Ebooks** (`ebook`) | 24 | AZW, AZW3, AZW4, CB7, CBC, CBR, CBT, CBZ, CHM, DJV, EPUB, FB2, HTMLZ, IBOOKS, LIT, LRF, MOBI, OEB, PML, PRC, RB, SNB, TCR, TXTZ |
| **Spreadsheets** (`spreadsheet`) | 21 | 123, DBF, DIF, ET, FODS, NUMBERS, ODS, OTS, PRN, QPW, SDC, SLK, WK1, WK3, WK4, WKS, XLS, XLSM, XLSX, XLT, XLTX |
| **Presentations** (`presentation`) | 18 | DPS, FODP, KEY, KEYNOTES, ODP, OTP, POT, POTX, PPS, PPSX, PPT, PPTM, PPTX, PRESENTATION, SDA, SHW, SXD, SXI |
| **Data & Tables** (`data`) | 11 | CSV, JSON, JSONL, NDJSON, PARQUET, TAB, TOML, TSV, XML, YAML, YML |
| **Vector** (`vector`) | 10 | CDR, CGM, EMF, PS, SK, SK1, SVG, SVGZ, VSD, WMF |
| **Fonts** (`font`) | 10 | BIN, DFONT, EOT, OTF, PFA, PFB, SVG, TTF, WOFF, WOFF2 |
| **CAD & 3D** (`cad`) | 13 | DGN, DWF, DWFX, DWG, DWS, DWT, DXF, IGES, IGS, OBJ, STEP, STL, STP |
<!-- registry-stats:end -->

`src/lib/registry.ts`를 수정한 뒤에는 아래 명령으로 `docs/generated/registry-stats.json`과 위 표를 다시 만듭니다.

```bash
npm run docs:generate
```

## 빠른 시작

Node.js 24 이상, npm 10 이상, 워커 실행용 Docker(Compose 포함)가 필요합니다.

```bash
git clone https://github.com/AquilaXk/filefairy.git
cd filefairy
npm install
docker compose up -d   # Redis와 워커 1개, 로컬 스토리지, 클라우드 설정과 시크릿 불필요
npm run dev            # 웹 앱: http://localhost:3000
```

`docker compose up`은 Redis와 모든 큐를 처리하는 워커 1개를 띄웁니다. 리소스 등급별 워커를 따로 운영하려면 `docker compose --profile split up -d --scale worker=0`을 실행하세요. 프로덕션 빌드는 `npm run build` 뒤 `npm start`로 실행합니다.

### 리소스별 워커 분리와 사이징 (`--profile split`)

| 서비스 | 큐 / 프로필 | 동시성 | CPU / RAM | 담당 작업 |
| :--- | :--- | :--- | :--- | :--- |
| `worker` | 전체 큐 (기본값) | 로컬 `3` / 프로덕션 `4` | 로컬 `2.5` CPU / `10 GB`, 프로덕션 `2.1` CPU / `14 GB` | 단일 컨테이너로 모든 리소스 등급 처리 |
| `worker-light` | `WORKER_QUEUES=light` (`--profile split`) | `6` | `2.0` CPU / `4 GB` | 텍스트·마크업, 데이터, 자막, 글꼴, 소형 웹 이미지, SVG (`<= 10 MB`) |
| `worker-cpu` | `WORKER_QUEUES=cpu` (`--profile split`) | `3` | 로컬 `2.5` CPU / `10 GB`, 프로덕션 `12 GB` | 동영상, 오디오, Office·PDF·HWP, 전자책, 압축 파일, 대형 이미지, 래스터→SVG 또는 `> 10 MB` |
| `worker-memory` | `WORKER_QUEUES=memory` (`--profile split`) | `1` (`WORKER_MAX_RSS_MB=12288`) | `2.0` CPU / `14 GB` | OCR, 고DPI 렌더링·교정, CAD·3D, 카메라 RAW 또는 `> 50 MB` |
| `worker-gpu` | `WORKER_QUEUES=gpu` (`--profile gpu` 또는 `--profile split`, `/dev/dri`) | `3` | `4.0` CPU / `12 GB` | 명시적 `hwaccel` VA-API 작업 (소프트웨어 동영상은 `cpu` 큐로 라우팅) |

### 에어갭·폐쇄망 운영 모드

외부 인터넷 통신 없이 운영하려면 `HTML_IMAGE_FETCH=off`, `CAPTURE_WEBSITE_ENABLED=false`, `STRICT_SANDBOX=true`를 설정하세요. 워커 컨테이너는 읽기 전용 루트 파일시스템, `cap_drop: ALL`, `docker/seccomp-worker.json` 프로파일로 실행합니다. Kubernetes 환경에서는 Redis와 스토리지 트래픽만 허용하는 `NetworkPolicy`로 워커 외부 통신을 차단할 수 있습니다. 자세한 보안 설정과 매니페스트는 [docker/AIRGAP.md](docker/AIRGAP.md)를 참고하세요.

프로덕션 스택(웹, 워커, Redis, 리소스 한도)은 `docker-compose.prod.yml`을 사용합니다. 전체 배포 절차는 프로젝트 페이지의 [셀프 호스팅 가이드](https://aquilaxk.github.io/filefairy/ko/getting-started/self-hosting/)와 [docs/deploy-oci.md](docs/deploy-oci.md)를 참고하세요.

## 클라이언트와 패키지

### 공식 SDK와 CLI

[sdk/](sdk) 디렉터리에 8개 공식 클라이언트가 있습니다(설치 명령과 런타임 버전은 [sdk/README.md](sdk/README.md) 참고). 7개 언어 SDK(**TypeScript**, **Python**, **Go**, **PHP**, **Java**, **Ruby**, **.NET**)와 무의존 CLI(**`filefairy-cli`**, `sdk/cli`)를 제공합니다.

| 클라이언트 | 디렉터리 | 패키지 |
| :--- | :--- | :--- |
| TypeScript / JavaScript | `sdk/typescript` | `filefairy-sdk` (npm) |
| Python | `sdk/python` | `filefairy-sdk` (PyPI) |
| Go | `sdk/go` | `github.com/AquilaXk/filefairy/sdk/go` |
| PHP | `sdk/php` | `filefairy/sdk` (Packagist) |
| Java | `sdk/java` | `io.filefairy:filefairy-sdk` (Maven) |
| Ruby | `sdk/ruby` | `filefairy-sdk` (RubyGems) |
| .NET (C#) | `sdk/dotnet` | `FileFairy.Sdk` (NuGet) |
| CLI | `sdk/cli` | `filefairy-cli` (npm) |

### 독립 워크스페이스 패키지

`packages/` 아래에 4개 독립 npm 패키지가 있습니다(모두 Apache-2.0, Node.js 20+):

- **`filefairy-mcp`** (`packages/filefairy-mcp`): stdio JSON-RPC와 Streamable HTTP(`POST`/`DELETE` `/mcp`)를 지원하는 무의존 MCP 서버입니다.
- **`filefairy-archive`** (`packages/filefairy-archive`): ACE, ALZ, ARC, Classic HFS, RZIP, 비압축 RAR 4.x용 fail-closed 아카이브 리더입니다.
- **`filefairy-format-signatures`** (`packages/filefairy-format-signatures`): 무의존 매직 바이트 MIME 스니퍼, OLE2 검사기, 확장자 위조 탐지기입니다.
- **`filefairy-subtitles`** (`packages/filefairy-subtitles`): SRT, WebVTT, ASS, SSA, MicroDVD용 무의존 자막 파서와 메타데이터 검사기입니다.

## API

API 문서는 `/api-docs`에서 볼 수 있으며 [`/api-docs/quickstart`](https://convert.aquilaxk.site/ko/api-docs/quickstart)부터 읽으면 됩니다. 주제별 페이지는 `quickstart`, `convert`, `jobs`, `presets`, `watched-sources`, `storage-credentials`, `signed-urls`, `sandbox`, `webhooks`, `uploads`, `downloads`, `formats`, `ocr-languages`, `archives`, `usage`, `errors`를 다룹니다. 이름 지정 작업 파이프라인은 [`/job-builder`](https://convert.aquilaxk.site/ko/job-builder)에서 직접 조합해 실행할 수 있습니다. OpenAPI 3.1 문서는 `GET /api/v1/openapi.json`(별칭 `GET /api/openapi.json`)에서 제공합니다.

파일을 동기 방식으로 변환하는 예시입니다.

```bash
curl -X POST https://convert.aquilaxk.site/api/v1/convert \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@report.docx" \
  -F "targetFormat=pdf" \
  -o response.json
```

API 키는 `x-api-key` 헤더로도 보낼 수 있으며, 세분화된 v2 스코프, IP/CIDR 허용 목록, 만료일을 지원합니다. 응답은 `fileId`, `fileName`, `mimeType`, `size`, `downloadUrl`, `expiresAt`이 담긴 JSON이며, 결과가 작으면 `dataUri`도 포함합니다. `Accept: application/octet-stream`(또는 `?raw=true`)을 보내면 변환된 바이트를 바로 스트리밍합니다.

```bash
curl -X POST "https://convert.aquilaxk.site/api/v1/convert?raw=true" \
  -H "Authorization: Bearer $FILEFAIRY_API_KEY" \
  -F "file=@photo.png" -F "targetFormat=webp" -o photo.webp
```

일일 크레딧 제한과 유료 요금제 없이 무료로 사용할 수 있습니다(`PRICING_ENABLED=false`, 정책 결정 660, [docs/policy-decisions.md](docs/policy-decisions.md) 색인 참고). 비로그인 호출자는 파일당 1 GB(로그인 시 10 GB)까지 올릴 수 있으며 버스트·동시성(25개)·타임아웃(비동기 60분 / 동기 90초)·크기 안전 한도는 유지합니다.

<details>
<summary>공개 v1 엔드포인트 (<code>/api/v1/*</code>)</summary>

- **동기 변환**: `POST /api/v1/convert` (`multipart/form-data`, `file`, `targetFormat`, 선택 `options`, 선택 `Idempotency-Key` 헤더). 스트리밍 raw 동기 응답, `Prefer: respond-async`(`202`), `pdf` → `json` 구조화 OCR JSON, `customFonts` 번들, 엔진 선택(HTML → PDF용 선택형 오프라인 Chromium `engine: "chrome"` 포함)을 지원합니다.
  - `layout` (PDF → TXT): `true`이면 페이지 배치를 유지해서 표의 행이 한 줄로 남습니다. 기본값은 읽기 순서대로 열 단위로 텍스트를 추출합니다.
  - `imageDpi` (72-1200)와 `jpegQuality` (1-100) (오피스 → PDF): 압축 프로필을 지정합니다. 기본값은 내장 JPEG 스트림, 문서 개요, 링크를 그대로 유지합니다.
  - `pdfa` (`{"conformance": "pdfa-1b" | "pdfa-2b" | "pdfa-3b"}`) 또는 `pdfStandard`: PDF/A 출력을 요청합니다. 수준을 지정하지 않으면(`{}` 또는 `"pdfa"`) PDF/A-2b로 생성합니다. veraPDF가 없으면 `503`을, 검증 실패 시 `failedRules`와 요청한 `profile`을 담아 `422`를 반환합니다.
- **작업과 DAG 파이프라인**: `POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`, `GET /api/v1/jobs/:id/wait`, `DELETE /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/retry`, `POST /api/v1/jobs/:id/nodes/:nodeId/cancel`, `POST /api/v1/jobs/:id/nodes/:nodeId/retry`. 단일 변환, 순차 `tasks` 파이프라인, 다중 노드 `graph` DAG를 지원하며 `ignore_error`, `waiting_reason`, pub/sub 완료 대기 깨우기, 동시성·공정성 제한, HMAC-SHA256 웹훅을 제공합니다. `optimize`는 PDF·PNG·JPEG·WebP·AVIF·GIF·SVG를 지원하고 `metadata.write`는 XMP 패킷을 무손실로 병합합니다.
- **작업 카탈로그**: `GET /api/v1/operations`는 40개 DAG 작업, 설치된 엔진, 무료 과금 메타데이터(`PRICING_ENABLED=false`에서 `baseWeight: 0`), 리전 가드 메타데이터를 돌려줍니다.
- **프리셋**: `POST /api/v1/presets`, `GET /api/v1/presets`, `GET /api/v1/presets/:id`, `PATCH /api/v1/presets/:id`, `DELETE /api/v1/presets/:id`로 재사용 가능한 변환 옵션과 워크플로 템플릿을 관리합니다.
- **감시 폴더**: `POST /api/v1/watched-sources`, `GET /api/v1/watched-sources`, `GET /api/v1/watched-sources/:id`, `PATCH /api/v1/watched-sources/:id`, `DELETE /api/v1/watched-sources/:id`, `POST /api/v1/watched-sources/:id/poll`로 원격 저장소 자동 폴링을 설정합니다.
- **BYOS 저장소 자격 증명**: `POST /api/v1/storage/credentials`, `GET /api/v1/storage/credentials`, `DELETE /api/v1/storage/credentials/:id`로 고객 저장소 자격 증명을 암호화해 관리합니다.
- **서명된 URL**: `POST /api/v1/signed-urls`, `GET /api/v1/signed-urls`, `GET /api/v1/signed-urls/:id`, `DELETE /api/v1/signed-urls/:id`, `GET`·`HEAD /api/v1/signed-urls/:id/run`으로 온디맨드 HMAC 서명 변환 링크를 관리하고 실행합니다.
- **Sandbox 해시**: `POST /api/v1/sandbox/hashes`, `GET /api/v1/sandbox/hashes`, `DELETE /api/v1/sandbox/hashes/:hash`로 Sandbox API 키용 허용 테스트 파일(최대 5 MiB, 시간당 60회)을 등록합니다.
- **웹훅과 DLQ**: `POST /api/v1/webhooks`, `GET /api/v1/webhooks`, `GET /api/v1/webhooks/:id`, `PATCH /api/v1/webhooks/:id`, `DELETE /api/v1/webhooks/:id`, `POST /api/v1/webhooks/:id/test`, `GET /api/v1/webhooks/:id/deliveries`, `POST /api/v1/webhooks/secrets/rotate`(CLI `filefairy webhooks secrets rotate` 지원). 전송 기록은 `GET /api/webhooks/deliveries`에서, 데드레터 큐는 `/api/webhooks/dlq`(`GET`, `DELETE`, `POST /api/webhooks/dlq/:id/replay`)에서 관리합니다.
- **사용량**: `GET /api/keys/usage`는 현재 키의 사용 상태를 돌려줍니다(`PRICING_ENABLED=false`에서는 `unlimited: true`).
- **tus 1.0.0 업로드**: `OPTIONS`·`POST /api/v1/uploads`, `HEAD`·`PATCH`·`DELETE /api/v1/uploads/:id`.
- **직접 멀티파트 업로드**: `POST /api/v1/uploads/direct`, `PUT /api/v1/uploads/direct/part`, `POST /api/v1/uploads/direct/complete`, `DELETE /api/v1/uploads/direct/:id`.
- **압축 파일 검사**: `POST /api/v1/archives/inspect`는 압축을 풀지 않고 엔트리 목록과 암호화 여부를 알려 줍니다.
- **OCR 언어**: `GET /api/v1/ocr/languages`는 설치된 언어 팩과 스크립트 메타데이터를 돌려줍니다.

</details>

<details>
<summary>웹 앱 엔드포인트</summary>

- `POST /api/convert`, `POST /api/convert/batch`(ZIP 묶음): 동기 변환입니다.
- `GET /api/formats`: 포맷 레지스트리 조회입니다. 선택 쿼리 파라미터는 `category`, `source`, `target`, `engine`입니다.
- `POST /api/tools/*`: PDF(병합·분할·회전·삭제·추출·순서 변경·암호 설정·해제·워터마크·서명·교정·메타데이터와 백엔드 전용 쪽 번호·복구·선형화·평탄화·서명 검증·자르기·N-up), 이미지(크기 조절·자르기·무손실 EXIF 제거·썸네일·워터마크), 오디오·동영상(무손실 지원 자르기·추출·워터마크·미디어 패키지), 압축 파일(압축률·ZIP/7z 암호·`tar.zst`/`tar.xz` 생성과 선택 추출) 유틸리티 라우트 31개입니다.
- `POST /api/capture/jobs`: 웹 페이지를 PDF, PNG, JPG로 캡처합니다.
- `POST /api/fetch-url`: 원격 URL 가져오기입니다. 본문은 `{"url": "https://example.com/asset.png"}`입니다.
- `POST /api/queue/jobs`에 `{"filename": "model.step", "targetFormat": "stl", "storageKey": "...", "fileSize": 1048576, "options": {}}`를 보내 작업을 제출합니다. `GET /api/queue/jobs/:id`로 상태를 조회하고(`?stream=true`는 Server-Sent Events), `DELETE /api/queue/jobs/:id`로 취소합니다. `GET /api/queue/stats`는 큐 지표를 반환합니다(웹 서비스의 루프백 포트 전용이며, 프록시는 전달하지 않습니다).
- `POST /api/storage/multipart`의 `action` 값은 아래와 같습니다.
  - `initiate`: JSON 본문 `{"filename": "archive.zip", "mimeType": "application/zip", "totalSize": 104857600}`(선택 `partSize`, 작업 전달 때는 `contentType`과 `fileSize`)을 보내면 `uploadId`, `key`, `partSize`, `totalParts`, `expiresAt`을 돌려줍니다.
  - `chunk`: `?action=chunk&uploadId=...&partNumber=1`에 `application/octet-stream` 본문과 `Content-Length`를 보냅니다.
  - `complete`: `{"uploadId": "...", "parts": [{"partNumber": 1, "etag": "..."}]}`를 보냅니다.
  - `abort`: `{"uploadId": "..."}`를 보냅니다.
  - `GET /api/storage/file/[...key]`로 저장된 파일을 내려받습니다.
- `GET /api/health`: `redis`(설정한 경우)와 `storage` 점검 결과에 따라 `{"status": "healthy" | "unhealthy"}`(`DEPLOYMENT_REGION` 설정 시 `region` 포함)와 HTTP `200` 또는 `503`을 반환합니다. 네이티브 도구 10종(`soffice`, `ffmpeg`, `ffprobe`, `pdftoppm`, `pdftotext`, `tesseract`, `7z`, `dcraw_emu`, `ebook-convert`, `pandoc`)을 보조 구성 요소로 점검합니다. 와일드카드(`*`) 스코프 API 키로 요청하면 `components`를 포함하며, 프로덕션에서는 루프백 호출로 제한합니다. 프로세스 생존 확인은 `GET /api/health/live`, 루프백 전용 스모크 변환은 `GET /api/health/conversion`을 사용합니다.

</details>

## 설정

서버와 워커는 시작할 때 환경 변수 전체를 검증하며, 형식이 잘못된 값이 있으면 실행하지 않습니다. 변수 전체는 [docs/configuration.md](docs/configuration.md)에 있고, 시작용 파일은 [docs/configuration.example.env](docs/configuration.example.env)입니다.

<details>
<summary>프로덕션에서 특히 중요한 설정</summary>

- `KEY_HASH_PEPPER`: API 키 해시를 일반 SHA-256 대신 HMAC-SHA256으로 저장하는 서버 측 비밀 값입니다. 32바이트 이상의 무작위 값을 사용하세요. 무중단으로 교체하려면 새 값을 설정하고 이전 값을 `KEY_HASH_PEPPER_PREVIOUS`에 넣으세요. 이전 값에만 맞는 키는 첫 인증 때 검증한 뒤 새 값으로 다시 해시합니다. `KEY_HASH_PEPPER_PREVIOUS` 없이 교체하면 기존 키를 더 이상 사용할 수 없습니다.
- `JOB_SECRET_KEK`: 큐에 저장되는 작업 데이터의 서명 URL과 요청 헤더를 봉인하는 전용 비밀 값입니다(AES-256-GCM, 작업 ID에 결합). 프로덕션에서는 웹 앱과 모든 워커에 필요합니다. `openssl rand -hex 32` 같은 값을 사용하고, JWT·보관소·암호화 비밀 값은 재사용하지 마세요. 이 값이 없으면 `docker-compose.prod.yml`은 워커를 시작하지 않습니다. 프로덕션이 아니면 개발용 키를 사용합니다.
- `JOB_SECRET_KEK_PREVIOUS`: 선택 사항입니다. 교체할 때 이전 `JOB_SECRET_KEK` 값을 넣으면 교체 전에 큐에 들어간 작업을 계속 열 수 있습니다. 해당 작업이 끝나면 제거하세요. 설정하지 않은 키로 봉인된 작업은 알 수 없는 키 오류로 실패합니다.
- `EASYCONVERT_MAX_INPUT_PIXELS`: 정지 이미지(또는 문서 안의 이미지)가 선언할 수 있는 최대 픽셀 수입니다. 이보다 큰 이미지는 픽셀을 디코딩하기 전에 컨테이너 헤더만 읽고 HTTP 413으로 거부합니다. 기본값은 100000000(100메가픽셀)이며 십진수만 허용합니다. 268402689(16383 x 16383)보다 큰 값은 268402689로 낮춥니다. 형식이 잘못된 값은 시작 시 스키마 검증에서 fail-closed로 거부하며 서버를 시작하지 않습니다. 프로세스 안에서 픽셀 단위로 처리하는 경로(Oklab·Riemersma 팔레트 양자화, 카메라 RAW 센서, Ultra HDR)에는 더 엄격한 내장 한도가 적용됩니다.
- `TRUSTED_PROXIES`: 클라이언트 IP 신뢰 모드입니다. 프로덕션 엣지 미들웨어는 `TRUSTED_PROXIES` 또는 `TRUSTED_CDN` 중 하나를 요구하며, 둘 다 없으면 API 요청에 503을 반환합니다. 서버 앞 프록시 홉의 CIDR 목록을 넣거나, 서버가 직접 노출된 경우 `none`을 설정하세요(`none`일 때는 모든 클라이언트가 속도 제한 버킷 하나를 공유합니다).
- `TRUSTED_CDN`: 검증된 Cloudflare 엣지 홉의 `CF-Connecting-IP`를 신뢰하려면 `cloudflare`로 설정하세요. 단독 설정만으로도 프로덕션 엣지 미들웨어 요구 조건을 충족합니다.
- `TRUSTED_PROXY_HEADER`: 프록시가 관리하는 전달 헤더 하나입니다. `x-forwarded-for`(기본값) 또는 `forwarded`입니다.
- `PRICING_ENABLED`: 불리언 설정입니다(기본값 `false`). `false`일 때 유료 요금제를 중단하고 `/pricing`은 `404`, 결제 라우트는 `503`을 반환하며 DoS·안전 한도를 유지한 채 일일 크레딧 제한 없이 변환을 제공합니다.
- `REDIS_STATE_URL` / `REDIS_QUEUE_URL`: 계정·API 키·제어 평면 상태와 작업 큐의 Redis 연결을 분리하는 선택 설정입니다(미설정 시 `REDIS_URL`로 대체).
- `LOG_LEVEL`: 구조화 JSON 로그 출력 수준(`debug`, `info`, `warn`, `error`, `silent`)을 지정합니다.

[docs/client-ip-trust.md](docs/client-ip-trust.md)도 함께 참고하세요.

</details>

## 아키텍처

웹 앱(Next.js 15 App Router, TypeScript)이 요청을 받아 버스트·안전 한도를 확인하고 구조화 JSON 로그(`LOG_LEVEL`)를 남깁니다. 상태와 작업 큐는 Redis(Lua 스크립트, `REDIS_STATE_URL`·`REDIS_QUEUE_URL` 분리 지원)가 담당합니다. 워커는 외부 CLI 도구를 Linux 네임스페이스와 Landlock ABI v4+/v6 자식 샌드박스에서 실행하고 `sharp`/libvips는 인프로세스 또는 Linux 프로덕션 컨테이너의 `sharp-sandbox-helper`에서 처리하며 순수 TypeScript 바이너리 코덱은 `cpu-pool`에 오프로드합니다. 파일은 로컬 디스크, S3, OCI 오브젝트 스토리지에 저장합니다.

<details>
<summary>저장소 구조</summary>

```
filefairy/
├── src/
│   ├── app/                 # Next.js 페이지와 API 라우트
│   │   ├── [locale]/        # 5개 언어 UI (en, ko, es, de, fr): 변환기, /[slug], /api-docs, /job-builder, /status, /dashboard
│   │   └── api/             # convert, formats, tools, capture, queue, storage, keys, webhooks, health, v1/*
│   ├── components/          # UI와 API 문서 컴포넌트
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 스키마와 경로
│   │   ├── conversions/     # 변환 엔진, sharp-sandbox-helper, cpu-pool, 디스패처
│   │   ├── queue/           # Redis Lua 큐, DAG 스케줄러, 워커 생존 상태
│   │   ├── storage/         # 로컬, S3, OCI 스토리지 백엔드
│   │   ├── registry.ts      # 333개 표준 포맷 정의 및 옵션 스키마
│   │   └── slug-parser.ts   # [source]-to-[target] 라우트 파서
│   └── worker/              # 큐 워커 진입점
├── sdk/                     # 7개 언어 SDK(TS, Python, Go, PHP, Java, Ruby, .NET)와 CLI(filefairy-cli)
├── packages/                # 독립 npm 패키지 (filefairy-mcp, filefairy-archive, filefairy-format-signatures, filefairy-subtitles)
├── native/                  # 네이티브 헬퍼 (pid-init, qpdf-runner, cad-convert, capture-website)
├── docs-site/               # Astro + Starlight 프로젝트 소개 사이트
├── deploy/                  # OCI 배포 설정, Nginx, systemd, 배포 스크립트
├── e2e/                     # Playwright 종단 간·접근성 테스트
├── bench/                   # 품질·속도 벤치마크
├── docs/                    # 정책 결정 색인·분할 문서, 배포, 설정, 생성된 통계
├── scripts/                 # 빌드, 검증, 문서 생성 스크립트
├── tests/                   # Vitest 단위, 통합, 드리프트 테스트
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

</details>

## 개발

```bash
npm test                   # Vitest (단일 파일: npm test -- tests/<file>.test.ts)
npm run check              # 병렬 정적 게이트 9개 (typecheck, lint, ci:local-check, 가드 6종)
npm run ci:local-check     # CI 워크플로/액션 정적 검사와 격리된 설치 검사 (변경 파일 기준)
npm run guard:code-smells  # src 엄격 ESLint 코드 스멜 래칫 검사
npm run bench:quality      # 변환 품질 벤치마크
```

- **병렬 정적 게이트**: `npm run check`는 `typecheck`, `lint`, `ci:local-check`, `guard:anti-cheat`, `guard:code-smells`, `guard:policy-decisions`, `guard:lockfile`, `guard:test-durations`, `guard:api-surface` 9개 게이트를 병렬로 실행합니다.
- **CI 로컬 게이트**: `npm run ci:local-check`는 워크플로와 액션 YAML을 정적으로 검사하고, `.github/actions/ci-setup/install-tools.sh`를 컨테이너(또는 bash 4+ 호스트 대체 경로)에서 실행해 작업 한도, 다운로드 한도, 재시도, 다이제스트 검사를 확인합니다. `--changed`는 `.github/`, `scripts/ci-*`, `scripts/install-*`가 바뀐 경우에만 돌고, `--all`은 강제 실행, `--live`는 고정된 다운로드 주소도 확인합니다.
- **코드 스멜 래칫**: `npm run guard:code-smells`는 `src/**/*.{ts,tsx}`에 6개 엄격 규칙(`complexity` 30, `max-depth` 5, `max-params` 6, `no-nested-ternary`, `no-console`, `no-explicit-any`)을 적용합니다(파일·함수 줄 수 제한은 두지 않습니다). 인라인 `eslint-disable` 주석은 무시합니다. `.github/code-smell-baseline.json` 기준선은 현재 0건(`[]`)이므로 새 위반이 생기면 게이트가 실패합니다.
- **정책 결정**: 출력 기본값, 한도, 엔진, 품질 게이트는 `docs/policy-decisions/*.md`에 기록하고 [docs/policy-decisions.md](docs/policy-decisions.md)에서 색인합니다. 정책을 바꾸는 커밋에서 해당 분할 문서와 색인을 함께 갱신하세요.
- **운영**: [docs/operations/README.md](docs/operations/README.md), [docs/deploy-oci.md](docs/deploy-oci.md), [docs/slo.md](docs/slo.md)를 참고하세요.
- **정적 분석**: SonarCloud를 사용하며, 설정은 `sonar-project.properties`에 있습니다.

관리자는 한 명입니다. 변경은 `main`에 바로 올리며 push마다 CI가 돕니다. 남은 일은 저장소에 올리지 않는 로컬 `TODO.md`에서 관리합니다. 배포할 때마다 릴리스에 태그를 달고 짧은 노트를 직접 씁니다([docs/deploy-oci.md](docs/deploy-oci.md)의 "Releases", [CHANGELOG.md](CHANGELOG.md) 참고).

## 문서

- [프로젝트 페이지](https://aquilaxk.github.io/filefairy/ko/)([docs-site/](docs-site)에서 빌드)
- [셀프 호스팅 가이드](https://aquilaxk.github.io/filefairy/ko/getting-started/self-hosting/)
- [에어갭 컨테이너 강화](docker/AIRGAP.md)
- [SDK와 CLI](sdk/README.md)
- [설정](docs/configuration.md)
- [OCI 배포](docs/deploy-oci.md)
- [정책 결정](docs/policy-decisions.md)
- [클라이언트 IP 신뢰](docs/client-ip-trust.md)
- [운영](docs/operations/README.md)
- [SLO](docs/slo.md)
- [라이선스 안내](docs/licensing.md)
- [보안 정책](SECURITY.md)
- [변경 이력](CHANGELOG.md)

## 피드백

버그를 찾았거나 필요한 포맷이 없다면 [이슈](https://github.com/AquilaXk/filefairy/issues/new/choose)를 열어 제보하세요. 질문, 아이디어, 사용 사례는 [Discussions](https://github.com/AquilaXk/filefairy/discussions)에 공유하세요. FileFairy가 도움이 되었다면 스타를 눌러 응원하세요. 다른 사람도 프로젝트를 쉽게 찾을 수 있습니다.

## 후원

FileFairy는 무료 오픈소스입니다. 후원금은 개발 시간과 변환을 실행하는 서버 비용에 쓰입니다. 후원은 [github.com/sponsors/AquilaXk](https://github.com/sponsors/AquilaXk)에서 할 수 있습니다.

### 후원자

여러분의 이름을 기다립니다. [후원하기](https://github.com/sponsors/AquilaXk)

## 보안

취약점은 [SECURITY.md](SECURITY.md)에 적힌 방법으로 비공개 제보하세요. 공개 이슈에는 올리지 마세요.

## 라이선스

FileFairy는 [Apache License 2.0](LICENSE)로 배포합니다. 자체 라이선스를 유지하는 부분은 [NOTICE](NOTICE)에 적혀 있습니다. 2026-11-12 이전에 공개한 버전은 MIT License로 배포했습니다.

- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md): 프로덕션 의존성의 저작권과 라이선스 고지입니다.
- [docs/licensing.md](docs/licensing.md): 외부 CLI 도구(FFmpeg, Poppler, veraPDF), LGPL 재링크, unRAR 조건, 코덱 특허 안내입니다.
