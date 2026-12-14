# frozen_string_literal: true

require "securerandom"

module FileFairy
  # RFC 7578 multipart/form-data encoder with binary-safe assembly and header sanitization.
  class MultipartForm
    attr_reader :boundary

    def initialize
      @boundary = "----FileFairyBoundary#{SecureRandom.hex(16)}"
      @body = +"".b
    end

    def content_type
      "multipart/form-data; boundary=#{@boundary}"
    end

    def add_text(name, value)
      return self if value.nil?

      @body << "--#{@boundary}\r\n".b
      @body << "Content-Disposition: form-data; name=\"#{sanitize_param(name)}\"\r\n\r\n".b
      @body << value.to_s.encode("UTF-8").b
      @body << "\r\n".b
      self
    end

    def add_file(name, filename, data, content_type = "application/octet-stream")
      safe_name = sanitize_param(name)
      safe_file = sanitize_param((filename.nil? || filename.to_s.empty?) ? "upload.bin" : filename.to_s)
      safe_mime = sanitize_header((content_type.nil? || content_type.to_s.empty?) ? "application/octet-stream" : content_type.to_s)
      raw_bytes = data.respond_to?(:read) ? data.read.b : data.to_s.b

      @body << "--#{@boundary}\r\n".b
      @body << "Content-Disposition: form-data; name=\"#{safe_name}\"; filename=\"#{safe_file}\"\r\n".b
      @body << "Content-Type: #{safe_mime}\r\n\r\n".b
      @body << raw_bytes
      @body << "\r\n".b
      self
    end

    def to_s
      (@body + "--#{@boundary}--\r\n".b)
    end

    private

    def sanitize_param(value)
      value.to_s.gsub(/[\r\n]/, "").gsub("\\", "\\\\").gsub('"', '\\"')
    end

    def sanitize_header(value)
      value.to_s.gsub(/[\r\n]/, "")
    end
  end
end
