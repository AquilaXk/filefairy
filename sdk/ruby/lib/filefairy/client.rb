# frozen_string_literal: true

require "base64"
require "json"
require "net/http"
require "securerandom"
require "time"
require "uri"

module FileFairy
  # Official zero-dependency Ruby client for the FileFairy REST API.
  class Client
    DEFAULT_BASE_URL = "https://convert.aquilaxk.site"
    DEFAULT_TIMEOUT = 30.0
    DEFAULT_POLL_INTERVAL = 1.0
    DEFAULT_WAIT_TIMEOUT = 300.0
    DEFAULT_TUS_CHUNK_SIZE = 5 * 1024 * 1024
    MAX_MULTIPART_PARTS = 10_000
    PRESIGN_EXPIRY_LEEWAY_MS = 10_000.0
    EXPIRY_SECONDS_THRESHOLD = 1_000_000_000_000.0
    TERMINAL_JOB_STATUSES = %w[completed failed cancelled].freeze
    RETRYABLE_HTTP_STATUSES = [409, 429, 502, 503, 504].freeze
    DEFAULT_RETRY_BASE_DELAY = 0.25
    MAX_RETRY_DELAY = 30.0

    attr_reader :last_idempotent_replayed

    def initialize(api_key:, base_url: DEFAULT_BASE_URL, timeout: DEFAULT_TIMEOUT,
                   max_retries: 0, auto_idempotency_key: nil, retry_base_delay: DEFAULT_RETRY_BASE_DELAY)
      key = api_key.to_s.strip
      raise ArgumentError, "FileFairy::Client needs an API key" if key.empty?

      @base_url = base_url.to_s.strip.sub(%r{/+\z}, "")
      @base_uri = URI.parse(@base_url)
      scheme = @base_uri.scheme.to_s.downcase
      unless %w[http https].include?(scheme) && !@base_uri.host.to_s.empty?
        raise ArgumentError, "Invalid base_url: #{base_url}"
      end

      @base_origin = normalize_origin(@base_uri)
      @authorization = "Bearer #{key}"
      @timeout = timeout.to_f > 0 ? timeout.to_f : DEFAULT_TIMEOUT
      @max_retries = [max_retries.to_i, 0].max
      @auto_idempotency_key = auto_idempotency_key.nil? ? (@max_retries > 0) : !!auto_idempotency_key
      @retry_base_delay = [retry_base_delay.to_f, 0.0].max
      @last_idempotent_replayed = false
    end

    def convert(file:, target_format: nil, filename: "upload.bin", content_type: "application/octet-stream",
                preset_id: nil, source_format: nil, options: nil, respond_async: false, raw: false,
                webhook_url: nil, webhook_secret: nil, idempotency_key: nil)
      form = build_upload_form(
        file: file,
        filename: filename,
        content_type: content_type,
        target_format: target_format,
        preset_id: preset_id,
        source_format: source_format,
        options: options,
        webhook_url: webhook_url,
        webhook_secret: webhook_secret
      )
      resolved_key = resolve_idempotency_key(idempotency_key)
      headers = { "Content-Type" => form.content_type }
      headers["Prefer"] = "respond-async" if respond_async
      headers["Idempotency-Key"] = resolved_key if resolved_key

      path = raw ? "/api/v1/convert?raw=true" : "/api/v1/convert"
      res = request_raw("POST", path, headers: headers, body: form.to_s)
      raise_api_error(res) if res.code.to_i >= 400

      if res.code.to_i == 202
        accepted = parse_json_object(res.body)
        return accepted.merge("status" => "accepted")
      end
      return res.body.b if raw

      parse_json_object(res.body)
    end

    def create_job(file: nil, source_url: nil, target_format: nil, filename: "upload.bin",
                   content_type: "application/octet-stream", preset_id: nil, source_format: nil,
                   options: nil, webhook_url: nil, webhook_secret: nil, idempotency_key: nil)
      resolved_key = resolve_idempotency_key(idempotency_key)
      if file.nil? && !source_url.nil?
        payload = { "sourceUrl" => source_url }
        payload["targetFormat"] = target_format unless target_format.nil?
        payload["presetId"] = preset_id unless preset_id.nil?
        payload["sourceFormat"] = source_format unless source_format.nil?
        payload["options"] = options unless options.nil?
        payload["webhookUrl"] = webhook_url unless webhook_url.nil?
        payload["webhookSecret"] = webhook_secret unless webhook_secret.nil?
        return json_request("POST", "/api/v1/jobs", body: payload, idempotency_key: resolved_key)
      end
      raise ArgumentError, "create_job requires either file or source_url" if file.nil?

      form = build_upload_form(
        file: file,
        filename: filename,
        content_type: content_type,
        target_format: target_format,
        preset_id: preset_id,
        source_format: source_format,
        options: options,
        webhook_url: webhook_url,
        webhook_secret: webhook_secret
      )
      headers = { "Content-Type" => form.content_type }
      headers["Idempotency-Key"] = resolved_key if resolved_key
      res = request_raw("POST", "/api/v1/jobs", headers: headers, body: form.to_s)
      raise_api_error(res) if res.code.to_i >= 400
      parse_json_object(res.body)
    end

    def create_graph_job(graph: nil, tasks: nil, tag: nil, webhook_url: nil, webhook_secret: nil, idempotency_key: nil)
      raise ArgumentError, "create_graph_job requires either graph or tasks" if graph.nil? && tasks.nil?

      payload = {}
      payload["graph"] = graph.is_a?(String) ? JSON.parse(graph) : graph unless graph.nil?
      payload["tasks"] = tasks.is_a?(String) ? JSON.parse(tasks) : tasks unless tasks.nil?
      payload["tag"] = tag unless tag.nil?
      payload["webhookUrl"] = webhook_url unless webhook_url.nil?
      payload["webhookSecret"] = webhook_secret unless webhook_secret.nil?
      json_request("POST", "/api/v1/jobs", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def create_named_tasks_job(tasks:, tag: nil, webhook_url: nil, webhook_secret: nil, idempotency_key: nil)
      create_graph_job(
        tasks: tasks,
        tag: tag,
        webhook_url: webhook_url,
        webhook_secret: webhook_secret,
        idempotency_key: idempotency_key
      )
    end

    def get_job(job_id)
      json_request("GET", "/api/v1/jobs/#{Crypto.encode_path_segment(job_id)}")
    end

    def list_jobs(status: nil, limit: nil, tag: nil, cursor: nil)
      params = []
      params << ["status", status.to_s] unless status.nil?
      params << ["limit", limit.to_s] unless limit.nil?
      params << ["tag", tag.to_s] unless tag.nil?
      params << ["cursor", cursor.to_s] unless cursor.nil?
      path = params.empty? ? "/api/v1/jobs" : "/api/v1/jobs?#{URI.encode_www_form(params)}"
      json_request("GET", path)
    end

    def cancel_job(job_id)
      json_request("DELETE", "/api/v1/jobs/#{Crypto.encode_path_segment(job_id)}")
    end

    def wait_for_job_server(job_id, timeout_seconds: nil)
      path = "/api/v1/jobs/#{Crypto.encode_path_segment(job_id)}/wait"
      path = "#{path}?timeout=#{timeout_seconds}" unless timeout_seconds.nil?
      req_timeout = [@timeout, (timeout_seconds || 30.0).to_f + 10.0].max
      json_request("GET", path, timeout: req_timeout)
    end

    def wait_for_job(job_id, interval: DEFAULT_POLL_INTERVAL, timeout: DEFAULT_WAIT_TIMEOUT)
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout.to_f
      loop do
        job = get_job(job_id)
        return job if TERMINAL_JOB_STATUSES.include?(job["status"])

        if Process.clock_gettime(Process::CLOCK_MONOTONIC) + interval.to_f > deadline
          raise "Job #{job_id} did not finish within #{timeout} s (status #{job['status']})"
        end

        sleep(interval.to_f)
      end
    end

    def download(download_url)
      uri = resolve_uri(download_url)
      headers = same_origin?(uri) ? { "Authorization" => @authorization } : {}
      res = execute_http(uri, "GET", headers: headers, body: nil, timeout: @timeout)
      raise_api_error(res) if res.code.to_i >= 400
      res.body.b
    end

    def download_stream(download_url, &block)
      raise ArgumentError, "download_stream requires a block" unless block_given?

      uri = resolve_uri(download_url)
      headers = same_origin?(uri) ? { "Authorization" => @authorization } : {}
      execute_http_stream(uri, "GET", headers: headers, timeout: @timeout, &block)
    end

    def rotate_webhook_secret(endpoint_id: nil, api_key_id: nil, grace_seconds: nil, idempotency_key: nil)
      payload = {}
      payload["endpointId"] = endpoint_id unless endpoint_id.nil?
      payload["apiKeyId"] = api_key_id unless api_key_id.nil?
      payload["graceSeconds"] = grace_seconds unless grace_seconds.nil?
      json_request("POST", "/api/v1/webhooks/secrets/rotate", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def upload_tus(data, filename: "upload.bin", mime_type: nil, chunk_size: DEFAULT_TUS_CHUNK_SIZE)
      raise ArgumentError, "Invalid TUS chunk_size: #{chunk_size}" unless chunk_size.is_a?(Integer) && chunk_size > 0

      raw = data.respond_to?(:read) ? data.read.b : data.to_s.b
      total_size = raw.bytesize
      meta = ["filename #{Base64.strict_encode64(filename.to_s.encode('UTF-8'))}"]
      meta << "filetype #{Base64.strict_encode64(mime_type.to_s.encode('UTF-8'))}" if mime_type && !mime_type.empty?

      init_res = request_raw(
        "POST",
        "/api/v1/uploads",
        headers: {
          "Tus-Resumable" => "1.0.0",
          "Upload-Length" => total_size.to_s,
          "Upload-Metadata" => meta.join(",")
        }
      )
      status = init_res.code.to_i
      raise_api_error(init_res) if status != 201 && (status < 200 || status >= 300)

      location = init_res["Location"].to_s
      raise "TUS upload initialization missing Location header" if location.empty?

      upload_id = location.sub(%r{/+\z}, "").split("/").last.to_s
      storage_key = extract_tus_storage_key(init_res)

      offset = 0
      while offset < total_size
        chunk = raw.byteslice(offset, [chunk_size, total_size - offset].min)
        patch_uri = resolve_uri(location)
        patch_headers = {
          "Tus-Resumable" => "1.0.0",
          "Upload-Offset" => offset.to_s,
          "Content-Type" => "application/offset+octet-stream"
        }
        patch_headers["Authorization"] = @authorization if same_origin?(patch_uri)
        patch_res = execute_http(patch_uri, "PATCH", headers: patch_headers, body: chunk, timeout: @timeout)
        p_status = patch_res.code.to_i
        raise_api_error(patch_res) if p_status != 204 && (p_status < 200 || p_status >= 300)

        raw_offset = patch_res["Upload-Offset"]
        if raw_offset.nil?
          new_offset = offset + chunk.bytesize
        else
          trimmed_off = raw_offset.to_s.strip
          raise "Invalid TUS Upload-Offset header: #{raw_offset}" unless trimmed_off.match?(/\A[0-9]+\z/)

          new_offset = trimmed_off.to_i
        end
        if new_offset <= offset || new_offset > total_size
          raise "Invalid TUS Upload-Offset progression: #{new_offset} from #{offset}"
        end

        offset = new_offset
        patch_key = extract_tus_storage_key(patch_res)
        storage_key = patch_key unless patch_key.nil?
      end

      out = { "uploadId" => upload_id, "location" => location }
      out["storageKey"] = storage_key unless storage_key.nil?
      out
    end

    def upload_multipart(data, filename: "upload.bin", mime_type: nil, part_size: nil, idempotency_key: nil)
      validate_multipart_part_size!(part_size, "part_size") unless part_size.nil?
      raw = data.respond_to?(:read) ? data.read.b : data.to_s.b
      total_size = raw.bytesize
      base_key = resolve_idempotency_key(idempotency_key)

      init_payload = { "filename" => filename, "totalSize" => total_size }
      init_payload["mimeType"] = mime_type if mime_type && !mime_type.empty?
      init_payload["partSize"] = part_size unless part_size.nil?

      init_data = json_request(
        "POST",
        "/api/v1/uploads/direct",
        body: init_payload,
        idempotency_key: base_key ? "#{base_key}:init" : nil
      )
      upload_id = init_data["uploadId"]
      raise "Missing or invalid multipart uploadId" unless upload_id.is_a?(String) && !upload_id.empty?

      actual_part_size = validate_multipart_part_size!(init_data["partSize"], "partSize")
      raw_key = (init_data["key"].is_a?(String) && !init_data["key"].empty?) ? init_data["key"] : init_data["storageKey"]
      storage_key = (raw_key.is_a?(String) && !raw_key.empty?) ? raw_key : nil

      raw_parts = init_data.key?("parts") ? init_data["parts"] : init_data["partUrls"]
      raw_parts = [] if raw_parts.nil?
      raise "Invalid multipart parts list" unless raw_parts.is_a?(Array)

      declared_total_parts = resolve_total_parts!(init_data["totalParts"], raw_parts.length)
      raise "Multipart upload initialization returned no parts" if declared_total_parts.nil? && raw_parts.empty?

      pregenerated = collect_pregenerated_parts!(raw_parts, declared_total_parts)
      total_parts = declared_total_parts || raw_parts.length

      completed_parts = []
      (1..total_parts).each do |part_num|
        entry = pregenerated[part_num]
        if entry && !presign_expired?(entry[:expires_at_ms])
          target_url = entry[:url]
          raise "Missing upload URL for multipart part #{part_num}" if target_url.nil? || target_url.empty?
        else
          target_url = presign_multipart_part(upload_id, storage_key, part_num)
        end

        start = (part_num - 1) * actual_part_size
        length = [actual_part_size, [total_size - start, 0].max].min
        chunk = length > 0 ? raw.byteslice(start, length) : "".b
        put_uri = resolve_uri(target_url)
        put_res = execute_http(
          put_uri,
          "PUT",
          headers: { "Content-Length" => chunk.bytesize.to_s },
          body: chunk,
          timeout: @timeout
        )
        raise ApiError.new(put_res.code.to_i, nil) if put_res.code.to_i >= 400

        etag = put_res["ETag"] || "\"#{part_num}\""
        completed_parts << { "partNumber" => part_num, "etag" => etag }
      end

      complete_data = json_request(
        "POST",
        "/api/v1/uploads/direct/complete",
        body: { "uploadId" => upload_id, "parts" => completed_parts },
        idempotency_key: base_key ? "#{base_key}:complete" : nil
      )
      comp_key = (complete_data["storageKey"].is_a?(String) && !complete_data["storageKey"].empty?) ? complete_data["storageKey"] : complete_data["key"]
      final_key = (comp_key.is_a?(String) && !comp_key.empty?) ? comp_key : (storage_key || "")
      { "storageKey" => final_key, "uploadId" => upload_id }
    end

    def inspect_archive(file: nil, storage_key: nil, filename: "archive.zip", password: nil)
      if !file.nil?
        form = MultipartForm.new
        form.add_file("file", filename, file, "application/octet-stream")
        form.add_text("password", password) if password && !password.empty?
        res = request_raw("POST", "/api/v1/archives/inspect", headers: { "Content-Type" => form.content_type }, body: form.to_s)
        raise_api_error(res) if res.code.to_i >= 400
        return parse_json_object(res.body)
      end
      if storage_key && !storage_key.empty?
        payload = { "storageKey" => storage_key, "filename" => filename }
        payload["password"] = password unless password.nil?
        return json_request("POST", "/api/v1/archives/inspect", body: payload)
      end
      raise ArgumentError, "inspect_archive requires either file or storage_key"
    end

    def create_credential(provider_type:, credentials:, name: nil, ttl_seconds: nil, idempotency_key: nil)
      payload = { "providerType" => provider_type, "credentials" => credentials }
      payload["name"] = name unless name.nil?
      payload["ttlSeconds"] = ttl_seconds unless ttl_seconds.nil?
      json_request("POST", "/api/v1/storage/credentials", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def list_credentials
      json_request("GET", "/api/v1/storage/credentials")
    end

    def delete_credential(id)
      delete_request("/api/v1/storage/credentials/#{Crypto.encode_path_segment(id)}")
    end

    def create_preset(payload, idempotency_key: nil)
      json_request("POST", "/api/v1/presets", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def list_presets
      json_request("GET", "/api/v1/presets")
    end

    def get_preset(id)
      json_request("GET", "/api/v1/presets/#{Crypto.encode_path_segment(id)}")
    end

    def update_preset(id, payload)
      json_request("PATCH", "/api/v1/presets/#{Crypto.encode_path_segment(id)}", body: payload)
    end

    def delete_preset(id)
      delete_request("/api/v1/presets/#{Crypto.encode_path_segment(id)}")
    end

    def create_watched_source(payload, idempotency_key: nil)
      json_request("POST", "/api/v1/watched-sources", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def list_watched_sources
      json_request("GET", "/api/v1/watched-sources")
    end

    def get_watched_source(id)
      json_request("GET", "/api/v1/watched-sources/#{Crypto.encode_path_segment(id)}")
    end

    def update_watched_source(id, payload)
      json_request("PATCH", "/api/v1/watched-sources/#{Crypto.encode_path_segment(id)}", body: payload)
    end

    def delete_watched_source(id)
      delete_request("/api/v1/watched-sources/#{Crypto.encode_path_segment(id)}")
    end

    def poll_watched_source(id)
      json_request("POST", "/api/v1/watched-sources/#{Crypto.encode_path_segment(id)}/poll")
    end

    def list_signed_urls
      json_request("GET", "/api/v1/signed-urls")
    end

    def create_signed_url(payload, idempotency_key: nil)
      json_request("POST", "/api/v1/signed-urls", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def delete_signed_url(id)
      delete_request("/api/v1/signed-urls/#{Crypto.encode_path_segment(id)}")
    end

    def list_sandbox_hashes
      json_request("GET", "/api/v1/sandbox/hashes")
    end

    def register_sandbox_hash(file_hash, label: nil, idempotency_key: nil)
      payload = { "hash" => file_hash }
      payload["label"] = label unless label.nil?
      json_request("POST", "/api/v1/sandbox/hashes", body: payload, idempotency_key: resolve_idempotency_key(idempotency_key))
    end

    def delete_sandbox_hash(file_hash)
      delete_request("/api/v1/sandbox/hashes/#{Crypto.encode_path_segment(file_hash)}")
    end

    def list_ocr_languages
      json_request("GET", "/api/v1/ocr/languages")
    end

    def list_formats(source: nil, target: nil, category: nil, engine: nil)
      params = []
      params << ["category", category.to_s] unless category.nil? || category.to_s.empty?
      params << ["source", source.to_s] unless source.nil? || source.to_s.empty?
      params << ["target", target.to_s] unless target.nil? || target.to_s.empty?
      params << ["engine", engine.to_s] unless engine.nil? || engine.to_s.empty?
      path = params.empty? ? "/api/formats" : "/api/formats?#{URI.encode_www_form(params)}"
      json_request("GET", path)
    end

    def get_usage
      json_request("GET", "/api/keys/usage")
    end

    def list_dlq_entries(limit: nil, offset: nil)
      unless limit.nil? || (limit.is_a?(Integer) && limit >= 1)
        raise ArgumentError, "Invalid DLQ limit: #{limit.inspect}"
      end
      unless offset.nil? || (offset.is_a?(Integer) && offset >= 0)
        raise ArgumentError, "Invalid DLQ offset: #{offset.inspect}"
      end

      params = []
      params << ["limit", limit.to_s] unless limit.nil?
      params << ["offset", offset.to_s] unless offset.nil?
      path = params.empty? ? "/api/webhooks/dlq" : "/api/webhooks/dlq?#{URI.encode_www_form(params)}"
      json_request("GET", path)
    end

    def get_dlq_entry(entry_id)
      raise ArgumentError, "DLQ entry ID is required" if entry_id.to_s.strip.empty?

      json_request("GET", "/api/webhooks/dlq/#{Crypto.encode_path_segment(entry_id)}")
    end

    def replay_dlq_entry(entry_id)
      raise ArgumentError, "DLQ entry ID is required" if entry_id.to_s.strip.empty?

      json_request("POST", "/api/webhooks/dlq/#{Crypto.encode_path_segment(entry_id)}/replay")
    end

    def delete_dlq_entry(entry_id)
      raise ArgumentError, "DLQ entry ID is required" if entry_id.to_s.strip.empty?

      delete_request("/api/webhooks/dlq/#{Crypto.encode_path_segment(entry_id)}")
    end

    def clear_dlq
      json_request("DELETE", "/api/webhooks/dlq")
    end

    def get_tus_upload_offset(upload_id)
      res = request_raw("HEAD", "/api/v1/uploads/#{Crypto.encode_path_segment(upload_id)}", headers: { "Tus-Resumable" => "1.0.0" })
      raise_api_error(res) if res.code.to_i >= 400
      raw_offset = res["Upload-Offset"].to_s.strip
      raise "Invalid Upload-Offset header: #{raw_offset.inspect}" unless raw_offset.match?(/\A\d+\z/)

      out = { "offset" => raw_offset.to_i }
      raw_length = res["Upload-Length"].to_s.strip
      out["length"] = raw_length.to_i if raw_length.match?(/\A\d+\z/)
      out
    end

    def terminate_tus_upload(upload_id)
      res = request_raw("DELETE", "/api/v1/uploads/#{Crypto.encode_path_segment(upload_id)}", headers: { "Tus-Resumable" => "1.0.0" })
      raise_api_error(res) if res.code.to_i >= 400
      nil
    end

    def abort_multipart_upload(upload_id)
      delete_request("/api/v1/uploads/direct/#{Crypto.encode_path_segment(upload_id)}")
    end

    def self.sign_url(**kwargs)
      Crypto.sign_url(**kwargs)
    end

    def self.verify_webhook_signature(payload, signature, timestamp, secret, tolerance_seconds: 300, delivery_id: nil, webhook_id: nil)
      Crypto.verify_webhook_signature(
        payload,
        signature,
        timestamp,
        secret,
        tolerance_seconds: tolerance_seconds,
        delivery_id: delivery_id,
        webhook_id: webhook_id
      )
    end

    private

    def build_upload_form(file:, filename:, content_type:, target_format:, preset_id:, source_format:, options:, webhook_url:, webhook_secret:)
      form = MultipartForm.new
      form.add_file("file", filename, file, content_type)
      form.add_text("targetFormat", target_format) unless target_format.nil?
      form.add_text("presetId", preset_id) unless preset_id.nil?
      form.add_text("sourceFormat", source_format) unless source_format.nil?
      form.add_text("options", options.is_a?(String) ? options : JSON.generate(options)) unless options.nil?
      form.add_text("webhookUrl", webhook_url) unless webhook_url.nil?
      form.add_text("webhookSecret", webhook_secret) unless webhook_secret.nil?
      form
    end

    def presign_multipart_part(upload_id, storage_key, part_num)
      payload = { "uploadId" => upload_id, "partNumber" => part_num }
      payload["key"] = storage_key unless storage_key.nil? || storage_key.empty?
      data = json_request("POST", "/api/v1/uploads?action=presign", body: payload)
      url = (data["url"].is_a?(String) && !data["url"].empty?) ? data["url"] : data["uploadUrl"]
      raise "Missing upload URL for multipart part #{part_num}" unless url.is_a?(String) && !url.empty?

      url
    end

    def json_request(method, path, body: nil, idempotency_key: nil, timeout: @timeout)
      headers = {}
      headers["Idempotency-Key"] = idempotency_key if idempotency_key && !idempotency_key.empty?
      raw_body = nil
      unless body.nil?
        headers["Content-Type"] = "application/json"
        raw_body = JSON.generate(body)
      end
      res = request_raw(method, path, headers: headers, body: raw_body, timeout: timeout)
      raise_api_error(res) if res.code.to_i >= 400
      parse_json_object(res.body)
    end

    def delete_request(path)
      res = request_raw("DELETE", path)
      raise_api_error(res) if res.code.to_i >= 400
      nil
    end

    def resolve_idempotency_key(explicit)
      trimmed = explicit.to_s.strip
      return trimmed unless trimmed.empty?

      @auto_idempotency_key ? SecureRandom.uuid : nil
    end

    def parse_retry_after_seconds(header_val, attempt)
      if header_val
        trimmed = header_val.to_s.strip
        return [[trimmed.to_i.to_f, 0.0].max, MAX_RETRY_DELAY].min if trimmed.match?(/\A\d+\z/)

        begin
          parsed = Time.httpdate(trimmed)
          return [[parsed - Time.now, 0.0].max, MAX_RETRY_DELAY].min
        rescue ArgumentError
          # Fall back to exponential backoff.
        end
      end
      [@retry_base_delay * (2**attempt), MAX_RETRY_DELAY].min
    end

    def request_raw(method, path, headers: {}, body: nil, timeout: @timeout)
      uri = resolve_uri(path)
      all_headers = { "Authorization" => @authorization }.merge(headers)
      retryable = @max_retries > 0 && (method.upcase == "GET" || all_headers.key?("Idempotency-Key"))
      max_attempts = retryable ? (@max_retries + 1) : 1
      attempt = 0
      loop do
        begin
          res = execute_http(uri, method, headers: all_headers, body: body, timeout: timeout)
          @last_idempotent_replayed = res["Idempotent-Replayed"].to_s.strip.downcase == "true"
          status = res.code.to_i
          if !retryable || status < 400 || !RETRYABLE_HTTP_STATUSES.include?(status) || attempt + 1 >= max_attempts
            return res
          end
          delay = parse_retry_after_seconds(res["Retry-After"], attempt)
          sleep(delay) if delay > 0
        rescue StandardError
          raise if !retryable || attempt + 1 >= max_attempts

          delay = parse_retry_after_seconds(nil, attempt)
          sleep(delay) if delay > 0
        end
        attempt += 1
      end
    end

    def execute_http(uri, method, headers:, body:, timeout:)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = (uri.scheme == "https")
      http.open_timeout = timeout
      http.read_timeout = timeout
      req = build_http_request(uri, method, headers, body)
      http.request(req)
    end

    def execute_http_stream(uri, method, headers:, timeout:)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = (uri.scheme == "https")
      http.open_timeout = timeout
      http.read_timeout = timeout
      req = build_http_request(uri, method, headers, nil)
      http.request(req) do |res|
        if res.code.to_i >= 400
          err_body = +"".b
          res.read_body { |chunk| err_body << chunk.b }
          raise ApiError.new(res.code.to_i, try_parse_json_object(err_body))
        end
        res.read_body { |chunk| yield chunk.b }
      end
    end

    def build_http_request(uri, method, headers, body)
      req_class = case method.upcase
                  when "GET" then Net::HTTP::Get
                  when "HEAD" then Net::HTTP::Head
                  when "POST" then Net::HTTP::Post
                  when "PUT" then Net::HTTP::Put
                  when "PATCH" then Net::HTTP::Patch
                  when "DELETE" then Net::HTTP::Delete
                  else raise ArgumentError, "Unsupported HTTP method: #{method}"
                  end
      request_uri = uri.request_uri
      req = req_class.new(request_uri)
      headers.each { |k, v| req[k] = v }
      req.body = body unless body.nil?
      req
    end

    def resolve_uri(path_or_url)
      trimmed = path_or_url.to_s.strip
      if trimmed.match?(/\Ahttps?:\/\//i)
        URI.parse(trimmed)
      elsif trimmed.start_with?("//")
        URI.parse("#{@base_uri.scheme}:#{trimmed}")
      else
        prefix = trimmed.start_with?("/") ? "" : "/"
        URI.parse("#{@base_url}#{prefix}#{trimmed}")
      end
    end

    def normalize_origin(uri)
      [uri.scheme.to_s.downcase, uri.host.to_s.downcase, uri.port]
    end

    def same_origin?(uri)
      normalize_origin(uri) == @base_origin
    end

    def extract_tus_storage_key(res)
      res["EasyConvert-Storage-Key"] || res["X-Storage-Key"] || res["Storage-Key"]
    end

    def parse_json_object(body)
      return {} if body.nil? || body.strip.empty?

      parsed = JSON.parse(body)
      raise "Expected JSON object response" unless parsed.is_a?(Hash)

      parsed
    end

    def try_parse_json_object(body)
      return nil if body.nil? || body.strip.empty?

      parsed = JSON.parse(body)
      parsed.is_a?(Hash) ? parsed : nil
    rescue JSON::ParserError
      nil
    end

    def raise_api_error(res)
      raise ApiError.new(res.code.to_i, try_parse_json_object(res.body))
    end

    def validate_multipart_part_size!(value, label)
      raise ArgumentError, "Invalid multipart #{label}: #{value.inspect}" unless value.is_a?(Integer) && value > 0

      value
    end

    def resolve_total_parts!(declared, part_list_len)
      if part_list_len > MAX_MULTIPART_PARTS
        raise "Multipart upload initialization returned #{part_list_len} parts, exceeding cap #{MAX_MULTIPART_PARTS}"
      end
      return nil if declared.nil?

      unless declared.is_a?(Integer) && declared >= 1 && declared <= MAX_MULTIPART_PARTS
        raise "Invalid multipart totalParts: #{declared.inspect}"
      end

      declared
    end

    def normalize_presign_expiry_ms(expires_at)
      return nil unless expires_at.is_a?(Numeric) && expires_at.to_f.finite?
      return 0.0 if expires_at <= 0

      val = expires_at.to_f
      val < EXPIRY_SECONDS_THRESHOLD ? (val * 1000.0) : val
    end

    def presign_expired?(expires_at_ms)
      return false if expires_at_ms.nil?

      (Time.now.to_f * 1000.0) >= (expires_at_ms - PRESIGN_EXPIRY_LEEWAY_MS)
    end

    def collect_pregenerated_parts!(raw_parts, declared_total_parts)
      out = {}
      raw_parts.each do |entry|
        raise "Invalid multipart part entry" unless entry.is_a?(Hash)

        p_num = entry["partNumber"]
        unless p_num.is_a?(Integer) && p_num >= 1 && p_num <= MAX_MULTIPART_PARTS
          raise "Invalid multipart partNumber: #{p_num.inspect}"
        end
        if !declared_total_parts.nil? && p_num > declared_total_parts
          raise "Multipart partNumber #{p_num} exceeds totalParts #{declared_total_parts}"
        end
        raise "Duplicate multipart partNumber: #{p_num}" if out.key?(p_num)

        raw_url = entry.key?("uploadUrl") ? entry["uploadUrl"] : entry["url"]
        if !raw_url.nil? && !raw_url.is_a?(String)
          raise "Invalid upload URL for multipart part #{p_num}"
        end
        out[p_num] = {
          url: raw_url,
          expires_at_ms: normalize_presign_expiry_ms(entry["expiresAt"])
        }
      end
      if declared_total_parts.nil?
        (1..raw_parts.length).each do |expected|
          unless out.key?(expected)
            raise "Multipart parts list is missing contiguous partNumber #{expected}"
          end
        end
      end
      out
    end
  end
end
