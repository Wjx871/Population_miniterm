package com.wjx871.population.faceauth;

import com.fasterxml.jackson.annotation.JsonInclude;

@JsonInclude(JsonInclude.Include.NON_NULL)
public record FaceError(String errorCode, Long retryAfterSeconds) {
}
