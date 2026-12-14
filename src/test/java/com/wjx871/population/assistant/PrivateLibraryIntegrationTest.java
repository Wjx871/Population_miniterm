package com.wjx871.population.assistant;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpServer;
import com.wjx871.population.auth.AuthService;
import com.wjx871.population.common.BusinessException;
import com.wjx871.population.security.JwtService;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentLinkedQueue;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest
@AutoConfigureMockMvc
class PrivateLibraryIntegrationTest {
    private static final String API = "/api/assistant/library";
    private static final String ID = "ab12".repeat(8);
    private static final String PROVIDER = "eabc".repeat(16);
    private static final String DOCUMENT = "/documents/" + ID;
    private static final String EXTRACTION = DOCUMENT + "/extraction/";
    private static final String KEY = "test-only-private-library-key-" + "x".repeat(12);
    private static final byte[] TEXT = "办理人才入户需提交申请表。".getBytes(StandardCharsets.UTF_8);
    private static HttpServer server;
    @Autowired MockMvc mvc;
    @Autowired AuthService auth;
    @Autowired JwtService jwt;
    @Autowired ObjectMapper mapper;
    private final ConcurrentLinkedQueue<Call> calls = new ConcurrentLinkedQueue<>();
    private volatile int responseStatus = 200;
    private volatile String json = "{}";

    record Call(String path, String method, String owner, String key, String bearer, JsonNode body) {}

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.start();
        registry.add("policy.library.url", () -> "http://127.0.0.1:" + server.getAddress().getPort());
        registry.add("policy.rag.service-key", () -> KEY);
    }

    @BeforeEach
    void stub() {
        server.createContext("/", exchange -> {
            var headers = exchange.getRequestHeaders();
            String path = exchange.getRequestURI().toString();
            calls.add(new Call(path, exchange.getRequestMethod(), headers.getFirst("X-Library-Owner"),
                    headers.getFirst("X-AI-Service-Key"), headers.getFirst("Authorization"),
                    mapper.readTree(exchange.getRequestBody())));
            byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
            if (responseStatus == 307) exchange.getResponseHeaders().set("Location", "/other");
            if (path.endsWith("/download") && responseStatus == 200) {
                exchange.getResponseHeaders().set("Content-Disposition", "attachment; filename*=UTF-8''%E7%94%B3%E8%AF%B7.txt");
                bytes = TEXT;
            }
            exchange.sendResponseHeaders(responseStatus, bytes.length);
            try (var out = exchange.getResponseBody()) { out.write(bytes); }
        });
    }

    @AfterEach
    void teardown() {
        SecurityContextHolder.clearContext();
        server.removeContext("/");
    }

    @AfterAll
    static void stop() { server.stop(0); }

    private String token(String username) {
        return "Bearer " + jwt.createToken(auth.loadUser(username));
    }

    private Call check(String username, String method, String path) {
        var call = calls.remove();
        assertThat(call.method()).isEqualTo(method);
        assertThat(call.path()).isEqualTo("/internal/library" + path);
        assertThat(call.owner()).isEqualTo(auth.loadUser(username).userId().toString());
        assertThat(call.key()).isEqualTo(KEY);
        assertThat(call.bearer()).isNull();
        return call;
    }

    @Test
    void listAndQueryAlwaysUseTheAuthenticatedOwner() throws Exception {
        mvc.perform(get(API + "/documents")).andExpect(status().isUnauthorized());
        assertThat(calls).isEmpty();
        json = "[{\"id\":\"" + ID + "\"}]";
        mvc.perform(get(API + "/documents?owner=999").header("Authorization", token("admin"))
                        .header("X-Library-Owner", "999").header("X-AI-Service-Key", "spoofed"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data[0].id").value(ID))
                .andExpect(header().string("Cache-Control", "no-store"));
        check("admin", "GET", "/documents");

        json = "{\"answer\":\"ok\"}";
        mvc.perform(post(API + "/query").header("Authorization", token("household"))
                        .header("X-Library-Owner", "999").contentType(MediaType.APPLICATION_JSON)
                        .content("{\"question\":\"材料有哪些？\",\"retrievalMode\":\"GRAPH_RAG\",\"documentId\":\""
                                + ID + "\",\"owner\":999}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.answer").value("ok"));
        var query = check("household", "POST", "/query").body();
        assertThat(query.has("owner")).isFalse();
        assertThat(query.path("documentId").asText()).isEqualTo(ID);
        assertThat(query.path("retrievalMode").asText()).isEqualTo("GRAPH_RAG");
        assertThat(query.path("strategy").textValue()).isEqualTo("HYBRID");
        assertThat(query.get("allowRemote").booleanValue()).isFalse();
        assertThat(query.has("version")).isFalse();
        assertThat(query.has("providerId")).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"LEXICAL", "HYBRID"})
    void localQueryCanSearchAllDocumentsWithoutSendingNulls(String strategy) throws Exception {
        var body = mapper.createObjectNode().put("question", "如何办理？").put("retrievalMode", "RAG")
                .put("strategy", strategy).putNull("documentId").putNull("version").putNull("providerId");
        mvc.perform(post(API + "/query").header("Authorization", token("admin"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isOk());
        var query = check("admin", "POST", "/query").body();
        assertThat(query.get("strategy").textValue()).isEqualTo(strategy);
        assertThat(query.get("allowRemote").booleanValue()).isFalse();
        assertThat(query.has("documentId")).isFalse();
        assertThat(query.has("version")).isFalse();
        assertThat(query.has("providerId")).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"RAG", "GRAPH_RAG"})
    void remoteQueryBindsOneDocumentVersionAndUsesTheAuthenticatedOwner(String mode) throws Exception {
        var body = mapper.createObjectNode().put("question", "需要哪些材料？").put("retrievalMode", mode)
                .put("documentId", ID).put("version", 2).put("strategy", "REMOTE").put("allowRemote", true)
                .put("providerId", PROVIDER);
        mvc.perform(post(API + "/query?owner=999&version=3").header("Authorization", token("household"))
                        .header("X-Library-Owner", "999").header("X-AI-Service-Key", "spoofed")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(mapper.writeValueAsBytes(body.deepCopy().put("owner", 999).put("url", "unused"))))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"));
        assertThat(check("household", "POST", "/query").body()).isEqualTo(body);
        responseStatus = 409;
        json = "{\"detail\":\"文档已更新，请重新确认\"}";
        mvc.perform(post(API + "/query").header("Authorization", token("household"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.message").value("文档已更新，请重新确认"));
        check("household", "POST", "/query");
        assertThat(calls).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"strategy\":\"UNKNOWN\",\"allowRemote\":false}",
            "{\"strategy\":\"LEXICAL\"}", "{\"strategy\":\"HYBRID\"}", "{\"strategy\":null}",
            "{\"allowRemote\":false}", "{\"allowRemote\":null}", "{\"allowRemote\":1}", "{\"allowRemote\":\"true\"}",
            "{\"documentId\":null}", "{\"documentId\":\"\"}", "{\"documentId\":12345678901234567890123456789012}",
            "{\"version\":null}", "{\"version\":0}", "{\"version\":-1}", "{\"version\":2.5}", "{\"version\":\"2\"}",
            "{\"version\":2147483648}", "{\"strategy\":\"HYBRID\",\"allowRemote\":false}",
            "{\"providerId\":null}", "{\"providerId\":\"abcd\"}",
            "{\"providerId\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\"}",
            "{\"providerId\":1234567890123456789012345678901234567890123456789012345678901234}"
    })
    void rejectsInvalidStrategyOrConsentBeforeContactingService(String changes) throws Exception {
        var body = mapper.createObjectNode().put("question", "材料").put("retrievalMode", "RAG")
                .put("strategy", "REMOTE").put("allowRemote", true).put("version", 2).put("documentId", ID)
                .put("providerId", PROVIDER);
        mapper.readTree(changes).properties().forEach(field -> body.set(field.getKey(), field.getValue()));
        mvc.perform(post(API + "/query?allowRemote=true").header("Authorization", token("admin"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        assertThat(calls).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {"strategy", "allowRemote", "documentId", "version", "providerId"})
    void missingRemoteParameterCannotBeSuppliedByHeaderOrQuery(String field) throws Exception {
        var body = mapper.createObjectNode().put("question", "材料").put("retrievalMode", "RAG")
                .put("strategy", "REMOTE").put("allowRemote", true).put("version", 2).put("documentId", ID)
                .put("providerId", PROVIDER);
        String value = body.remove(field).asText();
        mvc.perform(post(API + "/query").header("Authorization", token("admin"))
                        .header(field, value).queryParam(field, value)
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        assertThat(calls).isEmpty();
    }

    @Test
    void uploadReplaceRetryGraphDownloadAndDeleteAreScoped() throws Exception {
        String token = token("admin");
        var file = new MockMultipartFile("file", "申请.txt", "text/plain", TEXT);
        mvc.perform(multipart(API + "/documents").file(file).header("Authorization", token))
                .andExpect(status().isOk());
        var upload = check("admin", "POST", "/documents").body();
        assertThat(upload.path("name").asText()).isEqualTo("申请.txt");
        assertThat(upload.path("contentBase64").binaryValue()).isEqualTo(TEXT);

        mvc.perform(multipart(HttpMethod.PUT, API + DOCUMENT).file(file).header("Authorization", token))
                .andExpect(status().isOk());
        assertThat(check("admin", "PUT", DOCUMENT).body()).isEqualTo(upload);
        mvc.perform(post(API + DOCUMENT + "/retry").header("Authorization", token))
                .andExpect(status().isOk());
        check("admin", "POST", DOCUMENT + "/retry");
        mvc.perform(get(API + DOCUMENT + "/graph").header("Authorization", token))
                .andExpect(status().isOk());
        check("admin", "GET", DOCUMENT + "/graph");
        json = """
                {"version":2,"remoteRetrieval":{"host":"api.siliconflow.cn","embedding":"BAAI/bge-m3",
                    "reranker":"BAAI/bge-reranker-v2-m3","providerId":"%s"}}
                """.formatted(PROVIDER);
        mvc.perform(get(API + DOCUMENT + "/graph?segment=5&version=2").header("Authorization", token))
                .andExpect(status().isOk()).andExpect(jsonPath("$.data.version").value(2))
                .andExpect(jsonPath("$.data.remoteRetrieval.host").value("api.siliconflow.cn"))
                .andExpect(jsonPath("$.data.remoteRetrieval.providerId").value(PROVIDER))
                .andExpect(jsonPath("$.data.remoteRetrieval.embedding").value("BAAI/bge-m3"))
                .andExpect(jsonPath("$.data.remoteRetrieval.reranker").value("BAAI/bge-reranker-v2-m3"));
        check("admin", "GET", DOCUMENT + "/graph?segment=5&version=2");
        mvc.perform(get(API + DOCUMENT + "/graph?segment=301").header("Authorization", token))
                .andExpect(status().isBadRequest());
        var downloaded = mvc.perform(get(API + DOCUMENT + "/download").header("Authorization", token))
                .andExpect(status().isOk()).andExpect(content().bytes(TEXT))
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andReturn().getResponse();
        assertThat(ContentDisposition.parse(downloaded.getHeader(HttpHeaders.CONTENT_DISPOSITION)).getFilename())
                .isEqualTo("申请.txt");
        check("admin", "GET", DOCUMENT + "/download");
        mvc.perform(delete(API + DOCUMENT).header("Authorization", token)).andExpect(status().isOk());
        check("admin", "DELETE", DOCUMENT);
    }

    @Test
    void rejectsMissingAndOversizedFilesAndInvalidIdsBeforeSending() throws Exception {
        String token = token("admin");
        mvc.perform(multipart(API + "/documents").header("Authorization", token)).andExpect(status().isBadRequest());
        mvc.perform(multipart(API + "/documents").file(new MockMultipartFile("file", "a.pdf", "application/pdf",
                        new byte[PrivateLibraryClient.MAX_BYTES + 1])).header("Authorization", token))
                .andExpect(status().isPayloadTooLarge());
        mvc.perform(get(API + "/documents/bad/graph").header("Authorization", token)).andExpect(status().isBadRequest());
        mvc.perform(post(API + "/query").header("Authorization", token).contentType(MediaType.APPLICATION_JSON)
                        .content("{\"question\":\"材料\",\"documentId\":\"bad\",\"retrievalMode\":\"RAG\"}"))
                .andExpect(status().isBadRequest());
        assertThat(calls).isEmpty();
    }

    private ObjectNode extractionBody(String operation) {
        ObjectNode body = mapper.createObjectNode().put("version", 2);
        if (operation.equals("model") || operation.equals("collaborate")) {
            body.put("ordinal", 300).put("allowRemote", true).put("providerId", PROVIDER);
        } else if (operation.equals("review")) {
            var ids = body.put("decision", "ACCEPT").putArray("ids");
            for (int i = 0; i < 50; i++) ids.add("%032x".formatted(i));
        }
        return body;
    }

    @ParameterizedTest
    @ValueSource(strings = {"scan", "model", "collaborate", "review"})
    void extractionForwardsExactPayloadWithAuthenticatedOwnerOnly(String operation) throws Exception {
        String path = EXTRACTION + operation;
        var body = mapper.writeValueAsBytes(extractionBody(operation));
        mvc.perform(post(API + path).contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isUnauthorized());
        assertThat(calls).isEmpty();
        json = "{\"version\":2,\"candidates\":[]}";
        mvc.perform(post(API + path + "?owner=999&version=8").header("Authorization", token("household"))
                        .header("X-Library-Owner", "999").header("X-AI-Service-Key", "spoofed")
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.data.version").value(2)).andExpect(jsonPath("$.data.candidates").isArray());
        assertThat(check("household", "POST", path).body()).isEqualTo(mapper.readTree(body));
        responseStatus = 409;
        json = "{\"detail\":\"请重新选择文档版本\"}";
        mvc.perform(post(API + path).header("Authorization", token("household"))
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.message").value("请重新选择文档版本"));
        check("household", "POST", path);
        assertThat(calls).isEmpty();
    }

    private void rejectedExtraction(String operation, ObjectNode body) throws Exception {
        mvc.perform(post(API + EXTRACTION + operation).header("Authorization", token("admin"))
                        .header("allowRemote", "true").queryParam("version", "2").queryParam("allowRemote", "true")
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        assertThat(calls).isEmpty();
    }

    @ParameterizedTest
    @ValueSource(strings = {"scan", "model", "collaborate", "review"})
    void extractionRejectsInvalidScopeAndUnexpectedFields(String operation) throws Exception {
        var body = extractionBody(operation);
        mvc.perform(post(API + "/documents/bad/extraction/" + operation).header("Authorization", token("admin"))
                        .contentType(MediaType.APPLICATION_JSON).content(mapper.writeValueAsBytes(body)))
                .andExpect(status().isBadRequest());
        rejectedExtraction(operation, body.deepCopy().put("owner", 999));
        for (var name : body.properties()) {
            var missing = body.deepCopy();
            missing.remove(name.getKey());
            rejectedExtraction(operation, missing);
            rejectedExtraction(operation, missing.put("unrelated", "x"));
        }
        for (var value : mapper.readTree("[null,0,-1,2.5,2147483648,\"2\",true]")) {
            rejectedExtraction(operation, body.deepCopy().set("version", value));
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"model", "collaborate"})
    void modelRequiresStrictSingleSegmentConsent(String operation) throws Exception {
        var body = extractionBody(operation);
        for (var value : mapper.readTree("[null,false,1,\"true\"]")) {
            rejectedExtraction(operation, body.deepCopy().set("allowRemote", value));
        }
        for (var value : mapper.readTree("[null,0,-1,301,1.5,2147483648,\"1\",true]")) {
            rejectedExtraction(operation, body.deepCopy().set("ordinal", value));
        }
        rejectedExtraction(operation, body.deepCopy().put("providerId", PROVIDER.toUpperCase()));
        rejectedExtraction(operation, body.deepCopy().put("providerId", "123"));
        rejectedExtraction(operation, body.deepCopy().put("providerId", 123));
    }

    @Test
    void reviewRequiresUniqueBoundedIdsAndKnownDecision() throws Exception {
        var body = extractionBody("review");
        var tooMany = body.deepCopy();
        tooMany.withArray("ids").add(ID);
        rejectedExtraction("review", tooMany);
        for (var ids : mapper.readTree("[null,[],[\"bad\"],[null],[123],\"text\"]")) {
            rejectedExtraction("review", body.deepCopy().set("ids", ids));
        }
        var duplicate = mapper.createArrayNode().add(ID).add(ID);
        rejectedExtraction("review", body.deepCopy().set("ids", duplicate));
        rejectedExtraction("review", body.deepCopy().put("decision", "APPROVE"));
        rejectedExtraction("review", body.deepCopy().put("decision", 1));
    }

    @ParameterizedTest
    @ValueSource(strings = {"../申请.txt", "子文件夹\\申请.txt", "a.txt.exe", "a\rb.pdf", "文档.doc"})
    void invalidFilenameDoesNotReachTheService(String name) throws Exception {
        mvc.perform(multipart(API + "/documents").file(new MockMultipartFile("file", name, "text/plain", TEXT))
                        .header("Authorization", token("admin"))).andExpect(status().isBadRequest());
        assertThat(calls).isEmpty();
    }

    @Test
    void unauthorizedDownloadDoesNotReturnFileOrInternalErrorDetails() throws Exception {
        responseStatus = 404;
        json = "{\"detail\":\"私有文件名\"}";
        mvc.perform(get(API + DOCUMENT + "/download").header("Authorization", token("household"))
                        .header("X-Library-Owner", "3")).andExpect(status().isNotFound())
                .andExpect(jsonPath("$.message").value("文件不存在或无权访问"));
        check("household", "GET", DOCUMENT + "/download");
    }

    @Test
    void onlyExpectedClientErrorsPropagateAndRedirectIsNotFollowed() throws Exception {
        String token = token("admin");
        responseStatus = 409;
        json = "{\"detail\":\"文件正在处理中\"}";
        mvc.perform(post(API + DOCUMENT + "/retry").header("Authorization", token))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.message").value("文件正在处理中"));
        responseStatus = 422;
        json = "{\"detail\":[{\"input\":\"secret\"}]}";
        mvc.perform(get(API + "/documents").header("Authorization", token))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.message").value("私库请求未完成，请检查文件或查询条件"));
        responseStatus = 307;
        mvc.perform(get(API + "/documents").header("Authorization", token))
                .andExpect(status().isServiceUnavailable());
        assertThat(calls).hasSize(3);
    }

    @ParameterizedTest
    @ValueSource(strings = {"http://127.0.0.1.invalid:8091", "http://localhost:80@invalid", "http://127.0.0.1:21892/api",
            "https://invalid", "http://127.0.0.1:99999", "http://localhost:8080?other"})
    void refusesNonLoopbackAndMalformedEndpoints(String url) {
        var user = auth.loadUser("admin");
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(
                user, null, user.getAuthorities()));
        var client = new PrivateLibraryClient(mapper, url, KEY);
        assertThatThrownBy(() -> client.json("GET", "/documents", null))
                .isInstanceOfSatisfying(BusinessException.class, ex -> assertThat(ex.getStatus())
                        .isEqualTo(HttpStatus.SERVICE_UNAVAILABLE));
    }
}
