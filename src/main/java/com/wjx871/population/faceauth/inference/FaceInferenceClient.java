package com.wjx871.population.faceauth.inference;

import java.util.List;

/** Java-to-Python boundary. Only server-selected metadata and in-memory JPEG bytes cross it. */
public interface FaceInferenceClient {
    boolean isConfigured();

    FaceInferenceResult analyze(String purpose, String expectedAction, List<byte[]> frames);
}
