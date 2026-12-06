package com.wjx871.population.faceauth.crypto;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

import com.wjx871.population.faceauth.FaceAuthException;
import com.wjx871.population.faceauth.FaceErrorCode;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.Binding;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService.EncryptedTemplate;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

@Tag("unit")
class FaceTemplateCryptoServiceTest {
    private static final Binding BINDING = new Binding(7L, "t", "m", "p", "r");
    // Independent encoding fixture for BINDING, key version k and AAD version v1.
    private static final byte[] AAD = HexFormat.of().parseHex(
            "0000000276310000000800000000000000070000000174000000016b000000016d00000001700000000172");

    @Test
    void roundTripUsesFreshNonceSeparateTagAndLittleEndianFloats() throws Exception {
        String key = newKey();
        FaceTemplateCryptoService service = service("k", key);
        EncryptedTemplate first = service.encrypt(BINDING, unitVector());
        EncryptedTemplate second = service.encrypt(BINDING, unitVector());

        assertThat(service.hasActiveKey()).isTrue();
        assertThat(first.ciphertext()).hasSize(512).isNotEqualTo(second.ciphertext());
        assertThat(first.nonce()).hasSize(12).isNotEqualTo(second.nonce());
        assertThat(first.tag()).hasSize(16);
        assertThat(service.decrypt(BINDING, first)).containsExactly(unitVector());

        byte[] expected = new byte[512];
        expected[2] = (byte) 0x80;
        expected[3] = 0x3f;
        Cipher reference = cipher(Cipher.DECRYPT_MODE, key, first.nonce());
        byte[] ciphertextAndTag = Arrays.copyOf(first.ciphertext(), 528);
        System.arraycopy(first.tag(), 0, ciphertextAndTag, 512, 16);
        assertThat(reference.doFinal(ciphertextAndTag)).containsExactly(expected);
    }

    @Test
    void corruptedComponentsOrAnyChangedBindingFailClosed() {
        String key = newKey();
        // Use the same material under a second version to isolate integrity of the key-version AAD.
        FaceTemplateCryptoService service = new FaceTemplateCryptoService("k", key, "other=" + key);
        EncryptedTemplate encrypted = service.encrypt(BINDING, unitVector());
        byte[] c = encrypted.ciphertext(), n = encrypted.nonce(), t = encrypted.tag();

        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(flip(c), n, t, "k", "v1")));
        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(c, flip(n), t, "k", "v1")));
        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(c, n, flip(t), "k", "v1")));
        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(c, n, t, "other", "v1")));
        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(c, n, t, "k", "v2")));
        unavailable(() -> service.decrypt(BINDING, new EncryptedTemplate(c, n, new byte[15], "k", "v1")));
        unavailable(() -> service.decrypt(new Binding(8L, "t", "m", "p", "r"), encrypted));
        unavailable(() -> service.decrypt(new Binding(7L, "x", "m", "p", "r"), encrypted));
        unavailable(() -> service.decrypt(new Binding(7L, "t", "x", "p", "r"), encrypted));
        unavailable(() -> service.decrypt(new Binding(7L, "t", "m", "x", "r"), encrypted));
        unavailable(() -> service.decrypt(new Binding(7L, "t", "m", "p", "x"), encrypted));
        unavailable(() -> service("k", newKey()).decrypt(BINDING, encrypted));
        assertThat(service.decrypt(BINDING, encrypted)).containsExactly(unitVector());
    }

    @Test
    void malformedOrNonNormalizedVectorsAreRejectedBeforeWriteAndAfterRead() throws Exception {
        String key = newKey();
        FaceTemplateCryptoService service = service("k", key);
        for (float value : new float[]{0.0f, 0.9989f, 1.0011f, Float.NaN, Float.POSITIVE_INFINITY}) {
            float[] bad = unitVector();
            bad[0] = value;
            unavailable(() -> service.encrypt(BINDING, bad));
        }
        unavailable(() -> service.encrypt(BINDING, new float[127]));
        unavailable(() -> service.encrypt(BINDING, new float[129]));

        byte[] nonce = new byte[12];
        new SecureRandom().nextBytes(nonce);
        byte[] sealedZeroVector = cipher(Cipher.ENCRYPT_MODE, key, nonce).doFinal(new byte[512]);
        EncryptedTemplate encrypted = new EncryptedTemplate(Arrays.copyOf(sealedZeroVector, 512), nonce,
                Arrays.copyOfRange(sealedZeroVector, 512, 528), "k", "v1");
        unavailable(() -> service.decrypt(BINDING, encrypted));
    }

    @Test
    void rotationWritesNewKeyAndOnlyReadsExplicitPriorVersion() {
        String oldKey = newKey();
        String newKey = newKey();
        EncryptedTemplate old = service("old", oldKey).encrypt(BINDING, unitVector());
        String hexNew = HexFormat.of().formatHex(Base64.getDecoder().decode(newKey));
        String hexOld = HexFormat.of().formatHex(Base64.getDecoder().decode(oldKey));
        FaceTemplateCryptoService rotating = new FaceTemplateCryptoService("new", hexNew, "old=" + hexOld);
        EncryptedTemplate current = rotating.encrypt(BINDING, rotating.decrypt(BINDING, old));

        assertThat(current.keyVersion()).isEqualTo("new");
        assertThat(current.nonce()).isNotEqualTo(old.nonce());
        assertThat(service("new", newKey).decrypt(BINDING, current)).containsExactly(unitVector());
        unavailable(() -> service("new", newKey).decrypt(BINDING, old));
        unavailable(() -> service("old", oldKey).decrypt(BINDING, current));
    }

    @Test
    void unconfiguredKeyringDoesNotStartTemplateOperationsAndPayloadCopiesArrays() {
        for (FaceTemplateCryptoService disabled : new FaceTemplateCryptoService[]{service("k", ""),
                service("k", "not-a-key"), service("", newKey()),
                new FaceTemplateCryptoService("k", newKey(), "k=" + newKey())}) {
            assertThat(disabled.hasActiveKey()).isFalse();
            unavailable(() -> disabled.encrypt(BINDING, unitVector()));
        }
        FaceTemplateCryptoService service = service("k", newKey());
        EncryptedTemplate encrypted = service.encrypt(BINDING, unitVector());
        byte[] c = encrypted.ciphertext(), n = encrypted.nonce(), t = encrypted.tag();
        EncryptedTemplate copy = new EncryptedTemplate(c, n, t, "k", "v1");
        c[0] ^= 1;
        n[0] ^= 1;
        t[0] ^= 1;
        copy.ciphertext()[0] ^= 1;
        copy.nonce()[0] ^= 1;
        copy.tag()[0] ^= 1;
        assertThat(service.decrypt(BINDING, copy)).containsExactly(unitVector());
    }

    @Test
    void dummyRoundTripUsesAnIndependentKeyAndFreshPlaintextBuffers() {
        var disabled = service("k", "");
        assertThat(disabled.hasActiveKey()).isFalse();

        float[] first = disabled.decryptDummy();
        assertThat(first).containsExactly(unitVector());
        Arrays.fill(first, 0.0f);
        assertThat(disabled.decryptDummy()).containsExactly(unitVector());
        unavailable(() -> disabled.encrypt(BINDING, unitVector()));
    }

    private static FaceTemplateCryptoService service(String version, String key) {
        return new FaceTemplateCryptoService(version, key, "");
    }

    private static Cipher cipher(int mode, String key, byte[] nonce) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, new SecretKeySpec(Base64.getDecoder().decode(key), "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(AAD);
        return cipher;
    }

    private static byte[] flip(byte[] original) {
        byte[] mutated = original.clone();
        mutated[0] ^= 1;
        return mutated;
    }

    private static String newKey() {
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        return Base64.getEncoder().encodeToString(key);
    }

    private static float[] unitVector() {
        float[] vector = new float[128];
        vector[0] = 1.0f;
        return vector;
    }

    private static void unavailable(Runnable work) {
        assertThat(assertThrows(FaceAuthException.class, work::run).code())
                .isEqualTo(FaceErrorCode.FACE_SERVICE_UNAVAILABLE);
    }
}
