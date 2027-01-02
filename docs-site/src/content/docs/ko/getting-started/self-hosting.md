---
title: 직접 운영하기
description: Docker Compose로 FileFairy 변환 전용 서버를 직접 구축하고, 워커 리소스 사이징·오프라인(Air-gap) 격리·보안·Redis 설정을 구성합니다.
---

Node.js 24 이상, npm 10 이상, 워커 실행용 Docker(Compose 포함)가 필요합니다.

## 빠른 시작

```bash
git clone https://github.com/AquilaXk/filefairy.git
cd filefairy
npm install
docker compose up -d   # Redis와 워커 1개, 로컬 스토리지, 클라우드 설정과 시크릿 불필요
npm run dev            # 웹 앱: http://localhost:3000
```

`docker compose up`은 Redis와 모든 큐를 처리하는 워커 1개를 띄웁니다. 리소스 등급별 워커를 분리하려면 `docker compose --profile split up -d --scale worker=0`을 실행하세요. 프로덕션 환경에서는 `npm run build`로 빌드하고 `npm start`로 실행합니다.

프로덕션 스택(웹, 워커, Redis, 리소스 한도)은 `docker-compose.prod.yml`에 있습니다. 자세한 배포 절차는 [docs/deploy-oci.md](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)를 참고하세요.

## 워커 리소스 분리와 사이징

기본 `worker` 서비스는 4개 큐(`light`, `cpu`, `memory`, `gpu`)를 모두 처리합니다. 작업 부하가 커지면 `split` 프로필로 리소스 등급별 워커를 나누고 기본 워커를 꺼 두세요.

```bash
docker compose --profile split up -d --scale worker=0
```

`/dev/dri` 장치가 있는 호스트에서 VA-API 하드웨어 가속을 쓰려면 `--profile gpu` 프로필을 함께 실행하세요. 로컬 한도는 `docker-compose.yml`, 프로덕션 기본값은 `docker-compose.prod.yml` 기준입니다.

| 서비스 | `WORKER_QUEUES` / 역할 | 동시성 (로컬/운영) | 로컬 한도 | 프로덕션 한도 |
| --- | --- | --- | --- | --- |
| `worker` | 전체 큐 (기본) | `3` / `4` | CPU `2.5`, `10G` | CPU `2.1`, `14g` |
| `worker-light` | `light` (`split`) | `6` / `6` | CPU `2.0`, `4G` | CPU `2.0`, `4g` |
| `worker-cpu` | `cpu` (`split`) | `3` / `3` | CPU `2.5`, `10G` | CPU `2.5`, `12g` |
| `worker-memory` | `memory` (`split`) | `1` / `1` | CPU `2.0`, `14G` | CPU `2.0`, `14g` |
| `worker-gpu` | `gpu` (`/dev/dri`) | `3` / `3` | CPU `4.0`, `12G` | CPU `4.0`, `12g` |
| `web` | `queue-only` (운영) | 해당 없음 | `npm run dev` | CPU `1.2`, `5632m` |
| `redis` | 영구 상태 (`redis`) | 해당 없음 | CPU `0.5`, `512M` | CPU `0.2`, `512m` |
| `redis-queue` | 휘발성 (`redis-queue`) | 해당 없음 | 선택 사항 | CPU `0.2`, `768m` |

프로덕션에서 `worker`는 `WORKER_MAX_RSS_MB=4096`, `worker-memory`는 `12288` 기준으로 재시작합니다. `web`은 `127.0.0.1:8090`에 바인딩하며, `redis`는 AOF와 `maxmemory 256mb`, `redis-queue`는 AOF 없이 `maxmemory 512mb`로 동작합니다.

### 작업 라우팅 규칙

FileFairy는 입력·출력 포맷, 옵션, 파일 크기에 따라 작업을 리소스 등급별 큐로 보냅니다(`src/lib/queue/resource-class.ts`).

- `light`: 일반 텍스트, 마크업, 데이터, 자막, 글꼴, 작은 웹 이미지, `10 MB` 이하 `svg`/`svgz`를 처리합니다. 단순 I/O 가져오기·내보내기 노드도 이 큐로 보냅니다.
- `cpu`: 동영상, 오디오, Office·PDF·HWP, 전자책, 압축 파일, `psd`/`psb`/`xcf`/`ai`/`eps`/`exr`, 래스터-SVG 벡터화, `10 MB` 초과 파일을 처리합니다. 소프트웨어 동영상 트랜스코딩은 항상 이 큐로 보내므로 GPU가 없는 분리 호스트에서도 작업이 멈추지 않습니다.
- `memory`: OCR, 고해상도 렌더링·마스킹(`300 DPI` 이상), 웹페이지 캡처, CAD·3D, 카메라 RAW 센서 파일, `50 MB` 초과 파일을 처리합니다. `worker-memory`는 `WORKER_MAX_RSS_MB=12288`로 한도 근처에서 워커를 안전하게 재시작합니다.
- `gpu`: `hwaccel`(또는 `gpuAcceleration`·`useWebGpu`) 옵션을 명시한 VA-API 작업만 처리합니다.

### 공통 워커 컨테이너 보안 강화

로컬과 프로덕션의 모든 워커 컨테이너는 아래 런타임 격리 설정을 공통으로 적용합니다.

- `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`
- 작업별 샌드박스에 필요한 네임스페이스 시스템 콜만 허용하고 `ptrace`와 `io_uring_*`를 차단하는 `docker/seccomp-worker.json`
- `pids_limit: 256`과 스레드 힙 확장을 억제하는 `MALLOC_ARENA_MAX=2`
- `noexec,nosuid,nodev` 스크래치 마운트: `/tmp`(로컬 `8 GB` tmpfs, 프로덕션은 용량 제한 호스트 바인드 마운트)와 `/home/easyconvert`(`512 MB` tmpfs)

## 사내망과 오프라인(Air-gap) 구성

기본 상태에서 모든 네이티브 변환 도구는 루프백 전용 네트워크 네임스페이스(`pid-init --userns-net`)와 Linux Landlock ABI v4+ TCP 차단 안에서 실행합니다. HTML-PDF 변환 시 공개 HTTP/HTTPS 이미지를 가져오는 단기 자식 프로세스(`html-image-fetch-child`)만 80·443 포트로 외부에 연결합니다. 이 프로세스는 환경 변수를 비운 상태로 시작하며, 최초 DNS 조회와 모든 리다이렉트 단계에서 사설·루프백·링크-로컬·비글로벌 IPv6 주소를 거부합니다.

외부 통신을 완전히 차단한 오프라인(Zero-egress) 환경에서는 아래 항목을 적용하세요.

1. 워커에 `HTML_IMAGE_FETCH=off`를 설정하세요. 외부 이미지는 경고를 남기고 생략하며, `requireResources` 요청은 HTTP `400`으로 거부합니다.
2. 웹과 워커 모두에 `CAPTURE_WEBSITE_ENABLED=false`를 설정하세요. 웹페이지 캡처 요청은 HTTP `422`로 차단합니다.
3. `STRICT_SANDBOX=true`를 유지하세요. 호스트가 비권한 사용자 네임스페이스를 막아 둔 경우 비격리 실행으로 넘어가지 않고 HTTP `503`으로 실패 차단합니다.
4. Kubernetes `NetworkPolicy`에서 워커의 아웃바운드(Egress)를 Redis(TCP `6379`)와 사내 오브젝트 스토리지 엔드포인트로만 제한하세요.

전체 Kubernetes `Pod`·`NetworkPolicy` 매니페스트와 결정 D12(`seccomp-worker.json`) 상세 내용은 [docker/AIRGAP.md](https://github.com/AquilaXk/filefairy/blob/main/docker/AIRGAP.md)를 참고하세요.

## 설정

웹 서버와 워커는 시작할 때 환경 변수 전체를 검증하며, 형식이 잘못된 값이 하나라도 있으면 실행을 중단합니다. 전체 변수 목록은 [docs/configuration.md](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.md)에 있고, 기본 템플릿은 [docs/configuration.example.env](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.example.env)입니다.

### 시크릿과 키 교체

- `KEY_HASH_PEPPER`: API 키 해시를 일반 SHA-256 대신 HMAC-SHA256으로 저장하는 서버 측 비밀 값입니다. 32바이트 이상의 무작위 값을 사용하세요. 무중단으로 교체하려면 새 값을 넣고 이전 값을 `KEY_HASH_PEPPER_PREVIOUS`에 둡니다. 이전 값과 일치하는 키는 첫 인증 시 새 값으로 다시 해시합니다. `KEY_HASH_PEPPER_PREVIOUS` 없이 교체하면 기존 키가 모두 만료됩니다.
- `JOB_SECRET_KEK`: 큐에 저장되는 작업 데이터의 서명 URL과 요청 헤더를 작업 ID에 결합해 AES-256-GCM으로 봉인하는 전용 키입니다. 프로덕션에서는 웹 앱과 모든 워커에 필수입니다. `openssl rand -hex 32` 등으로 새 값을 만들고 JWT·보관소·암호화 시크릿과 재사용하지 마세요. 값이 없으면 `docker-compose.prod.yml`이 워커를 시작하지 않습니다.
- `JOB_SECRET_KEK_PREVIOUS`: 키 교체 중 이전 키로 봉인된 대기 작업을 완료할 때 쓰는 선택 키입니다. 기존 작업이 모두 끝나면 제거하세요.

### Redis 분리와 로깅

- `REDIS_STATE_URL`: 영구 제어 평면 상태(계정, 패스키, API 키, 자격 증명 보관소, 웹훅, 프리셋, 서명 URL, 감시 소스, 보존 원장, `PRICING_ENABLED=true` 시 결제 상태 포함) 전용 Redis URL(`redis://` 또는 `rediss://`)입니다. 비워 두면 `REDIS_URL`을 사용합니다.
- `REDIS_QUEUE_URL`: 휘발성 작업 큐, DAG 스케줄러, 멱등성 잠금, tus 업로드 스테이징 전용 Redis URL(`redis://` 또는 `rediss://`)입니다. 비워 두면 `REDIS_URL`을 사용합니다.
- `LOG_LEVEL`: 구조화 JSON 서버 로거의 최소 출력 수준입니다(`debug`, `info`, `warn`, `error`, `silent`, 기본값 `info`). `debug`와 `info`는 stdout으로, `warn`과 `error`는 stderr로 출력합니다.

### 샌드박스, 한도, 프록시 신뢰

- `PRICING_ENABLED`: 불리언 설정입니다(기본값 `false`). `false`일 때 유료 요금제를 중단하고 `/pricing`은 `404`, 결제 라우트는 `503`을 돌려주며 버스트·파일 크기·동시성·공정성 안전 한도를 유지한 채 일일 크레딧 제한 없이 변환을 제공합니다.
- `STRICT_SANDBOX`: `true`로 설정하면 사용자·PID·네트워크 네임스페이스와 `pid-init` Landlock 파일·`/proc` 격리 없이 네이티브 CLI 도구를 실행하지 않습니다. 호스트가 격리를 적용할 수 없으면 HTTP `503`으로 실패 차단합니다.
- `PID_INIT_PATH`: 각 네이티브 도구를 별도 PID 네임스페이스와 Linux Landlock 규칙 안에서 실행하는 `pid-init`(`native/pid-init`) 실행 파일 경로입니다. 비워 두면 표준 경로에서 탐색합니다.
- `CAPTURE_WEBSITE_ENABLED`: `capture.website` 기능 활성화 여부입니다(기본값 `true`). 웹페이지 캡처를 끄려면 웹 앱과 워커 모두에 `false`를 설정하세요(요청 시 `422 capture_unavailable`).
- `DEPLOYMENT_REGION`: 배포 리전 식별자입니다(예: `us-east-1`, `eu-frankfurt-1`). `X-FileFairy-Region` 헤더와 `/api/health`에 노출하며, 호출자가 다른 리전을 지정하면 실패 차단으로 거부합니다.
- `EASYCONVERT_MAX_INPUT_PIXELS`: 정지 이미지(또는 문서 안 이미지)가 선언할 수 있는 최대 픽셀 수입니다. 초과 이미지는 디코딩 전에 헤더만 읽고 HTTP `413`으로 거부합니다. 기본값은 `100000000`(100메가픽셀, 십진 정수)이며 `268402689`(`16383 x 16383`)보다 큰 값은 이 상한으로 낮춥니다. 형식이 잘못된 값은 시작 시 스키마 검증에서 `ConfigurationError`로 실행을 거부합니다.
- `TRUSTED_PROXIES` 또는 `TRUSTED_CDN`: 프로덕션에서는 둘 중 하나 이상을 반드시 설정해야 하며, 둘 다 비어 있으면 엣지 미들웨어가 API 요청에 `503`을 돌려줍니다. `TRUSTED_PROXIES`에는 리버스 프록시 CIDR 목록(직접 노출 시 `none`)을 넣고, 검증된 Cloudflare 엣지의 `CF-Connecting-IP`를 신뢰하려면 `TRUSTED_CDN=cloudflare`를 설정하세요.
- `TRUSTED_PROXY_HEADER`: 프록시가 유지하는 단일 전달 헤더입니다(`x-forwarded-for` 기본값 또는 `forwarded`).
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`: Google OAuth·WebAuthn 패스키와 함께 GitHub OAuth 로그인을 활성화하는 선택 설정입니다.

프록시 설정 예시는 [docs/client-ip-trust.md](https://github.com/AquilaXk/filefairy/blob/main/docs/client-ip-trust.md)를 참고하세요.

## 저장소의 관련 문서

- [오프라인(Air-gap) 보안 강화](https://github.com/AquilaXk/filefairy/blob/main/docker/AIRGAP.md)
- [OCI 배포](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)
- [운영](https://github.com/AquilaXk/filefairy/blob/main/docs/operations/README.md)
- [SLO](https://github.com/AquilaXk/filefairy/blob/main/docs/slo.md)
- [정책 결정](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)
