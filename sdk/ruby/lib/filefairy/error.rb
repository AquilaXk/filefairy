# frozen_string_literal: true

module FileFairy
  # Raised when the FileFairy API responds with an HTTP 4xx or 5xx status.
  class ApiError < StandardError
    attr_reader :status, :problem

    def initialize(status, problem = nil)
      @status = status
      @problem = problem
      detail = nil
      if problem.is_a?(Hash)
        detail = problem["detail"] if problem["detail"].is_a?(String) && !problem["detail"].empty?
        detail ||= problem["title"] if problem["title"].is_a?(String) && !problem["title"].empty?
      end
      super("FileFairy API error (#{status}): #{detail || 'request failed'}")
    end
  end
end
