package com.wjx871.population.faceauth;

import com.wjx871.population.common.ApiResponse;
import jakarta.validation.ConstraintViolationException;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.multipart.MultipartException;

@Order(Ordered.HIGHEST_PRECEDENCE)
@RestControllerAdvice(basePackageClasses = FaceAuthExceptionHandler.class)
public class FaceAuthExceptionHandler {
    private static final Logger LOG = LogManager.getLogger(FaceAuthExceptionHandler.class);

    @ExceptionHandler(FaceAuthException.class)
    ResponseEntity<ApiResponse<FaceError>> handleFaceAuth(FaceAuthException exception) {
        return response(exception.code(), exception.retryAfterSeconds());
    }

    @ExceptionHandler({HttpMessageNotReadableException.class, MethodArgumentNotValidException.class,
            ConstraintViolationException.class, HandlerMethodValidationException.class,
            MissingServletRequestParameterException.class, HttpMediaTypeNotSupportedException.class,
            MultipartException.class})
    ResponseEntity<ApiResponse<FaceError>> handleInvalidRequest() {
        return response(FaceErrorCode.INVALID_REQUEST, null);
    }

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ResponseEntity<ApiResponse<FaceError>> handleSizeLimit() {
        return response(FaceErrorCode.PAYLOAD_TOO_LARGE, null);
    }

    @ExceptionHandler(AccessDeniedException.class)
    ResponseEntity<ApiResponse<FaceError>> handleForbidden() {
        return response(FaceErrorCode.FACE_FORBIDDEN, null);
    }

    @ExceptionHandler(Exception.class)
    ResponseEntity<ApiResponse<FaceError>> handleUnexpected(Exception exception) {
        LOG.error("Unexpected face-auth request failure: type={}", exception.getClass().getSimpleName());
        return response(FaceErrorCode.INTERNAL_ERROR, null);
    }

    private static ResponseEntity<ApiResponse<FaceError>> response(FaceErrorCode code, Long retryAfterSeconds) {
        var response = ResponseEntity.status(code.status());
        if (retryAfterSeconds != null) {
            response.header(HttpHeaders.RETRY_AFTER, retryAfterSeconds.toString());
        }
        return response.body(new ApiResponse<>(code.status().value(), code.message(),
                new FaceError(code.name(), retryAfterSeconds), System.currentTimeMillis()));
    }
}
