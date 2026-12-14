package com.wjx871.population.assistant;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.assistant.PolicyRagService.RetrievalMode;
import java.time.LocalDate;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestTemplate;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.*;
import static org.springframework.test.web.client.response.MockRestResponseCreators.*;

class PolicyRagServiceTest {
    private static final String GRAPH_CITATION = """
            {"index":1,"logicalPath":"qingdao-2023","title":"通知","section":"第二条第二项 · 租房落户",
             "category":"迁入","sourceType":"OFFICIAL_POLICY","sourceVersion":"青政字〔2023〕32号",
             "effectiveDate":"2023-11-07","excerpt":"青岛城镇租房落户同时要求租赁合同备案和居住登记。"}
            """.strip();
    private static final String GRAPH_PATH = """
            {"citationIndex":1,"subject":"租房落户","relation":"要求","object":"租赁合同备案",
             "quote":"租赁合同备案和居住登记"}
            """.strip();
    private static final String GRAPH_RESPONSE = """
            {"schemaVersion":"1.0","mode":"RETRIEVAL_ONLY","evidenceStatus":"CANDIDATES_ONLY",
             "retrievalEngine":"lexical+graph-memory","answer":"核对租赁合同备案和居住登记。[1]",
             "citations":[%s],"graphPaths":[%s]}
            """.formatted(GRAPH_CITATION, GRAPH_PATH);

    private PolicyRagService service;
    private MockRestServiceServer server;
    private PolicyTaskAgentService.AgentResponse baseline;

    @BeforeEach void setup() {
        service = new PolicyRagService(new ObjectMapper());
        server = MockRestServiceServer.bindTo((RestTemplate) ReflectionTestUtils.getField(service, "restTemplate")).build();
        ReflectionTestUtils.setField(service, "enabled", true);
        ReflectionTestUtils.setField(service, "baseUrl", "http://rag-test");
        ReflectionTestUtils.setField(service, "serviceKey", "test-only-key");
        baseline = new PolicyTaskAgentService.AgentResponse("MIGRATION_IN", "户籍迁入", "迁入", "旧摘要",
                List.of(), List.of(), List.of(), List.of(), List.of(),
                List.of(new PolicyTaskAgentService.AllowedAction("查看迁入", "/migrations/in")),
                "SUFFICIENT", false, List.of(), "RETRIEVAL_ONLY", .8, "base-trace");
    }

    @Test void disabledKeepsExistingBehavior() {
        ReflectionTestUtils.setField(service, "enabled", false);
        assertThat(service.enhance("迁入", null, baseline)).isSameAs(baseline);
        server.verify();
    }

    @Test void usesGeneratedAnswerAndKeepsOnlyExistingAuthorizedActions() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andExpect(method(HttpMethod.POST))
                .andExpect(header("X-AI-Service-Key", "test-only-key"))
                .andExpect(content().json("{\"question\":\"迁入\",\"topK\":4,\"history\":[]}"))
                .andExpect(jsonPath("$.retrievalMode").doesNotExist())
                .andExpect(jsonPath("$.asOf").doesNotExist())
                .andRespond(withSuccess("""
                    {"schemaVersion":"1.0","traceId":"rag-trace","mode":"AI_ASSISTED","evidenceStatus":"CANDIDATES_ONLY",
                    "answer":"按页面清单准备材料。[1]","citations":[{"index":1,"logicalPath":"migration-in-guide",
                    "title":"迁入指南","section":"材料","category":"迁入","sourceType":"PROJECT_GUIDE","sourceVersion":"V1","excerpt":"按页面清单准备材料。"}]}
                    """, MediaType.APPLICATION_JSON));
        var result = service.enhance("迁入", null, baseline);
        assertThat(result.answerSummary()).isEqualTo("按页面清单准备材料。[1]");
        assertThat(result.mode()).isEqualTo("AI_ASSISTED");
        assertThat(result.nextActions()).isEqualTo(baseline.nextActions());
        assertThat(result.citations()).hasSize(1);
        assertThat(result.graphPaths()).isEmpty();
        assertThat(result.confidence()).isZero();
        server.verify();
    }

    @Test void refusalDoesNotReuseOldCitationsOrActions() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withSuccess("""
            {"schemaVersion":"1.0","traceId":"refusal","mode":"SAFE_REFUSAL","evidenceStatus":"REFUSED",
            "answer":"不允许绕过审批。","citations":[]}
            """, MediaType.APPLICATION_JSON));
        var result = service.enhance("绕过审批", null, baseline);
        assertThat(result.mode()).isEqualTo("SAFE_REFUSAL");
        assertThat(result.answerSummary()).contains("不允许");
        assertThat(result.citations()).isEmpty();
        assertThat(result.nextActions()).isEmpty();
    }

    @Test void unavailableServiceDoesNotHideFailureWithUnscopedOldAnswer() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withServiceUnavailable());
        var result = service.enhance("迁入", null, baseline);
        assertThat(result.evidenceStatus()).isEqualTo("INSUFFICIENT");
        assertThat(result.answerSummary()).contains("暂时不可用").doesNotContain("旧摘要");
        assertThat(result.citations()).isEmpty();
    }

    @Test void invalidCitationIsRejected() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withSuccess("""
            {"schemaVersion":"1.0","mode":"AI_ASSISTED","evidenceStatus":"CANDIDATES_ONLY","answer":"无依据回答",
            "citations":[{"index":1,"logicalPath":"../../secrets","excerpt":"伪造证据"}]}
            """, MediaType.APPLICATION_JSON));
        assertThat(service.enhance("迁入", null, baseline).warnings()).contains("RAG_SERVICE_UNAVAILABLE");
    }

    @Test void returnsOfficialDocumentLinkAndEffectiveDate() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withSuccess("""
            {"schemaVersion":"1.0","mode":"RETRIEVAL_ONLY","evidenceStatus":"CANDIDATES_ONLY","answer":"按条件核对 [1]",
            "citations":[{"index":1,"logicalPath":"qingdao-2023","title":"通知","section":"第二条第二项",
            "category":"迁入","sourceType":"OFFICIAL_POLICY","sourceVersion":"青政字〔2023〕32号",
            "effectiveDate":"2023-11-07","sourceUrl":"https://www.qingdao.gov.cn/official","excerpt":"需要办理租赁备案。"}]}
            """, MediaType.APPLICATION_JSON));
        var citation = service.enhance("租房落户", null, baseline).citations().get(0);
        assertThat(citation.sourceUrl()).isEqualTo("https://www.qingdao.gov.cn/official");
        assertThat(citation.effectiveDate()).isEqualTo("2023-11-07");
    }

    @Test void statusEvidenceKeepsTheEligibilityDecisionInsufficient() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withSuccess("""
            {"schemaVersion":"1.0","mode":"RETRIEVAL_ONLY","evidenceStatus":"INSUFFICIENT","answer":"无法确认仍然有效",
            "citations":[],"scopeSource":{"title":"旧通知","sourceVersion":"鲁公通〔2021〕157号",
            "sourceUrl":"https://www.qingdao.gov.cn/official","effectiveDate":"2021-11-01","expiresOn":"2026-10-31"}}
            """, MediaType.APPLICATION_JSON));
        var result = service.enhance("旧通知还有效吗", null, baseline);
        assertThat(result.evidenceStatus()).isEqualTo("INSUFFICIENT");
        assertThat(result.citations().get(0).sourceType()).isEqualTo("POLICY_STATUS");
        assertThat(result.citations().get(0).summary()).contains("2026-10-31");
    }

    @Test void defaultModeDoesNotRequireNewRequestFields() throws Exception {
        var request = new ObjectMapper().readValue("{\"question\":\"租房落户\"}",
                PolicyAssistantController.QueryRequest.class);
        assertThat(request.retrievalMode()).isEqualTo(RetrievalMode.RAG);
        assertThat(request.asOf()).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"\"retrievalMode\":\"unknown\"", "\"retrievalMode\":1",
            "\"asOf\":\"2026-02-30\"", "\"asOf\":\"\"", "\"asOf\":[2026,1,1]"})
    void rejectsBadQueryOptionsBeforeRetrieval(String field) {
        String json = "{\"question\":\"租房落户\"," + field + "}";
        assertThatThrownBy(() -> new ObjectMapper().readValue(json, PolicyAssistantController.QueryRequest.class))
                .isInstanceOf(JsonProcessingException.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"graph-memory", "graph-neo4j"})
    void passesDateAndGraphModeThroughControllerAndReturnsBoundPaths(String engine) throws Exception {
        var request = new ObjectMapper().readValue("""
                {"question":"青岛租房落户","retrievalMode":"GRAPH_RAG","asOf":"2024-02-29"}
                """, PolicyAssistantController.QueryRequest.class);
        var agent = new PolicyTaskAgentService(null) {
            @Override AgentResponse execute(String q, List<ConversationTurn> h, String traceId, boolean useLegacy) {
                assertThat(useLegacy).isFalse();
                return baseline;
            }
        };
        var controller = new PolicyAssistantController(null, null, agent, service);
        server.expect(requestTo("http://rag-test/internal/policy-query"))
                .andExpect(jsonPath("$.retrievalMode").value("GRAPH_RAG"))
                .andExpect(jsonPath("$.asOf").value("2024-02-29"))
                .andRespond(withSuccess(GRAPH_RESPONSE.replace("graph-memory", engine), MediaType.APPLICATION_JSON));
        var result = controller.query(request).data();
        assertThat(result.retrievalVersion()).isEqualTo("lexical+" + engine);
        assertThat(result.nextActions()).isEqualTo(baseline.nextActions());
        assertThat(result.graphPaths()).containsExactly(new PolicyTaskAgentService.GraphPath(
                1, "租房落户", "要求", "租赁合同备案", "租赁合同备案和居住登记"));
        server.verify();
    }

    @Test void scopedQueriesNeverReturnLegacyAnswerWhenServiceIsDisabled() {
        ReflectionTestUtils.setField(service, "enabled", false);
        var graph = service.enhance("租房落户", null, baseline, RetrievalMode.GRAPH_RAG, null);
        var historical = service.enhance("租房落户", null, baseline, RetrievalMode.RAG, LocalDate.of(2024, 1, 1));
        for (var result : List.of(graph, historical)) {
            assertThat(result.mode()).isEqualTo("SERVICE_ERROR");
            assertThat(result.answerSummary()).doesNotContain("旧摘要");
            assertThat(result.graphPaths()).isEmpty();
        }
        server.verify();
    }

    @Test void graphRefusalWithNoFactsIsAccepted() {
        server.expect(requestTo("http://rag-test/internal/policy-query")).andRespond(withSuccess("""
                {"schemaVersion":"1.0","mode":"RETRIEVAL_ONLY","evidenceStatus":"INSUFFICIENT",
                 "answer":"缺少适用的政策依据。","citations":[],"graphPaths":[]}
                """, MediaType.APPLICATION_JSON));
        var result = service.enhance("租房落户", null, baseline, RetrievalMode.GRAPH_RAG, null);
        assertThat(result.answerSummary()).contains("缺少适用");
        assertThat(result.graphPaths()).isEmpty();
        assertThat(result.citations()).isEmpty();
    }

    @ParameterizedTest
    @MethodSource("invalidGraphResponses")
    void rejectsInconsistentGraphEvidence(String response) {
        server.expect(requestTo("http://rag-test/internal/policy-query"))
                .andRespond(withSuccess(response, MediaType.APPLICATION_JSON));
        var result = service.enhance("租房落户", null, baseline, RetrievalMode.GRAPH_RAG, null);
        assertThat(result.mode()).isEqualTo("SERVICE_ERROR");
        assertThat(result.citations()).isEmpty();
        assertThat(result.graphPaths()).isEmpty();
        assertThat(result.answerSummary()).doesNotContain("旧摘要", "核对租赁合同");
        server.verify();
    }

    static Stream<String> invalidGraphResponses() {
        return Stream.of(
                GRAPH_RESPONSE.replace("graph-memory", "lexical"),
                GRAPH_RESPONSE.replace(GRAPH_PATH, ""),
                GRAPH_RESPONSE.replace("\"citationIndex\":1", "\"citationIndex\":2"),
                GRAPH_RESPONSE.replace("\"citationIndex\":1", "\"citationIndex\":1.1"),
                GRAPH_RESPONSE.replace("\"subject\":\"租房落户\"", "\"subject\":\"就业落户\""),
                GRAPH_RESPONSE.replace("\"relation\":\"要求\"", "\"relation\":\"不要求\""),
                GRAPH_RESPONSE.replace("\"quote\":\"租赁合同", "\"quote\":\"伪造租赁合同"),
                GRAPH_RESPONSE.replace("\"object\":\"租赁合同备案\"", "\"object\":\"" + "超".repeat(200) + "\""),
                GRAPH_RESPONSE.replace(GRAPH_PATH, (GRAPH_PATH + ",").repeat(32) + GRAPH_PATH),
                GRAPH_RESPONSE.replace(GRAPH_CITATION, GRAPH_CITATION + "," +
                        GRAPH_CITATION.replace("\"index\":1", "\"index\":2")),
                GRAPH_RESPONSE.replace(GRAPH_CITATION, "").replace("CANDIDATES_ONLY", "INSUFFICIENT")
        );
    }
}
