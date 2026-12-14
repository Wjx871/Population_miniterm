package com.wjx871.population.faceauth.inference;

/** Successful private inference. The caller owns the embedding array and must clear it after use. */
public record FaceInferenceResult(String modelVersion, String preprocessVersion, String policyVersion,
                                  float[] embedding) {
    @Override
    public String toString() {
        return "FaceInferenceResult";
    }
}
