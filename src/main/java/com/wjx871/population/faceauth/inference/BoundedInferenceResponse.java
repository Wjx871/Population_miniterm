package com.wjx871.population.faceauth.inference;

import java.net.http.HttpHeaders;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.regex.Pattern;

/** Keeps at most one bounded response buffer and completes only after the body is received. */
final class BoundedInferenceResponse implements HttpResponse.BodySubscriber<BoundedInferenceResponse> {
    static final int MAX_BYTES = 16 * 1024;
    private static final Set<Integer> CONTRACT_STATUSES = Set.of(200, 400, 409, 413, 422, 500, 503);
    private static final Pattern JSON = Pattern.compile(
            "application/json(?:[ \\t]*;[ \\t]*charset[ \\t]*=[ \\t]*(?:utf-8|\"utf-8\"))?",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern CONTENT_LENGTH = Pattern.compile("[0-9]{1,5}");

    private final byte[] bytes = new byte[MAX_BYTES];
    private final CompletableFuture<BoundedInferenceResponse> completed = new CompletableFuture<>();
    private Flow.Subscription subscription;
    private int size;
    private boolean terminated;

    HttpResponse.BodySubscriber<BoundedInferenceResponse> handle(HttpResponse.ResponseInfo response) {
        HttpHeaders headers = response.headers();
        List<String> type = headers.allValues("Content-Type");
        List<String> encoding = headers.allValues("Content-Encoding");
        List<String> length = headers.allValues("Content-Length");
        if (!CONTRACT_STATUSES.contains(response.statusCode())
                || type.size() != 1 || !JSON.matcher(type.get(0).trim()).matches()
                || !(encoding.isEmpty() || encoding.size() == 1 && "identity".equalsIgnoreCase(encoding.get(0)))
                || !(length.isEmpty() || length.size() == 1 && CONTENT_LENGTH.matcher(length.get(0)).matches()
                    && Integer.parseInt(length.get(0)) <= MAX_BYTES)) {
            fail();
        }
        return this;
    }

    @Override
    public CompletionStage<BoundedInferenceResponse> getBody() {
        return completed;
    }

    @Override
    public synchronized void onSubscribe(Flow.Subscription incoming) {
        if (terminated || subscription != null) {
            incoming.cancel();
            return;
        }
        subscription = incoming;
        incoming.request(1);
    }

    @Override
    public synchronized void onNext(List<ByteBuffer> buffers) {
        if (terminated) {
            return;
        }
        for (ByteBuffer buffer : buffers) {
            int count = buffer.remaining();
            if (count > bytes.length - size) {
                fail();
                return;
            }
            buffer.get(bytes, size, count);
            size += count;
        }
        subscription.request(1);
    }

    @Override
    public void onError(Throwable error) {
        fail();
    }

    @Override
    public synchronized void onComplete() {
        if (!terminated) {
            terminated = true;
            subscription = null;
            completed.complete(this);
        }
    }

    byte[] bytes() {
        return bytes;
    }

    int size() {
        return size;
    }

    synchronized void close() {
        fail();
        Arrays.fill(bytes, (byte) 0);
    }

    private synchronized void fail() {
        if (!terminated) {
            terminated = true;
            Flow.Subscription active = subscription;
            subscription = null;
            if (active != null) {
                active.cancel();
            }
            completed.completeExceptionally(HttpFaceInferenceClient.unavailable());
        }
    }
}
