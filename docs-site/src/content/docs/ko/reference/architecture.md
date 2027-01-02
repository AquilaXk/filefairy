---
title: 아키텍처
description: Next.js 웹 앱, 분리된 Redis, 샌드박스 워커, 네이티브 엔진을 거치는 요청 흐름과 저장소 구조입니다.
---

웹 앱(Next.js 15 App Router, TypeScript)이 요청을 검증하고 버스트·안전 한도를 적용하며 구조화 JSON 로그(`LOG_LEVEL`)를 남깁니다. 영구 제어 평면 상태(`REDIS_STATE_URL`)와 휘발성 큐(`REDIS_QUEUE_URL`)는 별도 Redis 인스턴스로 분리할 수 있습니다. 워커는 작업마다 격리된 샌드박스에서 변환을 실행하고 로컬 디스크, S3, OCI 또는 BYOS 스토리지에 객체를 저장합니다.

## 엔진과 샌드박스

- **네임스페이스 + Landlock 샌드박스 CLI 엔진**: LibreOffice, FFmpeg, Poppler, Tesseract, 7-Zip, Calibre, veraPDF, Pandoc, QPDF, LibRaw(`dcraw_emu`)는 작업마다 `pid-init` 아래에서 실행합니다. 사용자·PID·네트워크 네임스페이스와 Linux Landlock 파일·`/proc` 격리를 적용하며 지원 커널에서는 Landlock ABI v4+ TCP 차단과 ABI v6 시그널·추상 소켓 범위 제한을 함께 활성화합니다.
- **웹페이지 캡처와 오프라인 Chromium(`native/capture-website`)**: Qt WebEngine이 `capture.website`용 공개 페이지를 릴레이 전용 네트워크 네임스페이스와 Landlock 파일 격리 안에서 렌더링합니다. 선택형 `engine: "chrome"` HTML-PDF 변환은 같은 드라이버를 외부 통신이 전면 차단된 오프라인 모드로 실행합니다.
- **이미지 처리(`libvips`)**: `sharp`는 기본값으로 프로세스 안에서 실행하며, Linux 프로덕션 컨테이너에서는 `sharp-sandbox-helper` 자식 프로세스로 격리합니다(`SANDBOX_SHARP_HELPER=auto`).
- **OCR**: ONNX Runtime(`onnxruntime-node`) PP-OCRv5 모바일 모델과 Tesseract가 36개 언어와 자동 문자 감지를 처리합니다.
- **순수 TypeScript 엔진과 `cpu-pool`**: HWP 5.0(OLE2 CFBF), BZip2, TrueType/OpenType 글꼴 테이블, B-스플라인·베지에 경로 평탄화, Oklab·NeuQuant 팔레트 양자화는 TypeScript로 처리하며, 무거운 바이너리 코덱은 `cpu-pool` 워커 스레드로 분리합니다.

## 저장소 구조

```text
filefairy/
├── src/
│   ├── app/                 # Next.js 페이지와 API 라우트
│   │   ├── [locale]/        # 5개 언어 UI (en, ko, es, de, fr): 변환기, /[slug], /api-docs, /job-builder, /status
│   │   └── api/             # convert, formats, tools/*, capture/*, queue, storage, keys, webhooks, health, v1/* (v1/operations 포함)
│   ├── components/          # 웹 작업대, Job Builder, OpenAPI 문서 컴포넌트
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 스키마와 경로
│   │   ├── conversions/     # 변환 엔진, 디스패처, sharp-sandbox-helper, cpu-pool
│   │   ├── queue/           # Redis Lua 큐, DAG 스케줄러, 워커 상태 관리
│   │   ├── storage/         # 로컬, S3, OCI, BYOS 스토리지 백엔드
│   │   ├── registry.ts      # 표준 포맷 정의 및 옵션 스키마
│   │   └── slug-parser.ts   # [source]-to-[target] 라우트 파서
│   └── worker/              # 큐 워커 진입점 및 샌드박스 런처
├── packages/                # 독립 npm 패키지: filefairy-mcp, filefairy-archive, filefairy-format-signatures, filefairy-subtitles
├── native/                  # 네이티브 헬퍼: pid-init, capture-website, qpdf-runner, cad-convert
├── sdk/                     # 7개 언어 SDK (TS, Python, Go, PHP, Java, Ruby, .NET) 및 filefairy-cli
├── docs-site/               # Astro Starlight 프로젝트 및 문서 사이트
├── deploy/                  # 배포 스크립트, systemd 유닛, 컨테이너 설정
├── e2e/                     # Playwright 종단 간 테스트
├── bench/                   # 품질·속도 벤치마크
├── docs/                    # 분할된 정책 결정, 배포, 설정, 생성된 통계
├── scripts/                 # 빌드, 검증, 문서 생성 스크립트
├── tests/                   # Vitest 단위, 통합, 드리프트 테스트
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

## 정책 결정

출력 기본값, 한도, 엔진, 품질 게이트는 근거와 함께 [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)에 기록합니다.
