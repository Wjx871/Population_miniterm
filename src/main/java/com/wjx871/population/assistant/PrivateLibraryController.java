package com.wjx871.population.assistant;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.JsonNode;
import com.wjx871.population.common.ApiResponse;
import com.wjx871.population.common.BusinessException;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestPart;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

@RestController
@RequestMapping("/api/assistant/library")
@RequiredArgsConstructor
@PreAuthorize("hasAuthority('population:view')")
public class PrivateLibraryController {
    private static final String DOCUMENT_ID = "[0-9a-f]{32}";
    private static final String DOCUMENTS = "/documents";
    private static final String EXTRACTION = DOCUMENTS + "/{id}/extraction";
    private static final Set<String> DECISIONS = Set.of("ACCEPT", "REJECT", "RESET");
    private final PrivateLibraryClient client;

    @GetMapping(DOCUMENTS)
    public ResponseEntity<ApiResponse<JsonNode>> list() {
        return result(client.json("GET", DOCUMENTS, null));
    }

    @PostMapping(value = DOCUMENTS, consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ResponseEntity<ApiResponse<JsonNode>> upload(@RequestPart(value = "file", required = false) MultipartFile file) {
        return result(client.json("POST", DOCUMENTS, payload(file)));
    }

    @PutMapping(value = DOCUMENTS + "/{id}", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ResponseEntity<ApiResponse<JsonNode>> replace(@PathVariable String id,
            @RequestPart(value = "file", required = false) MultipartFile file) {
        return result(client.json("PUT", document(id), payload(file)));
    }

    @DeleteMapping(DOCUMENTS + "/{id}")
    public ResponseEntity<ApiResponse<JsonNode>> delete(@PathVariable String id) {
        return result(client.json("DELETE", document(id), null));
    }

    @PostMapping(DOCUMENTS + "/{id}/retry")
    public ResponseEntity<ApiResponse<JsonNode>> retry(@PathVariable String id) {
        return result(client.json("POST", document(id) + "/retry", null));
    }

    // 检查原始 JSON 类型，避免自动转换版本、授权或候选编号。只转发每个操作允许的字段。
    private static boolean positiveInteger(JsonNode value) {
        return value.isIntegralNumber() && value.canConvertToInt() && value.intValue() > 0;
    }

    private static void requireVersion(JsonNode body, int fields) {
        if (!body.isObject() || body.size() != fields || !positiveInteger(body.path("version"))) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请确认抽取参数和文档版本");
        }
    }

    @PostMapping(EXTRACTION + "/scan")
    public ResponseEntity<ApiResponse<JsonNode>> scan(@PathVariable String id, @RequestBody JsonNode body) {
        requireVersion(body, 1);
        return result(client.json("POST", document(id) + "/extraction/scan", body));
    }

    private static void requireModelRequest(JsonNode body) {
        requireVersion(body, 4);
        JsonNode ordinal = body.path("ordinal");
        JsonNode consent = body.path("allowRemote");
        JsonNode provider = body.path("providerId");
        if (!positiveInteger(ordinal) || ordinal.intValue() > 300 || !consent.isBoolean() || !consent.booleanValue()
                || !provider.isTextual() || !provider.textValue().matches("[0-9a-f]{64}")) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请确认本次抽取的片段、模型服务和远程授权");
        }
    }

    @PostMapping(EXTRACTION + "/model")
    public ResponseEntity<ApiResponse<JsonNode>> analyze(@PathVariable String id, @RequestBody JsonNode body) {
        requireModelRequest(body);
        return result(client.json("POST", document(id) + "/extraction/model", body));
    }

    @PostMapping(EXTRACTION + "/collaborate")
    public ResponseEntity<ApiResponse<JsonNode>> collaborate(@PathVariable String id, @RequestBody JsonNode body) {
        requireModelRequest(body);
        return result(client.json("POST", document(id) + "/extraction/collaborate", body));
    }

    @PostMapping(EXTRACTION + "/review")
    public ResponseEntity<ApiResponse<JsonNode>> review(@PathVariable String id, @RequestBody JsonNode body) {
        requireVersion(body, 3);
        JsonNode ids = body.path("ids");
        JsonNode decision = body.path("decision");
        if (!ids.isArray() || ids.isEmpty() || ids.size() > 50
                || !decision.isTextual() || !DECISIONS.contains(decision.textValue())) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择审核操作和 1 至 50 条候选关系");
        }
        var seen = new HashSet<String>();
        for (JsonNode item : ids) {
            if (!item.isTextual() || !item.textValue().matches(DOCUMENT_ID) || !seen.add(item.textValue())) {
                throw new BusinessException(HttpStatus.BAD_REQUEST, "候选关系编号无效或重复");
            }
        }
        return result(client.json("POST", document(id) + "/extraction/review", body));
    }

    @GetMapping(DOCUMENTS + "/{id}/graph")
    public ResponseEntity<ApiResponse<JsonNode>> graph(@PathVariable String id,
            @RequestParam(required = false) Integer segment, @RequestParam(required = false) Integer version) {
        if ((segment != null && (segment < 1 || segment > 300)) || (version != null && version < 1)) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "片段编号或文档版本不正确");
        }
        String path = document(id) + "/graph";
        if (segment != null) path += "?segment=" + segment;
        if (version != null) path += (segment == null ? "?" : "&") + "version=" + version;
        return result(client.json("GET", path, null));
    }

    @GetMapping(DOCUMENTS + "/{id}/download")
    public ResponseEntity<byte[]> download(@PathVariable String id) {
        var file = client.download(document(id) + "/download");
        String name = validName(file.name()) ? file.name() : id + ".bin";
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment()
                        .filename(name, StandardCharsets.UTF_8).build().toString())
                .header("X-Content-Type-Options", "nosniff")
                .body(file.bytes());
    }

    @PostMapping("/query")
    public ResponseEntity<ApiResponse<JsonNode>> query(@Valid @RequestBody Query request) {
        boolean remote = "REMOTE".equals(request.strategy());
        if (remote != request.allowRemote() || remote != (request.providerId() != null)
                || (remote && request.version() == null)) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "远程检索须确认文档版本、检索服务并明确授权本次请求");
        }
        if (request.version() != null && request.documentId() == null) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "指定版本时须选择单份文档");
        }
        return result(client.json("POST", "/query", request));
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Query(@NotBlank @Size(max = 500) String question,
                        @Pattern(regexp = DOCUMENT_ID) String documentId,
                        @NotBlank @Pattern(regexp = "RAG|GRAPH_RAG") String retrievalMode,
                        @NotBlank @Pattern(regexp = "LEXICAL|HYBRID|REMOTE") String strategy,
                        boolean allowRemote, Integer version, @Pattern(regexp = "[0-9a-f]{64}") String providerId) {
        // 仅接受 JSON 布尔授权和精确的文档版本，禁止 Jackson 把字符串或小数转换成有效授权。
        @JsonCreator
        public static Query fromJson(@JsonProperty("question") String question,
                @JsonProperty("documentId") JsonNode documentId, @JsonProperty("retrievalMode") String retrievalMode,
                @JsonProperty("strategy") String strategy, @JsonProperty("allowRemote") JsonNode consent,
                @JsonProperty("version") JsonNode version, @JsonProperty("providerId") JsonNode providerId) {
            if (consent != null && !consent.isNull() && !consent.isBoolean()) {
                throw new IllegalArgumentException("allowRemote 必须是布尔值");
            }
            if (version != null && !version.isNull()
                    && (!version.isIntegralNumber() || !version.canConvertToInt() || version.intValue() < 1)) {
                throw new IllegalArgumentException("version 必须是正整数");
            }
            return new Query(question, optionalText(documentId),
                    retrievalMode, strategy == null ? "HYBRID" : strategy, consent != null && consent.booleanValue(),
                    version == null || version.isNull() ? null : version.intValue(), optionalText(providerId));
        }

        private static String optionalText(JsonNode value) {
            if (value == null || value.isNull()) return null;
            if (!value.isTextual()) throw new IllegalArgumentException("文档与检索服务标识须为字符串");
            return value.textValue();
        }
    }

    private ResponseEntity<ApiResponse<JsonNode>> result(JsonNode value) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(ApiResponse.ok(value));
    }

    private String document(String id) {
        if (!id.matches(DOCUMENT_ID)) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "文件编号格式不正确");
        }
        return DOCUMENTS + "/" + id;
    }

    private boolean validName(String name) {
        return name != null && name.length() <= 200 && name.equals(name.strip())
                && name.matches("(?i)[^/\\\\:*?\"<>|\\p{Cc}\\p{Cf}]+\\.(pdf|docx|txt|md)");
    }

    private Map<String, Object> payload(MultipartFile file) {
        if (file == null || file.isEmpty()) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择非空文件");
        }
        if (file.getSize() > PrivateLibraryClient.MAX_BYTES) {
            throw new BusinessException(HttpStatus.PAYLOAD_TOO_LARGE, "单个文件不能超过 5 MB");
        }
        String name = file.getOriginalFilename();
        if (!validName(name)) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请使用有效的 PDF、DOCX、TXT 或 Markdown 文件名");
        }
        try {
            // Jackson 将 byte[] 直接序列化为 Base64，无需额外构造大字符串。
            return Map.of("name", name, "contentBase64", file.getBytes());
        } catch (IOException ex) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "无法读取上传的文件");
        }
    }
}
