---
title: 직접 운영하기
description: Docker Compose로 FileFairy를 로컬에서 실행하고, 프로덕션 스택과 프로덕션에서 특히 중요한 설정을 확인합니다.
---

필요한 것은 Node.js 24 이상, npm 10 이상, 워커를 띄울 Docker(Compose 포함)입니다.

## 빠른 시작

```bash
git clone https://github.com/AquilaXk/filefairy.git
cd filefairy
npm install
docker compose up -d   # Redis와 워커 1개, 로컬 스토리지, 클라우드 설정과 시크릿 불필요
npm run dev            # 웹 앱: http://localhost:3000
```

`docker compose up`은 Redis와 모든 큐를 처리하는 워커를 띄웁니다. 리소스 등급별 워커를 따로 쓰려면 `docker compose --profile split up -d --scale worker=0`을 실행합니다. 프로덕션 빌드는 `npm run build`와 `npm start`로 만듭니다.

프로덕션 스택(웹, 워커, Redis, 리소스 한도)은 `docker-compose.prod.yml`입니다. 자세한 내용은 [docs/deploy-oci.md](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)를 참고하십시오.

## 설정

서버와 워커는 시작할 때 환경 변수 전체를 검증하며, 형식이 잘못된 값이 있으면 실행하지 않습니다. 변수 전체는 [docs/configuration.md](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.md)에 있고, 시작용 파일은 [docs/configuration.example.env](https://github.com/AquilaXk/filefairy/blob/main/docs/configuration.example.env)입니다.

### 프로덕션에서 특히 중요한 설정

- `KEY_HASH_PEPPER`: API 키 해시를 일반 SHA-256 대신 HMAC-SHA256으로 저장하는 서버 측 비밀 값입니다. 32바이트 이상의 무작위 값을 쓰십시오. 무중단으로 교체하려면 새 값을 설정하고 이전 값을 `KEY_HASH_PEPPER_PREVIOUS`에 넣습니다. 이전 값에만 맞는 키는 첫 인증 때 검증한 뒤 새 값으로 다시 해시합니다. `KEY_HASH_PEPPER_PREVIOUS` 없이 교체하면 기존 키가 무효가 됩니다.
- `JOB_SECRET_KEK`: 큐에 저장되는 작업 데이터의 서명 URL과 요청 헤더를 봉인하는 전용 비밀 값입니다(AES-256-GCM, 작업 ID에 결합). 프로덕션에서는 웹 앱과 모든 워커에 필요합니다. `openssl rand -hex 32` 같은 값을 쓰고, JWT·보관소·암호화 비밀 값은 재사용하지 마십시오. 이 값이 없으면 `docker-compose.prod.yml`은 워커를 시작하지 않습니다. 프로덕션이 아니면 개발용 키를 씁니다.
- `JOB_SECRET_KEK_PREVIOUS`: 선택 사항입니다. 교체할 때 이전 `JOB_SECRET_KEK` 값을 넣으면 교체 전에 큐에 들어간 작업을 계속 열 수 있습니다. 그 작업이 끝나면 지웁니다. 설정하지 않은 키로 봉인된 작업은 알 수 없는 키 오류로 실패합니다.
- `EASYCONVERT_MAX_INPUT_PIXELS`: 정지 이미지(또는 문서 안의 이미지)가 선언할 수 있는 최대 픽셀 수입니다. 이보다 큰 이미지는 픽셀을 디코딩하기 전에 컨테이너 헤더만 읽고 HTTP 413으로 거부합니다. 기본값은 100000000(100메가픽셀)이며 십진수만 허용합니다. 268402689(16383 x 16383)보다 크게 지정하면 이 값으로 낮춥니다. 잘못된 값은 로그에 한 번 남기고 무시합니다. 프로세스 안에서 픽셀 단위로 처리하는 경로(Oklab·Riemersma 팔레트 양자화, 카메라 RAW 센서, Ultra HDR)에는 더 엄격한 내장 한도가 있습니다.
- `TRUSTED_PROXIES`: 클라이언트 IP 신뢰 모드입니다. `NODE_ENV=production`에서는 반드시 설정해야 합니다. 서버 앞 프록시 홉의 CIDR 목록을 넣으며, 서버가 직접 노출되면 `none`을 넣습니다(이때는 모든 클라이언트가 속도 제한 버킷 하나를 공유합니다). 설정하지 않으면 엣지가 API 요청에 503을 돌려줍니다.
- `TRUSTED_CDN`: 검증된 Cloudflare 엣지 홉의 `CF-Connecting-IP`를 신뢰하려면 `cloudflare`로 설정합니다.
- `TRUSTED_PROXY_HEADER`: 프록시가 관리하는 전달 헤더 하나입니다. `x-forwarded-for`(기본값) 또는 `forwarded`입니다.

[docs/client-ip-trust.md](https://github.com/AquilaXk/filefairy/blob/main/docs/client-ip-trust.md)도 함께 참고하십시오.

## 저장소의 관련 문서

- [OCI 배포](https://github.com/AquilaXk/filefairy/blob/main/docs/deploy-oci.md)
- [운영](https://github.com/AquilaXk/filefairy/blob/main/docs/operations/README.md)
- [SLO](https://github.com/AquilaXk/filefairy/blob/main/docs/slo.md)
- [정책 결정](https://github.com/AquilaXk/filefairy/blob/main/docs/policy-decisions.md)
