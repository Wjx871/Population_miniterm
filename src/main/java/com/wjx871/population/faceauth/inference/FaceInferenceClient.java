package com.wjx871.population.faceauth.inference;

import java.util.List;

/** Java-to-Python boundary. Only server-selected metadata and in-memory JPEG bytes cross it. */
public interface FaceInferenceClient {
    boolean isConfigured();

    /** Authenticated, bounded readiness probe; never call from a database transaction. */
    boolean isReady();

    FaceInferenceResult analyze(String purpose, String expectedAction, List<byte[]> frames);
}
