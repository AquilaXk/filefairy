"""Hand-written convenience layer over the generated client in ``filefairy._generated``: upload, poll a job, download the
result. ``FileFairyClient.generated`` is the authenticated generated client, for every other operation."""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import math
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from datetime import timezone
from email.utils import parsedate_to_datetime
from io import BytesIO
from typing import Any, BinaryIO
from urllib.parse import quote, urlencode

import httpx2

from ._generated.api.default import (
    cancel_job_v1,
    convert_file_v1,
    create_job_v1,
    get_job_status_v1,
    list_jobs_v1,
    retry_job_v1,
    rotate_webhook_secret_v1,
)
from ._generated.client import AuthenticatedClient
from ._generated.models.cancel_job_v1_response_200 import CancelJobV1Response200
from ._generated.models.conversion_response import ConversionResponse
from ._generated.models.convert_file_v1_body import ConvertFileV1Body
from ._generated.models.convert_file_v1_response_202 import ConvertFileV1Response202
from ._generated.models.create_job_v1_files_body import CreateJobV1FilesBody
from ._generated.models.create_job_v1_response_202 import CreateJobV1Response202
from ._generated.models.job_details import JobDetails
from ._generated.models.list_jobs_v1_response_200 import ListJobsV1Response200
from ._generated.models.problem_details import ProblemDetails
from ._generated.models.retry_job_v1_response_202 import RetryJobV1Response202
from ._generated.models.webhook_secret_rotate_request import WebhookSecretRotateRequest
from ._generated.models.webhook_secret_rotate_response import WebhookSecretRotateResponse
from ._generated.types import UNSET, File, Response

DEFAULT_BASE_URL = "https://convert.aquilaxk.site"
DEFAULT_TIMEOUT_SECONDS = 30.0
TERMINAL_JOB_STATUSES = frozenset({"completed", "failed", "cancelled"})
HTTP_ERROR_FLOOR = 400
_MAX_MULTIPART_PARTS = 10_000
_PRESIGN_EXPIRY_LEEWAY_MS = 10_000
_EXPIRY_SECONDS_THRESHOLD = 1_000_000_000_000
_RETRYABLE_STATUS_CODES = frozenset({409, 429, 502, 503, 504})
_RETRYABLE_NO_CONFLICT_STATUS_CODES = frozenset({429, 502, 503, 504})
_DEFAULT_RETRY_BASE_DELAY_SECONDS = 0.25
_MAX_RETRY_DELAY_SECONDS = 30.0


def parse_retry_after_seconds(header_value: str | None) -> float | None:
    """Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into a bounded delay in seconds."""
    if not header_value:
        return None
    trimmed = header_value.strip()
    if not trimmed:
        return None
    if trimmed.isascii() and trimmed.isdigit():
        return min(_MAX_RETRY_DELAY_SECONDS, max(0.0, float(int(trimmed))))
    try:
        dt = parsedate_to_datetime(trimmed)
    except (TypeError, ValueError, OverflowError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return min(_MAX_RETRY_DELAY_SECONDS, max(0.0, dt.timestamp() - time.time()))


def compute_retry_delay_seconds(
    header_value: str | None,
    attempt: int = 0,
    base_delay: float = _DEFAULT_RETRY_BASE_DELAY_SECONDS,
) -> float:
    """Returns the delay before the next retry: Retry-After when valid, else capped exponential backoff."""
    parsed = parse_retry_after_seconds(header_value)
    if parsed is not None:
        return parsed
    return min(_MAX_RETRY_DELAY_SECONDS, max(0.0, float(base_delay)) * (2 ** max(0, int(attempt))))


def _parse_retry_after_seconds(header_value: str | None, attempt: int, base_delay: float) -> float:
    return compute_retry_delay_seconds(header_value, attempt, base_delay)


def _validate_tus_chunk_size(chunk_size: Any) -> int:
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size <= 0:
        raise ValueError(f"Invalid TUS chunkSize: {chunk_size!r}")
    return chunk_size


def _validate_dlq_pagination(limit: Any, offset: Any) -> None:
    if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit < 1):
        raise ValueError(f"Invalid DLQ limit: {limit!r}")
    if offset is not None and (isinstance(offset, bool) or not isinstance(offset, int) or offset < 0):
        raise ValueError(f"Invalid DLQ offset: {offset!r}")


def _is_replayed_headers(headers: Any) -> bool:
    if headers is None:
        return False
    val = headers.get("idempotent-replayed") or headers.get("Idempotent-Replayed")
    return isinstance(val, str) and val.strip().lower() == "true"


def _validate_multipart_part_size(part_size: Any, label: str = "partSize") -> int:
    if isinstance(part_size, bool) or not isinstance(part_size, int) or part_size <= 0:
        raise ValueError(f"Invalid multipart {label}: {part_size!r}")
    return part_size


def _normalize_presign_expiry_ms(expires_at: Any) -> float | None:
    if isinstance(expires_at, bool) or not isinstance(expires_at, (int, float)):
        return None
    if not math.isfinite(expires_at):
        return None
    if expires_at <= 0:
        return 0.0
    return float(expires_at * 1000 if expires_at < _EXPIRY_SECONDS_THRESHOLD else expires_at)


def _is_presign_expired(expires_at_ms: float | None) -> bool:
    if expires_at_ms is None:
        return False
    return (time.time() * 1000.0) >= (expires_at_ms - _PRESIGN_EXPIRY_LEEWAY_MS)


def _resolve_declared_total_parts(declared_total_parts: Any, part_list_len: int) -> int | None:
    if part_list_len > _MAX_MULTIPART_PARTS:
        raise ValueError(
            f"Multipart upload initialization returned {part_list_len} parts, exceeding cap {_MAX_MULTIPART_PARTS}"
        )
    if declared_total_parts is None:
        return None
    if (
        isinstance(declared_total_parts, bool)
        or not isinstance(declared_total_parts, int)
        or declared_total_parts < 1
        or declared_total_parts > _MAX_MULTIPART_PARTS
    ):
        raise ValueError(f"Invalid multipart totalParts: {declared_total_parts!r}")
    return declared_total_parts


def _collect_pregenerated_parts(
    raw_parts: list[Any],
    declared_total_parts: int | None,
) -> dict[int, tuple[str | None, float | None]]:
    pregenerated_urls: dict[int, tuple[str | None, float | None]] = {}
    for part_info in raw_parts:
        if not isinstance(part_info, Mapping):
            raise ValueError(f"Invalid multipart part entry: {part_info!r}")
        p_num = part_info.get("partNumber")
        if (
            isinstance(p_num, bool)
            or not isinstance(p_num, int)
            or p_num < 1
            or p_num > _MAX_MULTIPART_PARTS
        ):
            raise ValueError(f"Invalid multipart partNumber: {p_num!r}")
        if declared_total_parts is not None and p_num > declared_total_parts:
            raise ValueError(
                f"Multipart partNumber {p_num} exceeds totalParts {declared_total_parts}"
            )
        if p_num in pregenerated_urls:
            raise ValueError(f"Duplicate multipart partNumber: {p_num}")
        raw_url = part_info.get("uploadUrl")
        if raw_url is None:
            raw_url = part_info.get("url")
        if raw_url is not None and not isinstance(raw_url, str):
            raise ValueError(f"Invalid upload URL for multipart part {p_num}: {raw_url!r}")
        pregenerated_urls[p_num] = (
            raw_url,
            _normalize_presign_expiry_ms(part_info.get("expiresAt")),
        )
    if declared_total_parts is None:
        for expected_part in range(1, len(raw_parts) + 1):
            if expected_part not in pregenerated_urls:
                raise ValueError(
                    f"Multipart parts list is missing contiguous partNumber {expected_part}"
                )
    return pregenerated_urls


class FileFairyApiError(Exception):
    """The API answered with an error status; ``problem`` is its problem document when it sent one."""

    def __init__(self, status_code: int, problem: ProblemDetails | None):
        detail = (problem.detail if problem is not None and problem.detail is not UNSET else None) or "request failed"
        super().__init__(f"FileFairy API error ({status_code}): {detail}")
        self.status_code = status_code
        self.problem = problem


def _as_file(file: bytes | BinaryIO, filename: str) -> File:
    return File(payload=BytesIO(file) if isinstance(file, bytes) else file, file_name=filename)


def _problem(response: Response[Any]) -> ProblemDetails | None:
    try:
        return ProblemDetails.from_dict(json.loads(response.content))
    except (ValueError, AttributeError, KeyError, TypeError):
        return None


def _checked(response: Response[Any]) -> Any:
    if response.status_code >= HTTP_ERROR_FLOOR or response.parsed is None:
        raise FileFairyApiError(int(response.status_code), _problem(response))
    return response.parsed


def _origin(url: httpx2.URL) -> tuple[str, str, int | None]:
    return (url.scheme, url.host, url.port)


def _extract_tus_storage_key(headers: Mapping[str, str]) -> str | None:
    # Prefer X-Storage-Key; fall back to deprecated EasyConvert-Storage-Key (scheduled for removal in API v2).
    return headers.get("X-Storage-Key") or headers.get("EasyConvert-Storage-Key") or headers.get("Storage-Key")


def _stream_bounds(file: bytes | bytearray | memoryview | BinaryIO) -> tuple[int, int]:
    """Returns `(start_offset, total_size)` without reading the entire stream into memory."""
    if isinstance(file, (bytes, bytearray, memoryview)):
        return (0, len(file))
    if not hasattr(file, "seek") or not hasattr(file, "tell"):
        raise ValueError("Binary stream must be seekable to determine byte length without full buffering.")
    start_pos = file.tell()
    file.seek(0, 2)
    end_pos = file.tell()
    file.seek(start_pos, 0)
    return (start_pos, max(0, end_pos - start_pos))


def _read_exact_slice(
    file: bytes | bytearray | memoryview | BinaryIO,
    start_pos: int,
    offset: int,
    size: int,
) -> bytes:
    """Reads `[offset, offset + size)` bytes cleanly in chunks from bytes or BinaryIO."""
    if size <= 0:
        return b""
    if isinstance(file, (bytes, bytearray, memoryview)):
        return bytes(memoryview(file)[offset : offset + size])
    file.seek(start_pos + offset, 0)
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        piece = file.read(remaining)
        if not piece:
            break
        chunks.append(piece)
        remaining -= len(piece)
    return b"".join(chunks)


class FileFairyClient:
    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        *,
        max_retries: int = 0,
        auto_idempotency_key: bool | None = None,
        retry_base_delay: float = _DEFAULT_RETRY_BASE_DELAY_SECONDS,
    ):
        if not api_key or not api_key.strip():
            raise ValueError("FileFairyClient needs an API key")
        self.generated = AuthenticatedClient(
            base_url=base_url.rstrip("/"),
            token=api_key.strip(),
            timeout=httpx2.Timeout(timeout),
        )
        self.max_retries = max(0, int(max_retries))
        self.auto_idempotency_key = (
            bool(auto_idempotency_key) if auto_idempotency_key is not None else self.max_retries > 0
        )
        self.retry_base_delay = max(0.0, float(retry_base_delay))
        self.last_idempotent_replayed: bool = False

    def _resolve_idempotency_key(self, explicit: str | None) -> str | None:
        if explicit and explicit.strip():
            return explicit.strip()
        return str(uuid.uuid4()) if self.auto_idempotency_key else None

    def _run_detailed_with_retry(
        self,
        call_fn: Callable[[], Response[Any]],
        *,
        retryable: bool,
        retry_statuses: frozenset[int] = _RETRYABLE_STATUS_CODES,
    ) -> Response[Any]:
        retries = self.max_retries if retryable else 0
        for attempt in range(retries + 1):
            try:
                response = call_fn()
                self.last_idempotent_replayed = _is_replayed_headers(getattr(response, "headers", None))
                status = int(response.status_code)
                if status < HTTP_ERROR_FLOOR or status not in retry_statuses or attempt >= retries:
                    return response
                headers = getattr(response, "headers", None)
                retry_after = headers.get("retry-after") if headers is not None else None
                delay = _parse_retry_after_seconds(retry_after, attempt, self.retry_base_delay)
                if delay > 0:
                    time.sleep(delay)
            except (httpx2.TransportError, OSError):
                if attempt >= retries:
                    raise
                delay = _parse_retry_after_seconds(None, attempt, self.retry_base_delay)
                if delay > 0:
                    time.sleep(delay)
        raise RuntimeError("Unreachable retry loop exit")

    def _request_with_retry(
        self,
        call_fn: Callable[[], httpx2.Response],
        *,
        retryable: bool,
        retry_statuses: frozenset[int] = _RETRYABLE_STATUS_CODES,
    ) -> httpx2.Response:
        retries = self.max_retries if retryable else 0
        for attempt in range(retries + 1):
            try:
                res = call_fn()
                self.last_idempotent_replayed = _is_replayed_headers(getattr(res, "headers", None))
                if res.status_code < HTTP_ERROR_FLOOR or res.status_code not in retry_statuses or attempt >= retries:
                    return res
                delay = _parse_retry_after_seconds(res.headers.get("retry-after"), attempt, self.retry_base_delay)
                if delay > 0:
                    time.sleep(delay)
            except (httpx2.TransportError, OSError):
                if attempt >= retries:
                    raise
                delay = _parse_retry_after_seconds(None, attempt, self.retry_base_delay)
                if delay > 0:
                    time.sleep(delay)
        raise RuntimeError("Unreachable retry loop exit")

    def convert(
        self,
        file: bytes | BinaryIO,
        target_format: str | None = None,
        filename: str = "input.bin",
        source_format: str | None = None,
        options: Mapping[str, Any] | None = None,
        respond_async: bool = False,
        webhook_url: str | None = None,
        webhook_secret: str | None = None,
        idempotency_key: str | None = None,
        preset_id: str | None = None,
    ) -> ConversionResponse | ConvertFileV1Response202:
        """Converts a file. The answer is the result, or the queued job when the file is over the synchronous limit or
        ``respond_async`` is set."""
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        raw_payload: bytes | BinaryIO = file
        if self.max_retries > 0 and resolved_key and not isinstance(file, (bytes, bytearray, memoryview)):
            raw_payload = file.read()

        def _invoke() -> Response[Any]:
            body = ConvertFileV1Body(
                file=_as_file(raw_payload, filename),
                target_format=target_format or UNSET,
                preset_id=preset_id or UNSET,
                source_format=source_format or UNSET,
                options=json.dumps(options) if options else UNSET,
                webhook_url=webhook_url or UNSET,
                webhook_secret=webhook_secret or UNSET,
            )
            return convert_file_v1.sync_detailed(
                client=self.generated,
                body=body,
                prefer="respond-async" if respond_async else UNSET,
                idempotency_key=resolved_key or UNSET,
            )

        response = self._run_detailed_with_retry(_invoke, retryable=bool(resolved_key))
        return _checked(response)

    def create_job(
        self,
        file: bytes | BinaryIO | None = None,
        target_format: str = "",
        filename: str = "input.bin",
        source_format: str | None = None,
        options: Mapping[str, Any] | None = None,
        webhook_url: str | None = None,
        webhook_secret: str | None = None,
        source_url: str | None = None,
        idempotency_key: str | None = None,
        preset_id: str | None = None,
    ) -> CreateJobV1Response202:
        """Queues a conversion job for a file; follow it with ``wait_for_job``."""
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        if file is None and source_url is not None:
            client = self.generated.get_httpx_client()
            payload: dict[str, Any] = {"sourceUrl": source_url, "targetFormat": target_format}
            if preset_id:
                payload["presetId"] = preset_id
            if source_format:
                payload["sourceFormat"] = source_format
            if options:
                payload["options"] = dict(options)
            if webhook_url:
                payload["webhookUrl"] = webhook_url
            if webhook_secret:
                payload["webhookSecret"] = webhook_secret
            headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
            res = self._request_with_retry(
                lambda: client.post("/api/v1/jobs", json=payload, headers=headers),
                retryable=bool(resolved_key),
            )
            if res.status_code >= HTTP_ERROR_FLOOR:
                raise FileFairyApiError(res.status_code, _problem(res))
            return CreateJobV1Response202.from_dict(res.json())
        if file is None:
            raise ValueError("create_job requires either file or source_url")
        raw_payload: bytes | BinaryIO = file
        if self.max_retries > 0 and resolved_key and not isinstance(file, (bytes, bytearray, memoryview)):
            raw_payload = file.read()

        def _invoke() -> Response[Any]:
            body = CreateJobV1FilesBody(
                file=_as_file(raw_payload, filename),
                target_format=target_format or UNSET,
                preset_id=preset_id or UNSET,
                source_format=source_format or UNSET,
                options=json.dumps(options) if options else UNSET,
                webhook_url=webhook_url or UNSET,
                webhook_secret=webhook_secret or UNSET,
            )
            return create_job_v1.sync_detailed(
                client=self.generated,
                body=body,
                idempotency_key=resolved_key or UNSET,
            )

        return _checked(self._run_detailed_with_retry(_invoke, retryable=bool(resolved_key)))

    def get_job(self, job_id: str) -> JobDetails:
        return _checked(
            self._run_detailed_with_retry(
                lambda: get_job_status_v1.sync_detailed(job_id, client=self.generated),
                retryable=True,
            )
        )

    def list_jobs(
        self,
        *,
        status: str | None = None,
        limit: int | None = None,
        tag: str | None = None,
        cursor: str | None = None,
    ) -> ListJobsV1Response200:
        """Lists asynchronous conversion jobs and graphs of the authenticated user."""
        return _checked(
            self._run_detailed_with_retry(
                lambda: list_jobs_v1.sync_detailed(
                    client=self.generated,
                    status=status if status is not None else UNSET,
                    tag=tag if tag is not None else UNSET,
                    cursor=cursor if cursor is not None else UNSET,
                    limit=limit if limit is not None else UNSET,
                ),
                retryable=True,
            )
        )

    def cancel_job(self, job_id: str) -> CancelJobV1Response200:
        """Cancels a waiting, delayed, or active conversion job and rolls back reserved quota units."""
        return _checked(
            self._run_detailed_with_retry(
                lambda: cancel_job_v1.sync_detailed(job_id, client=self.generated),
                retryable=True,
                retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
            )
        )

    def retry_job(self, job_id: str) -> RetryJobV1Response202:
        """Queues a failed conversion job again with its stored input and returns the new job id and status URL."""
        return _checked(
            self._run_detailed_with_retry(
                lambda: retry_job_v1.sync_detailed(job_id, client=self.generated),
                retryable=False,
            )
        )

    def rotate_webhook_secret(
        self,
        *,
        endpoint_id: str | None = None,
        api_key_id: str | None = None,
        grace_seconds: int | None = None,
        idempotency_key: str | None = None,
    ) -> WebhookSecretRotateResponse:
        """Rotates the webhook signing secret for an endpoint or API key with dual-signature grace period support."""
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        if resolved_key:
            client = self.generated.get_httpx_client()
            payload: dict[str, Any] = {}
            if endpoint_id is not None:
                payload["endpointId"] = endpoint_id
            if api_key_id is not None:
                payload["apiKeyId"] = api_key_id
            if grace_seconds is not None:
                payload["graceSeconds"] = grace_seconds
            res = self._request_with_retry(
                lambda: client.post(
                    "/api/v1/webhooks/secrets/rotate",
                    json=payload,
                    headers={"Idempotency-Key": resolved_key},
                ),
                retryable=True,
            )
            if res.status_code >= HTTP_ERROR_FLOOR:
                raise FileFairyApiError(res.status_code, _problem(res))
            return WebhookSecretRotateResponse.from_dict(res.json())
        body = WebhookSecretRotateRequest(
            endpoint_id=endpoint_id if endpoint_id is not None else UNSET,
            api_key_id=api_key_id if api_key_id is not None else UNSET,
            grace_seconds=grace_seconds if grace_seconds is not None else UNSET,
        )
        return _checked(rotate_webhook_secret_v1.sync_detailed(client=self.generated, body=body))

    def wait_for_job_server(
        self,
        job_id: str,
        *,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        """Waits server-side via ``GET /api/v1/jobs/{id}/wait``; returns terminal state (200) or ``timedOut: True`` (202)."""
        client = self.generated.get_httpx_client()
        params: dict[str, Any] = {}
        if timeout_seconds is not None:
            params["timeout"] = timeout_seconds
        req_timeout = max(DEFAULT_TIMEOUT_SECONDS, float(timeout_seconds or 30.0) + 10.0)
        res = self._request_with_retry(
            lambda: client.get(
                f"/api/v1/jobs/{quote(job_id, safe='')}/wait",
                params=params,
                timeout=httpx2.Timeout(req_timeout),
            ),
            retryable=True,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def wait_for_job(self, job_id: str, interval: float = 1.0, timeout: float = 300.0) -> JobDetails:
        """Polls until the job completed, failed or was cancelled and returns its last state; check ``status``."""
        deadline = time.monotonic() + timeout
        while True:
            job = self.get_job(job_id)
            if job.status is not UNSET and job.status.value in TERMINAL_JOB_STATUSES:
                return job
            if time.monotonic() + interval > deadline:
                raise TimeoutError(f"Job {job_id} did not finish within {timeout} s")
            time.sleep(interval)

    def download(self, download_url: str) -> bytes:
        """Downloads the bytes of a finished conversion from the ``download_url`` of its result. The API key goes only to
        the origin of the base URL: a link to another origin is fetched without it."""
        client = self.generated.get_httpx_client()
        url = client.base_url.join(download_url)
        same_origin = _origin(url) == _origin(client.base_url)
        response = self._request_with_retry(
            lambda: client.get(url) if same_origin else httpx2.get(url, timeout=client.timeout),
            retryable=True,
        )
        if response.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(response.status_code, None)
        return response.content

    def download_stream(self, download_url: str, chunk_size: int = 65536) -> Iterator[bytes]:
        """Streams the bytes of a finished conversion from ``download_url`` in bounded chunks."""
        client = self.generated.get_httpx_client()
        url = client.base_url.join(download_url)
        same_origin = _origin(url) == _origin(client.base_url)
        for attempt in range(self.max_retries + 1):
            stream_ctx = (
                client.stream("GET", url)
                if same_origin
                else httpx2.stream("GET", url, timeout=client.timeout)
            )
            yielded_any = False
            try:
                with stream_ctx as response:
                    if response.status_code >= HTTP_ERROR_FLOOR:
                        if response.status_code in _RETRYABLE_NO_CONFLICT_STATUS_CODES and attempt < self.max_retries:
                            delay = _parse_retry_after_seconds(
                                response.headers.get("retry-after"), attempt, self.retry_base_delay
                            )
                            if delay > 0:
                                time.sleep(delay)
                            continue
                        raise FileFairyApiError(response.status_code, None)
                    for chunk in response.iter_bytes(chunk_size=chunk_size):
                        yielded_any = True
                        yield chunk
                    return
            except (httpx2.TransportError, OSError):
                if yielded_any or attempt >= self.max_retries:
                    raise
                delay = _parse_retry_after_seconds(None, attempt, self.retry_base_delay)
                if delay > 0:
                    time.sleep(delay)

    def create_graph_job(
        self,
        graph: Mapping[str, Any] | str,
        webhook_url: str | None = None,
        webhook_secret: str | None = None,
        idempotency_key: str | None = None,
        tag: str | None = None,
    ) -> dict[str, Any]:
        """Queues a graph processing job and returns its id and status url."""
        client = self.generated.get_httpx_client()
        graph_obj = json.loads(graph) if isinstance(graph, str) else graph
        payload: dict[str, Any] = {"graph": graph_obj}
        if tag:
            payload["tag"] = tag
        if webhook_url:
            payload["webhookUrl"] = webhook_url
        if webhook_secret:
            payload["webhookSecret"] = webhook_secret
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        response = self._request_with_retry(
            lambda: client.post("/api/v1/jobs", json=payload, headers=headers),
            retryable=bool(resolved_key),
        )
        if response.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(response.status_code, _problem(response))
        return response.json()

    def create_named_tasks_job(
        self,
        tasks: Mapping[str, Any] | str,
        *,
        tag: str | None = None,
        webhook_url: str | None = None,
        webhook_secret: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Queues a named-task DAG job (``{ tasks, tag? }``) and returns its id and status url."""
        client = self.generated.get_httpx_client()
        tasks_obj = json.loads(tasks) if isinstance(tasks, str) else dict(tasks)
        payload: dict[str, Any] = {"tasks": tasks_obj}
        if tag:
            payload["tag"] = tag
        if webhook_url:
            payload["webhookUrl"] = webhook_url
        if webhook_secret:
            payload["webhookSecret"] = webhook_secret
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        response = self._request_with_retry(
            lambda: client.post("/api/v1/jobs", json=payload, headers=headers),
            retryable=bool(resolved_key),
        )
        if response.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(response.status_code, _problem(response))
        return response.json()

    def upload_tus(
        self,
        file: bytes | BinaryIO,
        filename: str = "upload.bin",
        mime_type: str | None = None,
        chunk_size: int = 5 * 1024 * 1024,
    ) -> dict[str, Any]:
        """Resumable upload via TUS 1.0 protocol, reading seekable BinaryIO in bounded chunks."""
        chunk_size = _validate_tus_chunk_size(chunk_size)
        client = self.generated.get_httpx_client()
        start_pos, total_size = _stream_bounds(file)

        metadata_parts = [f"filename {base64.b64encode(filename.encode('utf-8')).decode('ascii')}"]
        if mime_type:
            metadata_parts.append(f"filetype {base64.b64encode(mime_type.encode('utf-8')).decode('ascii')}")

        init_res = client.post(
            "/api/v1/uploads",
            headers={
                "Tus-Resumable": "1.0.0",
                "Upload-Length": str(total_size),
                "Upload-Metadata": ",".join(metadata_parts),
            },
        )
        if init_res.status_code != 201:
            raise FileFairyApiError(init_res.status_code, _problem(init_res))

        location = init_res.headers.get("Location", "")
        if not location:
            raise ValueError("TUS upload initialization response missing Location header")
        upload_id = location.rstrip("/").split("/")[-1]
        storage_key = _extract_tus_storage_key(init_res.headers)

        offset = 0
        while offset < total_size:
            to_read = min(chunk_size, total_size - offset)
            chunk = _read_exact_slice(file, start_pos, offset, to_read)
            if not chunk:
                raise ValueError("TUS upload stream ended before the declared Upload-Length")
            patch_res = self._request_with_retry(
                lambda c=chunk, off=offset: client.patch(
                    location,
                    headers={
                        "Tus-Resumable": "1.0.0",
                        "Upload-Offset": str(off),
                        "Content-Type": "application/offset+octet-stream",
                    },
                    content=c,
                ),
                retryable=True,
                retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
            )
            if patch_res.status_code != 204:
                raise FileFairyApiError(patch_res.status_code, _problem(patch_res))
            new_offset_header = patch_res.headers.get("Upload-Offset")
            if new_offset_header is not None and new_offset_header.strip() != "":
                raw_off = new_offset_header.strip()
                if not raw_off.isascii() or not raw_off.isdigit():
                    raise ValueError(f"Invalid TUS Upload-Offset header: {new_offset_header!r}")
                next_offset = int(raw_off)
            else:
                next_offset = offset + len(chunk)
            end_offset = offset + len(chunk)
            if next_offset <= offset or next_offset > end_offset:
                raise ValueError(
                    f"Invalid TUS Upload-Offset progression: expected ({offset}, {end_offset}], got {next_offset}"
                )
            offset = next_offset
            patch_key = _extract_tus_storage_key(patch_res.headers)
            if patch_key:
                storage_key = patch_key

        return {"uploadId": upload_id, "storageKey": storage_key, "location": location}

    def _presign_multipart_part(
        self,
        client: httpx2.Client,
        upload_id: str,
        key: str | None,
        part_number: int,
    ) -> str:
        payload: dict[str, Any] = {"uploadId": upload_id, "partNumber": part_number}
        if key:
            payload["key"] = key
        presign_res = self._request_with_retry(
            lambda: client.post("/api/v1/uploads?action=presign", json=payload),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if presign_res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(presign_res.status_code, _problem(presign_res))
        presign_data = presign_res.json()
        if not isinstance(presign_data, Mapping):
            raise ValueError(f"Missing upload URL for multipart part {part_number}")
        raw_url = presign_data.get("url")
        if raw_url is None:
            raw_url = presign_data.get("uploadUrl")
        if not isinstance(raw_url, str) or not raw_url:
            raise ValueError(f"Missing upload URL for multipart part {part_number}")
        return raw_url

    def upload_multipart(
        self,
        file: bytes | BinaryIO,
        filename: str = "upload.bin",
        mime_type: str | None = None,
        part_size: int | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Direct multipart upload via presigned / direct upload URLs in bounded part slices."""
        client = self.generated.get_httpx_client()
        start_pos, total_size = _stream_bounds(file)
        base_key = self._resolve_idempotency_key(idempotency_key)

        init_payload: dict[str, Any] = {"filename": filename, "totalSize": total_size}
        if mime_type:
            init_payload["mimeType"] = mime_type
        if part_size is not None:
            init_payload["partSize"] = _validate_multipart_part_size(part_size, "part_size")

        init_headers = {"Idempotency-Key": f"{base_key}:init"} if base_key else {}
        init_res = self._request_with_retry(
            lambda: client.post("/api/v1/uploads/direct", json=init_payload, headers=init_headers),
            retryable=bool(base_key),
        )
        if init_res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(init_res.status_code, _problem(init_res))

        init_data = init_res.json()
        if not isinstance(init_data, Mapping):
            raise ValueError("Invalid multipart upload initialization response")
        upload_id = init_data.get("uploadId")
        if not isinstance(upload_id, str) or not upload_id:
            raise ValueError("Missing or invalid multipart uploadId")
        raw_key = init_data.get("key")
        if not isinstance(raw_key, str) or not raw_key:
            raw_key = init_data.get("storageKey")
        storage_key = raw_key if isinstance(raw_key, str) and raw_key else None
        part_size_actual = _validate_multipart_part_size(init_data.get("partSize"), "partSize")

        raw_parts = init_data.get("parts")
        if raw_parts is None:
            raw_parts = init_data.get("partUrls")
        if raw_parts is None:
            raw_parts = []
        if not isinstance(raw_parts, list):
            raise ValueError(f"Invalid multipart parts list: {raw_parts!r}")

        declared_total_parts = _resolve_declared_total_parts(
            init_data.get("totalParts"), len(raw_parts)
        )
        if declared_total_parts is None and not raw_parts:
            raise ValueError("Multipart upload initialization returned no parts")

        pregenerated_urls = _collect_pregenerated_parts(raw_parts, declared_total_parts)
        total_parts_to_upload = (
            declared_total_parts if declared_total_parts is not None else len(raw_parts)
        )
        part_numbers = range(1, total_parts_to_upload + 1)

        parts = []
        for p_num in part_numbers:
            entry = pregenerated_urls.get(p_num)
            if entry is not None and not _is_presign_expired(entry[1]):
                raw_url = entry[0]
                if not raw_url:
                    raise ValueError(f"Missing upload URL for multipart part {p_num}")
            else:
                raw_url = self._presign_multipart_part(client, upload_id, storage_key, p_num)
            target_url = str(client.base_url.join(raw_url))
            start = (p_num - 1) * part_size_actual
            part_len = max(0, min(part_size_actual, total_size - start))
            chunk = _read_exact_slice(file, start_pos, start, part_len)
            put_res = self._request_with_retry(
                lambda u=target_url, c=chunk: httpx2.put(
                    u,
                    content=c,
                    headers={"Content-Length": str(len(c))},
                    timeout=client.timeout,
                ),
                retryable=True,
                retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
            )
            if put_res.status_code >= HTTP_ERROR_FLOOR:
                raise FileFairyApiError(put_res.status_code, None)
            etag = put_res.headers.get("ETag", f'"{p_num}"')
            parts.append({"partNumber": p_num, "etag": etag})

        comp_headers = {"Idempotency-Key": f"{base_key}:complete"} if base_key else {}
        comp_res = self._request_with_retry(
            lambda: client.post(
                "/api/v1/uploads/direct/complete",
                json={"uploadId": upload_id, "parts": parts},
                headers=comp_headers,
            ),
            retryable=bool(base_key),
        )
        if comp_res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(comp_res.status_code, _problem(comp_res))

        comp_data = comp_res.json()
        if not isinstance(comp_data, Mapping):
            raise ValueError("Invalid multipart upload completion response")
        comp_key = comp_data.get("storageKey")
        if not isinstance(comp_key, str) or not comp_key:
            comp_key = comp_data.get("key")
        final_storage_key = comp_key if isinstance(comp_key, str) and comp_key else storage_key
        return {
            "storageKey": final_storage_key,
            "uploadId": upload_id,
        }

    def inspect_archive(
        self,
        file: bytes | BinaryIO | None = None,
        storage_key: str | None = None,
        filename: str = "archive.zip",
        password: str | None = None,
    ) -> dict[str, Any]:
        """Inspects archive structure and encryption without unpacking."""
        client = self.generated.get_httpx_client()
        if file is not None:
            data_dict: dict[str, Any] = {}
            if password:
                data_dict["password"] = password
            if isinstance(file, (bytes, bytearray)):
                raw_bytes = bytes(file)
                res = self._request_with_retry(
                    lambda: client.post("/api/v1/archives/inspect", files={"file": _as_file(raw_bytes, filename)}, data=data_dict),
                    retryable=True,
                    retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
                )
            else:
                res = client.post("/api/v1/archives/inspect", files={"file": _as_file(file, filename)}, data=data_dict)
        elif storage_key:
            payload: dict[str, Any] = {"storageKey": storage_key, "filename": filename}
            if password:
                payload["password"] = password
            res = self._request_with_retry(
                lambda: client.post("/api/v1/archives/inspect", json=payload),
                retryable=True,
                retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
            )
        else:
            raise ValueError("inspect_archive requires either file or storage_key")

        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def create_credential(
        self,
        provider_type: str,
        credentials: Mapping[str, Any],
        name: str | None = None,
        ttl_seconds: int | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Registers encrypted storage credentials."""
        client = self.generated.get_httpx_client()
        payload: dict[str, Any] = {"providerType": provider_type, "credentials": dict(credentials)}
        if name:
            payload["name"] = name
        if ttl_seconds:
            payload["ttlSeconds"] = ttl_seconds
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        res = self._request_with_retry(
            lambda: client.post("/api/v1/storage/credentials", json=payload, headers=headers),
            retryable=bool(resolved_key),
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_credentials(self) -> dict[str, Any]:
        """Lists registered storage credentials (references only)."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/storage/credentials"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_credential(self, credential_id: str) -> None:
        """Deletes registered storage credentials by reference."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/storage/credentials/{quote(credential_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def create_preset(self, payload: Mapping[str, Any], *, idempotency_key: str | None = None) -> dict[str, Any]:
        """Creates a reusable conversion or tasks preset."""
        client = self.generated.get_httpx_client()
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        res = self._request_with_retry(
            lambda: client.post("/api/v1/presets", json=dict(payload), headers=headers),
            retryable=bool(resolved_key),
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_presets(self) -> dict[str, Any]:
        """Lists presets owned by the caller."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/presets"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def get_preset(self, preset_id: str) -> dict[str, Any]:
        """Fetches a preset by identifier."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get(f"/api/v1/presets/{quote(preset_id, safe='')}"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def update_preset(self, preset_id: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        """Updates a saved preset by identifier."""
        client = self.generated.get_httpx_client()
        res = client.patch(f"/api/v1/presets/{quote(preset_id, safe='')}", json=dict(payload))
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_preset(self, preset_id: str) -> None:
        """Deletes a preset by identifier."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/presets/{quote(preset_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def create_watched_source(self, payload: Mapping[str, Any], *, idempotency_key: str | None = None) -> dict[str, Any]:
        """Creates a watched storage source."""
        client = self.generated.get_httpx_client()
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        res = self._request_with_retry(
            lambda: client.post("/api/v1/watched-sources", json=dict(payload), headers=headers),
            retryable=bool(resolved_key),
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_watched_sources(self) -> dict[str, Any]:
        """Lists watched storage sources owned by the caller."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/watched-sources"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def get_watched_source(self, watch_id: str) -> dict[str, Any]:
        """Fetches a watched storage source by identifier."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.get(f"/api/v1/watched-sources/{quote(watch_id, safe='')}"),
            retryable=True,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def update_watched_source(self, watch_id: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        """Updates a watched storage source by identifier."""
        client = self.generated.get_httpx_client()
        res = client.patch(f"/api/v1/watched-sources/{quote(watch_id, safe='')}", json=dict(payload))
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_watched_source(self, watch_id: str) -> None:
        """Deletes a watched storage source by identifier."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/watched-sources/{quote(watch_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def poll_watched_source(self, watch_id: str) -> dict[str, Any]:
        """Triggers one bounded immediate poll for a watched source."""
        client = self.generated.get_httpx_client()
        res = client.post(f"/api/v1/watched-sources/{quote(watch_id, safe='')}/poll")
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_signed_urls(self) -> dict[str, Any]:
        """Lists signed URL bases owned by the caller."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/signed-urls"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def create_signed_url(self, payload: Mapping[str, Any], *, idempotency_key: str | None = None) -> dict[str, Any]:
        """Creates a signed URL base and returns its one-time signing secret."""
        client = self.generated.get_httpx_client()
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        res = self._request_with_retry(
            lambda: client.post("/api/v1/signed-urls", json=dict(payload), headers=headers),
            retryable=bool(resolved_key),
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_signed_url(self, signed_url_id: str) -> None:
        """Deletes a signed URL base by identifier."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/signed-urls/{quote(signed_url_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def list_sandbox_hashes(self) -> dict[str, Any]:
        """Lists registered sandbox test file hashes for the authenticated account."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/sandbox/hashes"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def register_sandbox_hash(
        self,
        file_hash: str,
        *,
        label: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        """Registers an MD5 or SHA-256 hash for zero-credit sandbox test runs."""
        client = self.generated.get_httpx_client()
        payload: dict[str, Any] = {"hash": file_hash}
        if label is not None:
            payload["label"] = label
        resolved_key = self._resolve_idempotency_key(idempotency_key)
        headers = {"Idempotency-Key": resolved_key} if resolved_key else {}
        res = self._request_with_retry(
            lambda: client.post("/api/v1/sandbox/hashes", json=payload, headers=headers),
            retryable=bool(resolved_key),
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_sandbox_hash(self, file_hash: str) -> None:
        """Deletes a registered sandbox test file hash."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/sandbox/hashes/{quote(file_hash, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def list_ocr_languages(self) -> dict[str, Any]:
        """Lists installed OCR language packs and script metadata."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/v1/ocr/languages"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_formats(
        self,
        *,
        category: str | None = None,
        source: str | None = None,
        target: str | None = None,
        engine: str | None = None,
    ) -> dict[str, Any]:
        """Lists supported formats, categories, engines, and optional pair compatibility filters."""
        client = self.generated.get_httpx_client()
        params: dict[str, str] = {}
        if category:
            params["category"] = category
        if source:
            params["source"] = source
        if target:
            params["target"] = target
        if engine:
            params["engine"] = engine
        res = self._request_with_retry(lambda: client.get("/api/formats", params=params or None), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def get_usage(self) -> dict[str, Any]:
        """Returns the account's credits, window limits, and newest charges (``GET /api/keys/usage``)."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(lambda: client.get("/api/keys/usage"), retryable=True)
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def get_quota_usage(self) -> dict[str, Any]:
        """Alias of ``get_usage`` matching the OpenAPI operation name."""
        return self.get_usage()

    def list_dlq_entries(self, *, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        """Lists the account's failed webhook deliveries from the dead-letter queue."""
        _validate_dlq_pagination(limit, offset)
        client = self.generated.get_httpx_client()
        params: dict[str, int] = {}
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        res = self._request_with_retry(
            lambda: client.get("/api/webhooks/dlq", params=params or None),
            retryable=True,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def get_dlq_entry(self, entry_id: str) -> dict[str, Any]:
        """Returns one dead-lettered webhook entry and its delivery attempts."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.get(f"/api/webhooks/dlq/{quote(entry_id, safe='')}"),
            retryable=True,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def replay_dlq_entry(self, entry_id: str) -> dict[str, Any]:
        """Replays one dead-lettered webhook with a fresh signature."""
        client = self.generated.get_httpx_client()
        res = client.post(f"/api/webhooks/dlq/{quote(entry_id, safe='')}/replay")
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def delete_dlq_entry(self, entry_id: str) -> None:
        """Deletes one dead-lettered webhook entry."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/webhooks/dlq/{quote(entry_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def clear_dlq(self) -> dict[str, Any]:
        """Purges every dead-lettered webhook entry of the account."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete("/api/webhooks/dlq"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        return res.json()

    def list_webhook_dlq(self, *, limit: int | None = None, offset: int | None = None) -> dict[str, Any]:
        """Alias of ``list_dlq_entries`` matching the OpenAPI operation name."""
        return self.list_dlq_entries(limit=limit, offset=offset)

    def get_webhook_dlq_entry(self, entry_id: str) -> dict[str, Any]:
        """Alias of ``get_dlq_entry`` matching the OpenAPI operation name."""
        return self.get_dlq_entry(entry_id)

    def replay_webhook_dlq(self, entry_id: str) -> dict[str, Any]:
        """Alias of ``replay_dlq_entry`` matching the OpenAPI operation name."""
        return self.replay_dlq_entry(entry_id)

    def delete_webhook_dlq_entry(self, entry_id: str) -> None:
        """Alias of ``delete_dlq_entry`` matching the OpenAPI operation name."""
        self.delete_dlq_entry(entry_id)

    def clear_webhook_dlq(self) -> dict[str, Any]:
        """Alias of ``clear_dlq`` matching the OpenAPI operation name."""
        return self.clear_dlq()

    def get_tus_upload_offset(self, upload_id: str) -> dict[str, int]:
        """Queries HEAD /api/v1/uploads/{id} and returns the received byte offset (and optional length)."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.head(
                f"/api/v1/uploads/{quote(upload_id, safe='')}",
                headers={"Tus-Resumable": "1.0.0"},
            ),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))
        raw_offset = (res.headers.get("Upload-Offset") or "").strip()
        if not (raw_offset.isascii() and raw_offset.isdigit()):
            raise ValueError(f"Invalid Upload-Offset header: {raw_offset!r}")
        out: dict[str, int] = {"offset": int(raw_offset)}
        raw_length = (res.headers.get("Upload-Length") or "").strip()
        if raw_length.isascii() and raw_length.isdigit():
            out["length"] = int(raw_length)
        return out

    def terminate_tus_upload(self, upload_id: str) -> None:
        """Terminates a resumable TUS upload via DELETE /api/v1/uploads/{id}."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(
                f"/api/v1/uploads/{quote(upload_id, safe='')}",
                headers={"Tus-Resumable": "1.0.0"},
            ),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    def abort_multipart_upload(self, upload_id: str) -> None:
        """Aborts a direct multipart upload via DELETE /api/v1/uploads/direct/{id}."""
        client = self.generated.get_httpx_client()
        res = self._request_with_retry(
            lambda: client.delete(f"/api/v1/uploads/direct/{quote(upload_id, safe='')}"),
            retryable=True,
            retry_statuses=_RETRYABLE_NO_CONFLICT_STATUS_CODES,
        )
        if res.status_code >= HTTP_ERROR_FLOOR:
            raise FileFairyApiError(res.status_code, _problem(res))

    @staticmethod
    def sign_url(
        *,
        base_id: str,
        secret: str,
        job: Mapping[str, Any] | str,
        base_url: str = DEFAULT_BASE_URL,
        cache_key: str | None = None,
        exp: int | str | None = None,
        inline: bool = False,
    ) -> dict[str, Any]:
        """Computes a FileFairy Signed URL locally with HMAC-SHA256 without transmitting the signing secret."""
        if not base_id:
            raise ValueError("sign_url requires base_id")
        if not secret:
            raise ValueError("sign_url requires secret")
        clean_base = base_url.strip().rstrip("/")
        job_json = job if isinstance(job, str) else json.dumps(dict(job), separators=(",", ":"))
        raw_job = base64.urlsafe_b64encode(job_json.encode("utf-8")).rstrip(b"=").decode("ascii")
        norm_cache_key = cache_key if cache_key else None
        exp_str = str(exp) if exp is not None and exp != "" else None
        if exp_str is not None and (not exp_str.isascii() or not exp_str.isdigit()):
            raise ValueError("sign_url exp must be a non-negative Unix epoch timestamp in seconds")
        canonical = (
            f"{base_id}\n{raw_job}\n{norm_cache_key or ''}\n{exp_str}"
            if exp_str is not None
            else f"{base_id}\n{raw_job}\n{norm_cache_key or ''}"
        )
        signature = hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
        params: list[tuple[str, str]] = [("job", raw_job), ("s", signature)]
        if norm_cache_key is not None:
            params.append(("cache_key", norm_cache_key))
        if exp_str is not None:
            params.append(("exp", exp_str))
        if inline:
            params.append(("inline", "1"))
        url = f"{clean_base}/api/v1/signed-urls/{quote(base_id, safe='')}/run?{urlencode(params)}"
        result: dict[str, Any] = {"url": url, "baseId": base_id, "signature": signature}
        if norm_cache_key is not None:
            result["cacheKey"] = norm_cache_key
        if exp_str is not None:
            result["exp"] = int(exp_str)
        return result

    @staticmethod
    def verify_webhook_signature(
        payload: str,
        signature: str,
        timestamp: int,
        secret: str,
        tolerance_seconds: int = 300,
        delivery_id: str | None = None,
        *,
        webhook_id: str | None = None,
    ) -> bool:
        """Verifies Standard Webhooks (``v1,<base64>``) and legacy hex HMAC-SHA256 webhook signatures.

        For a standard ``whsec_`` secret the HMAC key is the base64-decoded bytes after the prefix; legacy
        values without that encoding use their exact UTF-8 bytes.
        """
        if not secret or tolerance_seconds < 0:
            return False
        if abs(int(time.time()) - timestamp) > tolerance_seconds:
            return False

        resolved_id = delivery_id if delivery_id is not None else webhook_id
        trimmed_sig = signature.strip()
        tokens = trimmed_sig.split()
        is_standard = bool(resolved_id) or any(tok.startswith("v1,") for tok in tokens)
        key = _webhook_signing_key(secret)

        if is_standard:
            if not resolved_id:
                return False
            digest = hmac.new(
                key,
                f"{resolved_id}.{timestamp}.{payload}".encode("utf-8"),
                hashlib.sha256,
            ).digest()
            expected_tok = f"v1,{base64.b64encode(digest).decode('ascii')}"
            matched = False
            for tok in tokens:
                if hmac.compare_digest(tok, expected_tok):
                    matched = True
            return matched

        expected = hmac.new(key, f"{timestamp}.{payload}".encode("utf-8"), hashlib.sha256).hexdigest()
        clean_sig = trimmed_sig.removeprefix("sha256=").strip()
        return hmac.compare_digest(clean_sig, expected)


def _webhook_signing_key(secret: str) -> bytes:
    trimmed = secret.strip()
    if trimmed.startswith("whsec_"):
        encoded = trimmed[len("whsec_") :]
        if len(encoded) > 0 and len(encoded) % 4 == 0:
            try:
                if all(ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=" for ch in encoded):
                    decoded = base64.b64decode(encoded, validate=True)
                    if 24 <= len(decoded) <= 64:
                        return decoded
            except (ValueError, binascii.Error):
                pass
    return secret.encode("utf-8")


# Deprecated compatibility aliases for pre-rename imports.
# Use FileFairyApiError and FileFairyClient instead; scheduled for removal in v2.0.0.
EasyConvertApiError = FileFairyApiError
EasyConvertClient = FileFairyClient
