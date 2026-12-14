package com.wjx871.population.assistant;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.wjx871.population.common.BusinessException;
import com.wjx871.population.security.CurrentUserContext;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

/** 私库只使用本机服务。禁用代理、重定向，且不继承普通政策问答的远程地址。 */
@Component
public class PrivateLibraryClient {
    static final int MAX_BYTES = 5 * 1024 * 1024;
    private static final Duration TIMEOUT = Duration.ofSeconds(20);
    private static final Set<Integer> EXPECTED_ERRORS = Set.of(400, 404, 409, 413, 415, 422, 429);
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(2)).proxy(HttpClient.Builder.NO_PROXY)
            .followRedirects(HttpClient.Redirect.NEVER).build();
    private final ObjectMapper mapper;
    private final String url;
    private final String key;

    public PrivateLibraryClient(ObjectMapper mapper,
            @Value("${policy.library.url:http://127.0.0.1:21892}") String url,
            @Value("${policy.library.service-key:${policy.rag.service-key:}}") String key) {
        this.mapper = mapper;
        this.url = url;
        this.key = key;
    }

    JsonNode json(String method, String path, Object body) {
        var response = exchange(method, path, body);
        try {
            JsonNode data = mapper.readTree(response.body());
            if (data != null && data.isContainerNode()) return data;
        } catch (IOException ignored) {
            // 解析错误可能包含用户文档内容，不记入日志。
        }
        throw unavailable();
    }

    record Download(String name, byte[] bytes) {}

    Download download(String path) {
        var response = exchange("GET", path, null);
        try {
            String header = response.headers().firstValue(HttpHeaders.CONTENT_DISPOSITION).orElse("");
            ContentDisposition disposition = ContentDisposition.parse(header);
            if (disposition.isAttachment() && response.body().length > 0) {
                return new Download(disposition.getFilename(), response.body());
            }
        } catch (IllegalArgumentException ignored) {
            // 不向客户端透传上游响应头。
        }
        throw unavailable();
    }

    private HttpResponse<byte[]> exchange(String method, String path, Object body) {
        Long owner = CurrentUserContext.requireUser().userId();
        if (owner == null || owner <= 0 || key.isBlank()
                || !url.matches("http://(127\\.0\\.0\\.1|localhost|\\[::1\\]):[1-9][0-9]{0,4}/?")) {
            throw unavailable();
        }
        try {
            String base = url.replace("localhost", "127.0.0.1").replaceFirst("/$", "");
            URI target = URI.create(base + "/internal/library" + path);
            if (target.getPort() > 65535) throw unavailable();
            HttpRequest request = HttpRequest.newBuilder(target).timeout(TIMEOUT)
                    .header("X-Library-Owner", owner.toString())
                    .header("X-AI-Service-Key", key)
                    .header(HttpHeaders.CONTENT_TYPE, "application/json")
                    .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                            : HttpRequest.BodyPublishers.ofByteArray(mapper.writeValueAsBytes(body)))
                    .build();
            long deadline = System.nanoTime() + TIMEOUT.toNanos();
            var future = http.sendAsync(request, info -> new HttpPolicyQueryClient.BoundedBodySubscriber(
                    info.statusCode() >= 300 ? 4096 : MAX_BYTES, deadline));
            try {
                var response = future.get(TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
                int status = response.statusCode();
                if (status >= 200 && status < 300) return response;
                if (EXPECTED_ERRORS.contains(status)) {
                    throw new BusinessException(HttpStatus.valueOf(status), errorMessage(status, response.body()));
                }
                throw unavailable();
            } finally {
                if (!future.isDone()) future.cancel(true);
            }
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (IOException | IllegalArgumentException | TimeoutException | ExecutionException ex) {
            throw unavailable();
        }
    }

    private String errorMessage(int status, byte[] body) {
        if (status == 404) return "文件不存在或无权访问";
        try {
            JsonNode data = mapper.readTree(body);
            JsonNode detail = data == null ? null : data.get("detail");
            if (detail != null && detail.isTextual() && detail.asText().matches("[^\\p{Cc}\\p{Cf}]{1,160}")) {
                return detail.asText();
            }
        } catch (IOException ignored) {
            // FastAPI 的参数校验信息可能包含原始输入，不回传。
        }
        return "私库请求未完成，请检查文件或查询条件";
    }

    private BusinessException unavailable() {
        return new BusinessException(HttpStatus.SERVICE_UNAVAILABLE, "私有知识库服务暂不可用，请稍后重试");
    }
}
