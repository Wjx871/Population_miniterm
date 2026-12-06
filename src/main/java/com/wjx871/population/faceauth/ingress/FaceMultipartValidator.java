package com.wjx871.population.faceauth.ingress;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceCapturePolicy;
import com.wjx871.population.faceauth.FaceErrorCode;
import jakarta.servlet.http.HttpServletRequest;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.springframework.http.HttpHeaders;
import org.springframework.stereotype.Component;

/** Reads only bounded raw bytes in memory, preserving the order of repeated frames on the wire. */
@Component
public final class FaceMultipartValidator {
    private static final int MAX_HEADER_BYTES = 4096;
    private static final int MAX_TEXT_BYTES = 1024;
    private static final byte[] CRLF = ascii("\r\n");
    private static final byte[] HEADER_END = ascii("\r\n\r\n");
    private static final byte[] CLOSE = ascii("--");
    private static final Pattern BOUNDARY = Pattern.compile("[0-9A-Za-z'()+_,./:=? -]{1,70}");

    public Upload read(HttpServletRequest request, boolean usernameRequired, FaceCapturePolicy policy) {
        int maxRequestBytes = policy.maxRequestBytes();
        if (request.getContentLengthLong() > maxRequestBytes) {
            throw tooLarge();
        }
        var contentTypes = request.getHeaders(HttpHeaders.CONTENT_TYPE);
        if (contentTypes == null || !contentTypes.hasMoreElements()) {
            throw invalid();
        }
        var contentType = ParameterizedHeader.parse(contentTypes.nextElement());
        if (contentTypes.hasMoreElements() || !contentType.type().equals("multipart/form-data")
                || contentType.parameters().keySet().stream().anyMatch(
                        key -> !key.equals("boundary") && !key.equals("charset"))
                || (contentType.parameters().containsKey("charset")
                        && !"UTF-8".equalsIgnoreCase(contentType.parameters().get("charset")))
                || (request.getQueryString() != null && !request.getQueryString().isEmpty())
                || request.getHeader(HttpHeaders.CONTENT_ENCODING) != null) {
            throw invalid();
        }
        String boundary = contentType.parameters().get("boundary");
        if (boundary == null || !BOUNDARY.matcher(boundary).matches() || boundary.endsWith(" ")) {
            throw invalid();
        }

        byte[] body;
        try {
            body = request.getInputStream().readNBytes(maxRequestBytes + 1);
        } catch (IOException ex) {
            throw invalid();
        }
        if (body.length > maxRequestBytes) {
            throw tooLarge();
        }
        return parse(body, boundary, usernameRequired, policy);
    }

    private static Upload parse(byte[] body, String boundary, boolean usernameRequired, FaceCapturePolicy policy) {
        final byte[] first = ascii("--" + boundary + "\r\n");
        final byte[] delimiter = ascii("\r\n--" + boundary);
        if (!matches(body, 0, first)) {
            throw invalid();
        }
        String challengeId = null;
        String username = null;
        List<byte[]> frames = new ArrayList<>(policy.maxFrames());

        int partStart = first.length;
        while (true) {
            int headerEnd = find(body, partStart, Math.min(body.length, partStart + MAX_HEADER_BYTES + HEADER_END.length),
                    HEADER_END);
            if (headerEnd < 0) {
                throw body.length - partStart > MAX_HEADER_BYTES ? tooLarge() : invalid();
            }
            var headers = readPartHeaders(body, partStart, headerEnd);
            int dataStart = headerEnd + HEADER_END.length;
            int dataEnd = find(body, dataStart, body.length, delimiter);
            if (dataEnd < 0) {
                throw invalid();
            }
            int size = dataEnd - dataStart;
            switch (headers.name()) {
                case "challengeId" -> {
                    if (challengeId != null) {
                        throw invalid();
                    }
                    challengeId = readText(body, dataStart, size, headers);
                }
                case "username" -> {
                    if (!usernameRequired || username != null) {
                        throw invalid();
                    }
                    username = readText(body, dataStart, size, headers);
                }
                case "frames" -> {
                    if (frames.size() >= policy.maxFrames() || size > policy.maxFrameBytes()) {
                        throw tooLarge();
                    }
                    if (headers.filename() == null || headers.filename().isEmpty()
                            || !"image/jpeg".equalsIgnoreCase(headers.contentType())
                            || size < 3 || body[dataStart] != (byte) 0xff || body[dataStart + 1] != (byte) 0xd8
                            || body[dataStart + 2] != (byte) 0xff) {
                        throw invalid();
                    }
                    frames.add(Arrays.copyOfRange(body, dataStart, dataEnd));
                }
                default -> throw invalid();
            }
            int suffix = dataEnd + delimiter.length;
            if (matches(body, suffix, CLOSE)) {
                int end = suffix + CLOSE.length;
                if (end != body.length && (end + CRLF.length != body.length || !matches(body, end, CRLF))) {
                    throw invalid();
                }
                break;
            }
            if (!matches(body, suffix, CRLF)) {
                throw invalid();
            }
            partStart = suffix + CRLF.length;
        }
        if (challengeId == null || (usernameRequired && username == null) || frames.size() < 3) {
            throw invalid();
        }
        return new Upload(challengeId, username, List.copyOf(frames));
    }

    private static PartHeaders readPartHeaders(byte[] body, int from, int to) {
        String dispositionValue = null;
        String contentType = null;
        String headers = new String(body, from, to - from, StandardCharsets.ISO_8859_1);
        for (String line : headers.split("\r\n", -1)) {
            int colon = line.indexOf(':');
            if (colon <= 0 || hasControl(line)) {
                throw invalid();
            }
            String value = line.substring(colon + 1).trim();
            if (value.isEmpty()) {
                throw invalid();
            }
            switch (line.substring(0, colon).toLowerCase(Locale.ROOT)) {
                case "content-disposition" -> {
                    if (dispositionValue != null) {
                        throw invalid();
                    }
                    dispositionValue = value;
                }
                case "content-type" -> {
                    if (contentType != null) {
                        throw invalid();
                    }
                    contentType = value;
                }
                default -> throw invalid();
            }
        }
        var disposition = ParameterizedHeader.parse(dispositionValue);
        if (!"form-data".equals(disposition.type())
                || disposition.parameters().keySet().stream().anyMatch(key -> !key.equals("name") && !key.equals("filename"))
                || !disposition.parameters().containsKey("name")) {
            throw invalid();
        }
        return new PartHeaders(disposition.parameters().get("name"), disposition.parameters().get("filename"), contentType);
    }

    private static String readText(byte[] body, int start, int size, PartHeaders headers) {
        if (headers.filename() != null) {
            throw invalid();
        }
        if (headers.contentType() != null) {
            var type = ParameterizedHeader.parse(headers.contentType());
            if (!type.type().equals("text/plain") || (!type.parameters().isEmpty()
                    && (type.parameters().size() != 1
                    || !"UTF-8".equalsIgnoreCase(type.parameters().get("charset"))))) {
                throw invalid();
            }
        }
        if (size > MAX_TEXT_BYTES) {
            throw tooLarge();
        }
        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(body, start, size)).toString();
        } catch (CharacterCodingException ex) {
            throw invalid();
        }
        if (text.trim().isEmpty() || text.isBlank() || text.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid();
        }
        return text;
    }

    private static boolean matches(byte[] body, int start, byte[] expected) {
        return start + expected.length <= body.length
                && Arrays.equals(body, start, start + expected.length, expected, 0, expected.length);
    }

    private static int find(byte[] body, int from, int to, byte[] needle) {
        for (int at = from; at <= to - needle.length; at++) {
            if (body[at] == needle[0] && matches(body, at, needle)) {
                return at;
            }
        }
        return -1;
    }

    private static byte[] ascii(String value) {
        return value.getBytes(StandardCharsets.US_ASCII);
    }

    private static boolean hasControl(String value) {
        return value.chars().anyMatch(c -> (c < 0x20 && c != '\t') || c == 0x7f);
    }

    private static FaceAuthException invalid() {
        return new FaceAuthException(FaceErrorCode.INVALID_REQUEST);
    }

    private static FaceAuthException tooLarge() {
        return new FaceAuthException(FaceErrorCode.PAYLOAD_TOO_LARGE);
    }

    public record Upload(String challengeId, String username, List<byte[]> frames) {
        @Override
        public String toString() {
            return "FaceMultipartUpload";
        }
    }

    private record PartHeaders(String name, String filename, String contentType) {
    }

    /** Strict token/quoted parameter parser: duplicates, malformed escapes and trailing input are invalid. */
    private record ParameterizedHeader(String type, Map<String, String> parameters) {
        private static ParameterizedHeader parse(String value) {
            if (value == null || value.length() > MAX_HEADER_BYTES || hasControl(value)) {
                throw invalid();
            }
            int semicolon = value.indexOf(';');
            String type = (semicolon < 0 ? value : value.substring(0, semicolon)).trim().toLowerCase(Locale.ROOT);
            Map<String, String> parameters = new HashMap<>();
            int end = value.length();
            int at = semicolon < 0 ? end : semicolon;
            while (at < end) {
                if (value.charAt(at++) != ';') {
                    throw invalid();
                }
                at = skipWhitespace(value, at);
                int start = at;
                while (at < end && isToken(value.charAt(at))) {
                    at++;
                }
                if (at == start) {
                    throw invalid();
                }
                String key = value.substring(start, at).toLowerCase(Locale.ROOT);
                at = skipWhitespace(value, at);
                if (at == end || value.charAt(at++) != '=') {
                    throw invalid();
                }
                at = skipWhitespace(value, at);
                if (at == end) {
                    throw invalid();
                }

                String parameter;
                if (value.charAt(at) == '"') {
                    at++;
                    StringBuilder quoted = new StringBuilder();
                    boolean closed = false;
                    while (at < end) {
                        char next = value.charAt(at++);
                        if (next == '"') {
                            closed = true;
                            break;
                        }
                        if (next == '\\') {
                            if (at == end) {
                                throw invalid();
                            }
                            next = value.charAt(at++);
                        }
                        quoted.append(next);
                    }
                    if (!closed) {
                        throw invalid();
                    }
                    parameter = quoted.toString();
                } else {
                    start = at;
                    while (at < end && isToken(value.charAt(at))) {
                        at++;
                    }
                    if (at == start) {
                        throw invalid();
                    }
                    parameter = value.substring(start, at);
                }
                if (parameters.putIfAbsent(key, parameter) != null) {
                    throw invalid();
                }
                at = skipWhitespace(value, at);
            }
            return new ParameterizedHeader(type, parameters);
        }

        private static int skipWhitespace(String value, int at) {
            while (at < value.length() && (value.charAt(at) == ' ' || value.charAt(at) == '\t')) {
                at++;
            }
            return at;
        }

        private static boolean isToken(char value) {
            return (value >= 'a' && value <= 'z') || (value >= 'A' && value <= 'Z')
                    || (value >= '0' && value <= '9') || "!#$%&'*+-.^_\u0060|~".indexOf(value) >= 0;
        }
    }
}
