# frozen_string_literal: true

require "base64"
require "cgi"
require "json"
require "openssl"
require "uri"

module FileFairy
  # Local HMAC-SHA256 Signed URL signing and webhook signature verification.
  module Crypto
    module_function

    def encode_path_segment(value)
      CGI.escape(value.to_s).gsub("+", "%20")
    end

    def secure_compare(a, b)
      return false unless a.is_a?(String) && b.is_a?(String)

      ab = a.b
      bb = b.b
      return false unless ab.bytesize == bb.bytesize

      if OpenSSL.respond_to?(:fixed_length_secure_compare)
        return OpenSSL.fixed_length_secure_compare(ab, bb)
      end

      mismatch = 0
      ab.bytes.each_with_index { |byte, idx| mismatch |= byte ^ bb.getbyte(idx) }
      mismatch.zero?
    end

    def sign_url(base_id:, secret:, job:, base_url: FileFairy::Client::DEFAULT_BASE_URL, cache_key: nil, exp: nil, inline: false)
      raise ArgumentError, "sign_url requires base_id" if base_id.nil? || base_id.to_s.empty?
      raise ArgumentError, "sign_url requires secret" if secret.nil? || secret.to_s.empty?
      raise ArgumentError, "sign_url requires job" if job.nil?

      clean_base = base_url.to_s.strip.sub(%r{/+\z}, "")
      job_json = job.is_a?(String) ? job : JSON.generate(job)
      raw_job_param = Base64.urlsafe_encode64(job_json.encode("UTF-8"), padding: false)
      norm_cache_key = (cache_key.nil? || cache_key.to_s.empty?) ? nil : cache_key.to_s
      raw_exp = (exp.nil? || exp.to_s.empty?) ? nil : exp.to_s
      if !raw_exp.nil? && !raw_exp.match?(/\A[0-9]+\z/)
        raise ArgumentError, "sign_url exp must be a non-negative Unix epoch timestamp in seconds"
      end

      canonical = if raw_exp.nil?
                    "#{base_id}\n#{raw_job_param}\n#{norm_cache_key || ''}"
                  else
                    "#{base_id}\n#{raw_job_param}\n#{norm_cache_key || ''}\n#{raw_exp}"
                  end
      signature = OpenSSL::HMAC.hexdigest("SHA256", secret.to_s, canonical)

      params = [["job", raw_job_param], ["s", signature]]
      params << ["cache_key", norm_cache_key] unless norm_cache_key.nil?
      params << ["exp", raw_exp] unless raw_exp.nil?
      params << ["inline", "1"] if inline

      url = "#{clean_base}/api/v1/signed-urls/#{encode_path_segment(base_id)}/run?#{URI.encode_www_form(params)}"
      result = { "url" => url, "baseId" => base_id.to_s, "signature" => signature }
      result["cacheKey"] = norm_cache_key unless norm_cache_key.nil?
      result["exp"] = raw_exp.to_i unless raw_exp.nil?
      result
    end

    # Verifies Standard Webhooks (`v1,<base64>`) and legacy hex HMAC-SHA256 webhook signatures.
    # For a standard `whsec_` secret the HMAC key is the base64-decoded bytes after the prefix;
    # legacy values without that encoding use their exact UTF-8 bytes.
    def verify_webhook_signature(payload, signature, timestamp, secret, tolerance_seconds: 300, delivery_id: nil, webhook_id: nil)
      return false if payload.nil? || signature.nil? || secret.nil? || secret.to_s.empty?
      return false if tolerance_seconds.to_i < 0
      return false if (Time.now.to_i - timestamp.to_i).abs > tolerance_seconds.to_i

      resolved_id = delivery_id.nil? ? webhook_id : delivery_id
      trimmed = signature.to_s.strip
      tokens = trimmed.split(/\s+/).reject(&:empty?)
      is_standard = (!resolved_id.nil? && !resolved_id.to_s.empty?) || tokens.any? { |tok| tok.start_with?("v1,") }
      key = webhook_signing_key(secret.to_s)

      if is_standard
        return false if resolved_id.nil? || resolved_id.to_s.empty?

        digest = OpenSSL::HMAC.digest("SHA256", key, "#{resolved_id}.#{timestamp}.#{payload}")
        expected_tok = "v1,#{Base64.strict_encode64(digest)}"
        matched = false
        tokens.each do |tok|
          matched = true if secure_compare(tok, expected_tok)
        end
        return matched
      end

      clean_sig = trimmed.sub(/\Asha256=/, "").strip
      expected_hex = OpenSSL::HMAC.hexdigest("SHA256", key, "#{timestamp}.#{payload}")
      secure_compare(clean_sig, expected_hex)
    end

    def webhook_signing_key(secret)
      trimmed = secret.strip
      if trimmed.start_with?("whsec_")
        encoded = trimmed.delete_prefix("whsec_")
        if !encoded.empty? && (encoded.bytesize % 4).zero? && encoded.match?(/\A[A-Za-z0-9+\/]+={0,2}\z/)
          begin
            decoded = Base64.strict_decode64(encoded)
            return decoded if decoded.bytesize >= 24 && decoded.bytesize <= 64
          rescue ArgumentError
            # Non-standard test or legacy secret: use its UTF-8 bytes.
          end
        end
      end
      secret
    end
  end
end
