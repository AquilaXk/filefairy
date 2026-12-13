---
title: 아키텍처
description: 요청이 웹 앱, Redis 큐, 샌드박스 워커를 거쳐 처리되는 흐름과 저장소 구조입니다.
---

웹 앱(Next.js 15 App Router, TypeScript)이 요청을 받아 쿼터를 확인합니다. 작업은 Redis(Lua 스크립트)에 쌓이고, 워커가 변환마다 샌드박스 자식 프로세스를 띄워 처리합니다. 파일은 로컬 디스크, S3, OCI 오브젝트 스토리지에 둡니다.

## 엔진

LibreOffice, FFmpeg, libvips, Poppler, Tesseract, 7-Zip, Calibre, veraPDF는 작업마다 격리된 샌드박스에서 외부 도구로 실행합니다. 일부 포맷은 프로세스 안의 TypeScript 엔진이 처리합니다. HWP 5.0(OLE2 CFBF), BZip2, TrueType/OpenType 폰트 테이블, B-스플라인·베지에 경로 평탄화, Oklab·NeuQuant 팔레트 양자화가 여기에 속합니다.

## 저장소 구조

```
filefairy/
├── src/
│   ├── app/                 # Next.js 페이지와 API 라우트
│   │   ├── [locale]/        # 다국어 UI (변환기, /[slug], /api-docs)
│   │   └── api/             # convert, formats, queue, storage, keys, health, v1/*
│   ├── components/          # UI와 API 문서 컴포넌트
│   ├── lib/
│   │   ├── api/openapi/     # OpenAPI 3.1 스키마와 경로
│   │   ├── conversions/     # 변환 엔진과 디스패처
│   │   ├── queue/           # Redis 큐 (bullmq-engine.ts, conversion-queue.ts)
│   │   ├── storage/         # 로컬, S3, OCI 스토리지 백엔드
│   │   ├── registry.ts      # 표준 포맷 정의 및 옵션 스키마
│   │   └── slug-parser.ts   # [source]-to-[target] 라우트 파서
│   └── worker/              # 큐 워커 진입점
├── sdk/                     # TypeScript, Python 클라이언트
├── bench/                   # 품질·속도 벤치마크
├── docs/                    # 정책 결정, 배포, 설정, 생성된 통계
├── scripts/                 # 빌드, 검증, 문서 생성 스크립트
├── tests/                   # Vitest 단위, 통합, 드리프트 테스트
├── Dockerfile.web, Dockerfile.worker
└── docker-compose.yml, docker-compose.prod.yml
```

## 정책 결정

출력 기본값, 한도, 엔진, 품질 게이트는 근거와 함께 [docs/policy-decisions.md](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)에 기록합니다.
