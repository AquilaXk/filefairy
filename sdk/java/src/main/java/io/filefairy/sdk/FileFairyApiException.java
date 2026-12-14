package io.filefairy.sdk;

import java.util.Collections;
import java.util.Map;

/**
 * Exception thrown when the FileFairy API responds with an HTTP error status (4xx or 5xx).
 */
public final class FileFairyApiException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    private final int status;
    private final transient Map<String, Object> problem;

    public FileFairyApiException(int status, Map<String, Object> problem) {
        super(formatMessage(status, problem));
        this.status = status;
        this.problem = problem == null ? null : Collections.unmodifiableMap(problem);
    }

    public int getStatus() {
        return status;
    }

    public Map<String, Object> getProblem() {
        return problem;
    }

    private static String formatMessage(int status, Map<String, Object> problem) {
        String detail = null;
        if (problem != null) {
            Object rawDetail = problem.get("detail");
            if (rawDetail instanceof String && !((String) rawDetail).isEmpty()) {
                detail = (String) rawDetail;
            } else {
                Object rawTitle = problem.get("title");
                if (rawTitle instanceof String && !((String) rawTitle).isEmpty()) {
                    detail = (String) rawTitle;
                }
            }
        }
        return "FileFairy API error (" + status + "): " + (detail != null ? detail : "request failed");
    }
}
