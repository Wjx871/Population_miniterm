package com.wjx871.population.faceauth.crypto;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class FaceTemplateCryptoService {
    private static final int DIMENSIONS = 128;
    private static final int PAYLOAD_BYTES = DIMENSIONS * Float.BYTES;
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BYTES = 16;
    private static final String AAD_VERSION = "v1";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final Pattern VERSION = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");

    private final SecureRandom random = new SecureRandom();
    private final String activeVersion;
    private final Map<String, SecretKey> keys;
    private final DummyTemplate dummy;

    public FaceTemplateCryptoService(
            @Value("${face.auth.template-key.version:${FACE_TEMPLATE_KEY_VERSION:}}") String activeVersion,
            @Value("${face.auth.template-key.material:${FACE_TEMPLATE_MASTER_KEY:}}") String activeMaterial,
            @Value("${face.auth.template-key.previous:${FACE_TEMPLATE_PREVIOUS_KEYS:}}") String previous) {
        this.activeVersion = activeVersion;
        this.keys = loadKeys(activeVersion, activeMaterial, previous);
        this.dummy = createDummy();
    }

    public boolean hasActiveKey() {
        return dummy != null && !keys.isEmpty() && keys.containsKey(activeVersion);
    }

    public EncryptedTemplate encrypt(Binding binding, float[] embedding) {
        if (!hasActiveKey()) throw unavailable();
        return seal(binding, embedding, activeVersion, keys.get(activeVersion));
    }

    public float[] decrypt(Binding binding, EncryptedTemplate encrypted) {
        SecretKey key = hasActiveKey() && encrypted != null && isVersion(encrypted.keyVersion)
                ? keys.get(encrypted.keyVersion) : null;
        return open(binding, encrypted, key);
    }

    /** Uses the same AES-GCM and vector codec as a real template with a separate in-memory key. */
    public float[] decryptDummy() {
        if (dummy == null) throw unavailable();
        return open(dummy.binding(), dummy.encrypted(), dummy.key());
    }

    private DummyTemplate createDummy() {
        byte[] material = new byte[32];
        float[] vector = new float[DIMENSIONS];
        try {
            random.nextBytes(material);
            SecretKey key = new SecretKeySpec(material, "AES");
            vector[0] = 1.0f;
            var binding = new Binding(1, "00000000-0000-0000-0000-000000000000",
                    "dummy-model-v1", "dummy-preprocess-v1", "dummy-policy-v1");
            return new DummyTemplate(binding, seal(binding, vector, "dummy-v1", key), key);
        } catch (RuntimeException failure) {
            // An unavailable dummy disables only face authentication, never application startup.
            return null;
        } finally {
            Arrays.fill(material, (byte) 0);
            Arrays.fill(vector, 0.0f);
        }
    }

    private EncryptedTemplate seal(Binding binding, float[] embedding, String keyVersion, SecretKey key) {
        byte[] plaintext = null;
        try {
            require(key != null);
            plaintext = serialize(embedding);
            byte[] nonce = new byte[NONCE_BYTES];
            random.nextBytes(nonce);
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(TAG_BYTES * Byte.SIZE, nonce));
            cipher.updateAAD(associatedData(binding, keyVersion, AAD_VERSION));
            byte[] combined = cipher.doFinal(plaintext);
            require(combined.length == PAYLOAD_BYTES + TAG_BYTES);
            return new EncryptedTemplate(Arrays.copyOf(combined, PAYLOAD_BYTES), nonce,
                    Arrays.copyOfRange(combined, PAYLOAD_BYTES, PAYLOAD_BYTES + TAG_BYTES), keyVersion, AAD_VERSION);
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw unavailable();
        } finally {
            if (plaintext != null) {
                Arrays.fill(plaintext, (byte) 0);
            }
        }
    }

    private static float[] open(Binding binding, EncryptedTemplate encrypted, SecretKey key) {
        byte[] plaintext = null;
        try {
            require(key != null && encrypted != null && AAD_VERSION.equals(encrypted.aadVersion)
                    && isVersion(encrypted.keyVersion) && hasLength(encrypted.ciphertext, PAYLOAD_BYTES)
                    && hasLength(encrypted.nonce, NONCE_BYTES) && hasLength(encrypted.tag, TAG_BYTES));
            byte[] combined = Arrays.copyOf(encrypted.ciphertext, PAYLOAD_BYTES + TAG_BYTES);
            System.arraycopy(encrypted.tag, 0, combined, PAYLOAD_BYTES, TAG_BYTES);
            Cipher cipher = Cipher.getInstance(CIPHER);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BYTES * Byte.SIZE, encrypted.nonce));
            cipher.updateAAD(associatedData(binding, encrypted.keyVersion, encrypted.aadVersion));
            plaintext = cipher.doFinal(combined);
            return deserialize(plaintext);
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw unavailable();
        } finally {
            if (plaintext != null) {
                Arrays.fill(plaintext, (byte) 0);
            }
        }
    }

    private static byte[] serialize(float[] embedding) {
        require(embedding != null && embedding.length == DIMENSIONS);
        float[] snapshot = embedding.clone();
        try {
            validateVector(snapshot);
            ByteBuffer buffer = ByteBuffer.allocate(PAYLOAD_BYTES).order(ByteOrder.LITTLE_ENDIAN);
            for (float value : snapshot) {
                buffer.putFloat(value);
            }
            return buffer.array();
        } finally {
            Arrays.fill(snapshot, 0f);
        }
    }

    private static float[] deserialize(byte[] plaintext) {
        require(hasLength(plaintext, PAYLOAD_BYTES));
        float[] embedding = new float[DIMENSIONS];
        ByteBuffer.wrap(plaintext).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().get(embedding);
        try {
            validateVector(embedding);
            return embedding;
        } catch (IllegalArgumentException invalid) {
            Arrays.fill(embedding, 0f);
            throw invalid;
        }
    }

    private static void validateVector(float[] embedding) {
        double squaredNorm = 0;
        for (float value : embedding) {
            require(Float.isFinite(value));
            squaredNorm += (double) value * value;
        }
        double norm = Math.sqrt(squaredNorm);
        require(norm >= 0.999 && norm <= 1.001);
    }

    private static byte[] associatedData(Binding binding, String keyVersion, String aadVersion) {
        require(binding != null && binding.userId > 0 && isVersion(binding.templateVersion)
                && binding.templateVersion.length() <= 36 && isVersion(binding.modelVersion)
                && isVersion(binding.preprocessVersion) && isVersion(binding.policyVersion));
        // v1: fields in this order, each prefixed with a 32-bit big-endian byte length.
        // User ID is a signed 64-bit big-endian integer. The other fields are UTF-8.
        byte[][] fields = {utf8(aadVersion), ByteBuffer.allocate(Long.BYTES).putLong(binding.userId).array(),
                utf8(binding.templateVersion), utf8(keyVersion), utf8(binding.modelVersion),
                utf8(binding.preprocessVersion), utf8(binding.policyVersion)};
        int length = Arrays.stream(fields).mapToInt(field -> Integer.BYTES + field.length).sum();
        ByteBuffer aad = ByteBuffer.allocate(length);
        for (byte[] field : fields) {
            aad.putInt(field.length).put(field);
        }
        return aad.array();
    }

    private static byte[] utf8(String value) {
        return value.getBytes(StandardCharsets.UTF_8);
    }

    private static Map<String, SecretKey> loadKeys(String version, String material, String previous) {
        try {
            require(isVersion(version));
            Map<String, SecretKey> candidates = new HashMap<>();
            candidates.put(version, decodeKey(material));
            if (previous != null && !previous.isBlank()) {
                for (String entry : previous.split(",", -1)) {
                    int separator = entry.indexOf('=');
                    require(separator > 0);
                    String oldVersion = entry.substring(0, separator).trim();
                    require(isVersion(oldVersion) && !candidates.containsKey(oldVersion));
                    candidates.put(oldVersion, decodeKey(entry.substring(separator + 1).trim()));
                }
            }
            return Map.copyOf(candidates);
        } catch (RuntimeException invalidConfiguration) {
            // Invalid configuration disables template use without disabling password login or status.
            return Map.of();
        }
    }

    private static SecretKey decodeKey(String value) {
        require(value != null && (value.length() == 43 || value.length() == 44 || value.length() == 64));
        byte[] decoded = value.length() == 64 ? HexFormat.of().parseHex(value) : Base64.getDecoder().decode(value);
        try {
            require(decoded.length == 32);
            return new SecretKeySpec(decoded, "AES");
        } finally {
            Arrays.fill(decoded, (byte) 0);
        }
    }

    private static boolean isVersion(String value) {
        return value != null && VERSION.matcher(value).matches();
    }

    private static boolean hasLength(byte[] value, int length) {
        return value != null && value.length == length;
    }

    private static void require(boolean condition) {
        if (!condition) {
            throw new IllegalArgumentException();
        }
    }

    private static FaceAuthException unavailable() {
        return new FaceAuthException(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }

    public record Binding(long userId, String templateVersion, String modelVersion,
                          String preprocessVersion, String policyVersion) {}

    private record DummyTemplate(Binding binding, EncryptedTemplate encrypted, SecretKey key) {}

    public record EncryptedTemplate(byte[] ciphertext, byte[] nonce, byte[] tag,
                                    String keyVersion, String aadVersion) {
        public EncryptedTemplate {
            ciphertext = copy(ciphertext);
            nonce = copy(nonce);
            tag = copy(tag);
        }

        @Override public byte[] ciphertext() { return copy(ciphertext); }
        @Override public byte[] nonce() { return copy(nonce); }
        @Override public byte[] tag() { return copy(tag); }

        private static byte[] copy(byte[] value) {
            return value == null ? null : value.clone();
        }
    }
}
