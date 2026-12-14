package com.wjx871.population.assistant;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.wjx871.population.assistant.PolicyRagService.RetrievalMode;
import com.wjx871.population.common.ApiResponse;
import com.wjx871.population.common.BusinessException;
import com.wjx871.population.s2.trace.S2TraceContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.LocalDate;
import java.util.List;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/assistant/policy")
@RequiredArgsConstructor
@PreAuthorize("hasAuthority('population:view')")
public class PolicyAssistantController {
    private static final int MAX_TURN_CONTENT_LENGTH = 500;
    private static final int MAX_TURN_ROLE_LENGTH = 32;

    private final PolicyAssistantService service;
    private final PolicyWorkflowService workflowService;
    private final PolicyTaskAgentService taskAgentService;
    private final PolicyRagService ragService;

    @PostMapping("/query")
    public ApiResponse<PolicyTaskAgentService.AgentResponse> query(@Valid @RequestBody QueryRequest request,
                                                                   HttpServletRequest httpRequest,
                                                                   HttpServletResponse httpResponse) {
        validateHistoryBounds(request.history());
        String traceId = S2TraceContext.resolveTraceId(
                httpRequest == null ? null : httpRequest.getHeader(S2TraceContext.TRACE_HEADER)
        );
        try (S2TraceContext.Scope ignored = S2TraceContext.open(traceId)) {
            if (httpResponse != null) {
                httpResponse.setHeader(S2TraceContext.TRACE_HEADER, traceId);
            }
            boolean useLegacy = ragService.canUseLegacy(request.retrievalMode(), request.asOf());
            var baseline = taskAgentService.execute(request.question(), request.history(), traceId, useLegacy);
            return ApiResponse.ok(ragService.enhance(request.question(), request.history(), baseline,
                    request.retrievalMode(), request.asOf()));
        }
    }

    public ApiResponse<PolicyTaskAgentService.AgentResponse> query(QueryRequest request) {
        return query(request, null, null);
    }

    @GetMapping("/suggestions")
    public ApiResponse<List<String>> suggestions(HttpServletRequest httpRequest,
                                                 HttpServletResponse httpResponse) {
        String traceId = S2TraceContext.resolveTraceId(
                httpRequest == null ? null : httpRequest.getHeader(S2TraceContext.TRACE_HEADER)
        );
        try (S2TraceContext.Scope ignored = S2TraceContext.open(traceId)) {
            if (httpResponse != null) {
                httpResponse.setHeader(S2TraceContext.TRACE_HEADER, traceId);
            }
            return ApiResponse.ok(service.suggestions());
        }
    }

    public ApiResponse<List<String>> suggestions() {
        return suggestions(null, null);
    }

    @PostMapping("/check-materials")
    public ApiResponse<PolicyWorkflowService.WorkflowResponse> checkMaterials(@Valid @RequestBody ChecklistRequest request,
                                                                              HttpServletRequest httpRequest,
                                                                              HttpServletResponse httpResponse) {
        String traceId = S2TraceContext.resolveTraceId(
                httpRequest == null ? null : httpRequest.getHeader(S2TraceContext.TRACE_HEADER)
        );
        try (S2TraceContext.Scope ignored = S2TraceContext.open(traceId)) {
            if (httpResponse != null) {
                httpResponse.setHeader(S2TraceContext.TRACE_HEADER, traceId);
            }
            return ApiResponse.ok(workflowService.generateChecklist(request.question(), request.idCardRecognized()));
        }
    }

    public ApiResponse<PolicyWorkflowService.WorkflowResponse> checkMaterials(ChecklistRequest request) {
        return checkMaterials(request, null, null);
    }

    private void validateHistoryBounds(List<PolicyTaskAgentService.ConversationTurn> history) {
        if (history == null) {
            return;
        }
        for (PolicyTaskAgentService.ConversationTurn turn : history) {
            if (turn == null) {
                continue;
            }
            if (turn.role() != null && turn.role().length() > MAX_TURN_ROLE_LENGTH) {
                throw new BusinessException(HttpStatus.BAD_REQUEST, "history.role 长度超出限制");
            }
            if (turn.content() != null && turn.content().length() > MAX_TURN_CONTENT_LENGTH) {
                throw new BusinessException(HttpStatus.BAD_REQUEST, "history.content 长度超出 500 字符限制");
            }
        }
    }

    public record QueryRequest(@NotBlank @Size(max = 500) String question,
                               @Size(max = 6) List<PolicyTaskAgentService.ConversationTurn> history,
                               RetrievalMode retrievalMode, LocalDate asOf) {
        public QueryRequest(String question, List<PolicyTaskAgentService.ConversationTurn> history) {
            this(question, history, RetrievalMode.RAG, null);
        }

        // 只接受模式名称和 ISO 日期，避免枚举序号或空日期被静默转换成其他检索条件。
        @JsonCreator
        public static QueryRequest fromJson(@JsonProperty("question") String question,
                @JsonProperty("history") List<PolicyTaskAgentService.ConversationTurn> history,
                @JsonProperty("retrievalMode") String retrievalMode, @JsonProperty("asOf") String asOf) {
            RetrievalMode mode = retrievalMode == null ? RetrievalMode.RAG : RetrievalMode.valueOf(retrievalMode);
            LocalDate date = asOf == null ? null : LocalDate.parse(asOf);
            if (date != null && (date.getYear() < 1 || asOf.length() != 10)) {
                throw new IllegalArgumentException("asOf 必须是有效的 yyyy-MM-dd 日期");
            }
            return new QueryRequest(question, history, mode, date);
        }
    }

    public record ChecklistRequest(@NotBlank @Size(max = 500) String question, boolean idCardRecognized) {
    }
}
