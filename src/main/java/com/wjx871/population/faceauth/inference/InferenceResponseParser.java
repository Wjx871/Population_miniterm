package com.wjx871.population.faceauth.inference;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.core.json.JsonReadFeature;
import com.fasterxml.jackson.core.util.JsonRecyclerPools;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Set;

import static com.wjx871.population.faceauth.inference.HttpFaceInferenceClient.unavailable;

/** Parses the private protocol independently of the application's public JSON configuration. */
final class InferenceResponseParser {
    private static final ObjectMapper JSON = JsonMapper.builder(JsonFactory.builder()
            .disable(JsonFactory.Feature.CANONICALIZE_FIELD_NAMES)
            .disable(StreamReadFeature.INCLUDE_SOURCE_IN_LOCATION)
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .disable(JsonReadFeature.ALLOW_NON_NUMERIC_NUMBERS)
            .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(4)
                    .maxNumberLength(96).maxNameLength(64).maxStringLength(128).build())
            .recyclerPool(JsonRecyclerPools.nonRecyclingPool())
            .build())
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY, DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();
    private static final int DIMENSIONS = 128;
    private static final Set<String> QUALITY = Set.of("singleFace", "qualityGatePassed");
    private static final Set<String> LIVENESS = Set.of("activePassed", "passivePassed", "continuityPassed");

    private InferenceResponseParser() {
    }

    static boolean ready(byte[] body, int length) throws IOException {
        try (var reader = new InputStreamReader(new ByteArrayInputStream(body, 0, length),
                StandardCharsets.UTF_8.newDecoder()); JsonParser parser = JSON.createParser(reader)) {
            return parser.nextToken() == JsonToken.START_OBJECT
                    && parser.nextToken() == JsonToken.FIELD_NAME && "status".equals(parser.currentName())
                    && parser.nextToken() == JsonToken.VALUE_STRING && "READY".equals(parser.getText())
                    && parser.nextToken() == JsonToken.END_OBJECT && parser.nextToken() == null;
        }
    }

    static FaceInferenceResult parse(int http, byte[] body, int length, String requestId, int frameCount,
                                     String model, String preprocess, String policy) throws IOException {
        float[] vector = http == 200 ? new float[DIMENSIONS] : null;
        boolean transferred = false;
        try {
            try (var reader = new InputStreamReader(new ByteArrayInputStream(body, 0, length),
                    StandardCharsets.UTF_8.newDecoder()); JsonParser parser = JSON.createParser(reader)) {
                require(parser.nextToken() == JsonToken.START_OBJECT);
                if (http != 200) {
                    throw reject(parser, http, requestId);
                }
                pass(parser, requestId, frameCount, model, preprocess, policy, vector);
                require(parser.nextToken() == null);
            }
            FaceInferenceResult result = new FaceInferenceResult(model, preprocess, policy, vector);
            transferred = true;
            return result;
        } finally {
            if (!transferred && vector != null) {
                Arrays.fill(vector, 0f);
            }
        }
    }

    private static void pass(JsonParser parser, String requestId, int frameCount, String model, String preprocess,
                             String policy, float[] vector) throws IOException {
        int fields = 0;
        while (parser.nextToken() != JsonToken.END_OBJECT) {
            String field = fieldValue(parser);
            switch (field) {
                case "status" -> expectText(parser, "PASS");
                case "requestId" -> expectText(parser, requestId);
                case "modelVersion" -> expectText(parser, model);
                case "preprocessVersion" -> expectText(parser, preprocess);
                case "policyVersion" -> expectText(parser, policy);
                case "selectedFrameIndex" -> {
                    require(parser.currentToken() == JsonToken.VALUE_NUMBER_INT);
                    int index = parser.getIntValue();
                    require(index >= 0 && index < frameCount);
                }
                case "embedding" -> embedding(parser, vector);
                case "qualitySummary" -> gates(parser, QUALITY);
                case "livenessSummary" -> gates(parser, LIVENESS);
                case "elapsedMs" -> require(parser.currentToken() == JsonToken.VALUE_NUMBER_INT
                        && parser.getBigIntegerValue().signum() >= 0);
                default -> throw unavailable();
            }
            fields++;
        }
        // The parser rejects duplicates, so each allowed field must occur exactly once.
        require(fields == 10);
    }

    private static FaceAuthException reject(JsonParser parser, int http, String requestId) throws IOException {
        boolean statusSeen = false;
        boolean echoSeen = false;
        Reject reason = null;
        while (parser.nextToken() != JsonToken.END_OBJECT) {
            switch (fieldValue(parser)) {
                case "status" -> {
                    expectText(parser, "REJECT");
                    statusSeen = true;
                }
                case "requestId" -> {
                    expectText(parser, requestId);
                    echoSeen = true;
                }
                case "errorCode" -> {
                    require(parser.currentToken() == JsonToken.VALUE_STRING);
                    reason = Reject.valueOf(parser.getText());
                }
                default -> throw unavailable();
            }
        }
        require(parser.nextToken() == null && statusSeen && reason != null && reason.http == http
                && (echoSeen || http == 400 || http == 413));
        return new FaceAuthException(reason.publicCode);
    }

    private static void embedding(JsonParser parser, float[] vector) throws IOException {
        require(parser.currentToken() == JsonToken.START_ARRAY);
        double squaredNorm = 0.0;
        double storedSquaredNorm = 0.0;
        for (int index = 0; index < vector.length; index++) {
            JsonToken token = parser.nextToken();
            require(token == JsonToken.VALUE_NUMBER_INT || token == JsonToken.VALUE_NUMBER_FLOAT);
            double value = parser.getDoubleValue();
            require(Double.isFinite(value));
            squaredNorm += value * value;
            vector[index] = (float) value;
            double stored = vector[index];
            storedSquaredNorm += stored * stored;
        }
        require(parser.nextToken() == JsonToken.END_ARRAY);
        // Check both representations; encryption and later verification use the float32 vector.
        require(normalized(squaredNorm) && normalized(storedSquaredNorm));
    }

    private static boolean normalized(double squaredNorm) {
        double norm = Math.sqrt(squaredNorm);
        return norm >= 0.999 && norm <= 1.001;
    }

    private static void gates(JsonParser parser, Set<String> required) throws IOException {
        require(parser.currentToken() == JsonToken.START_OBJECT);
        int fields = 0;
        while (parser.nextToken() != JsonToken.END_OBJECT) {
            require(required.contains(fieldValue(parser)) && parser.currentToken() == JsonToken.VALUE_TRUE);
            fields++;
        }
        require(fields == required.size());
    }

    private static String fieldValue(JsonParser parser) throws IOException {
        require(parser.currentToken() == JsonToken.FIELD_NAME);
        String field = parser.currentName();
        parser.nextToken();
        return field;
    }

    private static void expectText(JsonParser parser, String expected) throws IOException {
        require(parser.currentToken() == JsonToken.VALUE_STRING && expected.equals(parser.getText()));
    }

    private static void require(boolean valid) {
        if (!valid) {
            throw unavailable();
        }
    }

    private enum Reject {
        NO_FACE(422, FaceErrorCode.NO_FACE),
        MULTI_FACE(422, FaceErrorCode.MULTI_FACE),
        LOW_QUALITY(422, FaceErrorCode.LOW_QUALITY),
        LIVENESS_FAILED(422, FaceErrorCode.LIVENESS_FAILED),
        INVALID_REQUEST(400, FaceErrorCode.INVALID_REQUEST),
        PAYLOAD_TOO_LARGE(413, FaceErrorCode.PAYLOAD_TOO_LARGE),
        VERSION_MISMATCH(409, FaceErrorCode.FACE_SERVICE_UNAVAILABLE),
        SERVICE_NOT_READY(503, FaceErrorCode.FACE_SERVICE_UNAVAILABLE),
        INTERNAL_ERROR(500, FaceErrorCode.FACE_SERVICE_UNAVAILABLE);

        private final int http;
        private final FaceErrorCode publicCode;

        Reject(int http, FaceErrorCode publicCode) {
            this.http = http;
            this.publicCode = publicCode;
        }
    }
}
